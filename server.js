'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const LISTEN_PORT = Number(process.env.PORT || 20000);
const DEFAULT_SCAN_HOST = process.env.SCAN_HOST || 'host.docker.internal';
const SCAN_PORTS = process.env.SCAN_PORTS || '1-65535';
const CONCURRENCY = Math.max(1, Number(process.env.SCAN_CONCURRENCY || 512));
const CONNECT_TIMEOUT_MS = Math.max(50, Number(process.env.SCAN_TIMEOUT_MS || 300));
const CACHE_TTL_MS = Math.max(0, Number(process.env.SCAN_CACHE_MS || 10000));
const TARGETS_CACHE_MS = Math.max(0, Number(process.env.TARGETS_CACHE_MS || 30000));
const SWEEP_CONCURRENCY = Math.max(1, Number(process.env.SWEEP_CONCURRENCY || 254));
const MAX_SWEEP_HOSTS = Math.max(0, Number(process.env.MAX_SWEEP_HOSTS || 508));
const ALLOW_PUBLIC_SCAN = process.env.ALLOW_PUBLIC_SCAN === '1';

const PUBLIC_DIR = path.join(__dirname, 'public');

/* ------------------------------------------------------------------ */
/* Validação de alvos                                                  */
/* ------------------------------------------------------------------ */

function parseIPv4(host) {
  const m = String(host).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return null;
  return octets;
}

function isPrivateIPv4(host) {
  const octets = parseIPv4(host);
  if (!octets) return false;
  const [a, b] = octets;
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

function isAllowedTarget(host) {
  if (host === 'host.docker.internal') return true;
  if (ALLOW_PUBLIC_SCAN) return parseIPv4(host) !== null;
  return isPrivateIPv4(host);
}

/* ------------------------------------------------------------------ */
/* Descoberta rápida de alvos                                          */
/* ------------------------------------------------------------------ */

function ipv4Interfaces() {
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) list.push({ name, address: addr.address });
    }
  }
  return list;
}

function ipSort(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function pingOnce(ip) {
  return new Promise((resolve) => {
    execFile('ping', ['-c', '1', '-W', '1', ip], { timeout: 1800 }, (err) =>
      resolve(!err)
    );
  });
}

async function sweepSubnet(prefix24, limit) {
  const hosts = [];
  for (let i = 1; i <= 254 && hosts.length < limit; i++) hosts.push(`${prefix24}.${i}`);
  const active = [];
  let next = 0;
  async function worker() {
    while (next < hosts.length) {
      const ip = hosts[next++];
      if (await pingOnce(ip)) active.push(ip);
    }
  }
  const workers = Math.min(SWEEP_CONCURRENCY, hosts.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return active.sort(ipSort);
}

let targetsCache = { at: 0, data: null };

async function getTargets(force) {
  if (!force && targetsCache.data && Date.now() - targetsCache.at < TARGETS_CACHE_MS) {
    return { ...targetsCache.data, cached: true };
  }

  const entries = new Map();
  entries.set(DEFAULT_SCAN_HOST, {
    host: DEFAULT_SCAN_HOST,
    label: 'máquina do Docker (host)',
  });
  entries.set('127.0.0.1', { host: '127.0.0.1', label: 'loopback do container (do host em host mode)' });

  let budget = MAX_SWEEP_HOSTS;
  const sweeps = [];
  const seenPrefixes = new Set();
  for (const iface of ipv4Interfaces()) {
    const prefix = iface.address.split('.').slice(0, 3).join('.');
    if (seenPrefixes.has(prefix) || budget <= 0) continue;
    seenPrefixes.add(prefix);
    if (!entries.has(iface.address)) {
      entries.set(iface.address, { host: iface.address, label: `este container (${iface.name})` });
    }
    const take = Math.min(254, budget);
    budget -= take;
    sweeps.push(
      sweepSubnet(prefix, take).then((active) => {
        for (const ip of active) {
          if (!entries.has(ip)) entries.set(ip, { host: ip, label: `ativo em ${prefix}.0/24` });
        }
      })
    );
  }
  await Promise.all(sweeps);

  const data = { targets: [...entries.values()] };
  targetsCache = { at: Date.now(), data };
  return data;
}

/* ------------------------------------------------------------------ */
/* Varredura TCP                                                       */
/* ------------------------------------------------------------------ */

function parsePorts(spec) {
  const ports = new Set();
  for (const chunk of String(spec).split(',')) {
    const part = chunk.trim();
    if (!part) continue;
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const start = Math.max(1, Number(range[1]));
      const end = Math.min(65535, Number(range[2]));
      for (let p = start; p <= end; p++) ports.add(p);
    } else if (/^\d+$/.test(part)) {
      const p = Number(part);
      if (p >= 1 && p <= 65535) ports.add(p);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

function isPortOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

async function scanPorts(host, ports) {
  const open = [];
  let next = 0;
  async function worker() {
    while (next < ports.length) {
      const port = ports[next++];
      if (await isPortOpen(host, port, CONNECT_TIMEOUT_MS)) open.push(port);
    }
  }
  const workers = Math.min(CONCURRENCY, ports.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return open.sort((a, b) => a - b);
}

/* ------------------------------------------------------------------ */
/* Identificação do serviço atrás de cada porta                         */
/* ------------------------------------------------------------------ */

function probeHttp(host, port, scheme, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const mod = scheme === 'https' ? https : http;
    const req = mod.get(
      {
        host,
        port,
        path: '/',
        timeout: timeoutMs,
        rejectUnauthorized: false,
        headers: { 'user-agent': 'portas-abertas/1.0' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 65536) {
            req.destroy();
            res.destroy();
          }
        });
        res.on('end', () => {
          const titleMatch = body.match(/<title[^>]*>([^<]*)<\/title>/i);
          done({
            scheme,
            status: res.statusCode || null,
            title: titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : null,
          });
        });
        res.on('error', () => done(null));
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on('error', () => done(null));
  });
}

async function describePort(host, port) {
  return (
    (await probeHttp(host, port, 'http', 1200)) ||
    (await probeHttp(host, port, 'https', 1200))
  );
}

/* ------------------------------------------------------------------ */
/* Cache do resultado (por alvo)                                       */
/* ------------------------------------------------------------------ */

const scanCache = new Map();
const inFlight = new Map();

async function getScanResult(host, force) {
  const cached = scanCache.get(host);
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.data, cached: true };
  }
  if (inFlight.has(host)) return inFlight.get(host);

  const promise = (async () => {
    const started = Date.now();
    const ports = parsePorts(SCAN_PORTS);
    const open = await scanPorts(host, ports);
    const openPorts = await Promise.all(
      open.map(async (port) => ({ port, ...((await describePort(host, port)) || {}) }))
    );
    const data = {
      host,
      scannedPorts: ports.length,
      openPorts,
      scannedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    };
    scanCache.set(host, { at: Date.now(), data });
    return data;
  })().finally(() => inFlight.delete(host));

  inFlight.set(host, promise);
  return promise;
}

/* ------------------------------------------------------------------ */
/* Servidor HTTP                                                       */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/api/targets') {
    try {
      sendJson(res, 200, await getTargets(url.searchParams.has('refresh')));
    } catch (err) {
      sendJson(res, 500, { error: String((err && err.message) || err) });
    }
    return;
  }

  if (url.pathname === '/api/scan') {
    const host = (url.searchParams.get('host') || DEFAULT_SCAN_HOST).trim();
    if (!isAllowedTarget(host)) {
      sendJson(res, 400, {
        error:
          'alvo não permitido: use um IPv4 privado (10/8, 172.16/12, 192.168/16, 127/8) ou host.docker.internal',
      });
      return;
    }
    try {
      sendJson(res, 200, await getScanResult(host, url.searchParams.has('refresh')));
    } catch (err) {
      sendJson(res, 500, { error: String((err && err.message) || err) });
    }
    return;
  }

  const rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const abs = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!abs.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.readFile(abs, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(buf);
  });
});

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(`portas-abertas em http://localhost:${LISTEN_PORT}`);
  console.log(`alvo padrão ${DEFAULT_SCAN_HOST} · portas ${SCAN_PORTS}`);
});
