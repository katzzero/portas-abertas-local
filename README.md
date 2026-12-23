# portas-abertas-local

Página web (em Docker, na porta **20000**) que lista as portas TCP realmente abertas de um alvo da rede local, com link clicável para abrir cada serviço.

Nada é hardcoded: o alvo é escolhido na própria página e a varredura é feita em tempo real.

## Como funciona

- `GET /api/targets` descobre alvos rapidamente: `host.docker.internal` (a máquina do Docker), o loopback e os IPs ativos na rede local do container (ping em paralelo na /24 de cada interface — ~1 s por sub-rede).
- `GET /api/scan?host=<ip>` varre as portas `1-65535` do alvo (512 conexões em paralelo, 300 ms de timeout) e, para cada porta aberta, tenta identificar o serviço via HTTP/HTTPS (título da página e status). Cache curto de 10 s por alvo.
- Na página você escolhe um alvo descoberto no select **ou digita outro IP interno** no campo de texto.
- Por segurança, só IPs privados (`10/8`, `172.16/12`, `192.168/16`, `127/8`, `169.254/16`) e `host.docker.internal` são aceitos como alvo por padrão.

## Como rodar

```bash
docker-compose up -d
```

Abra: <http://localhost:20000>

Para parar:

```bash
docker-compose down
```

> Em máquinas com o plugin novo: `docker compose up -d` funciona igual.

### Build local (em vez da imagem publicada)

A imagem é publicada no GitHub Container Registry pelo workflow `.github/workflows/docker-publish.yml`:
`ghcr.io/katzzero/portas-abertas-local` (tags `latest`, `vX.Y.Z` e `sha-<commit>`).

Com repo privado, faça login antes do pull (token do gh serve):
```bash
gh auth token | docker login ghcr.io -u katzzero --password-stdin
```
Ou builde localmente: troque `image:` por `build: .` no `docker-compose.yml` e rode `docker-compose up --build -d`.


## Configuração (variáveis de ambiente)

| variável | padrão | descrição |
|---|---|---|
| `PORT` | `20000` | porta em que a página escuta dentro do container |
| `SCAN_HOST` | `host.docker.internal` | alvo padrão da varredura |
| `SCAN_PORTS` | `1-65535` | portas varridas (ex.: `3000,8080,9000-9100`) |
| `SCAN_CONCURRENCY` | `512` | conexões simultâneas da varredura |
| `SCAN_TIMEOUT_MS` | `300` | timeout por porta (ms) |
| `SCAN_CACHE_MS` | `10000` | validade do resultado em cache por alvo (ms) |
| `TARGETS_CACHE_MS` | `30000` | validade da descoberta de alvos (ms) |
| `SWEEP_CONCURRENCY` | `254` | pings simultâneos na descoberta |
| `MAX_SWEEP_HOSTS` | `508` | teto total de hosts varridos na descoberta |
| `ALLOW_PUBLIC_SCAN` | `0` | `1` libera alvos IPv4 públicos (cuidado) |

## network_mode: host

- **Linux**: `network_mode: host` funciona de verdade — o container compartilha a pilha de rede do host e varrer `127.0.0.1` enxerga tudo, inclusive serviços ligados só ao loopback. Use `docker-compose.host.yml`:
  ```bash
  docker-compose -f docker-compose.host.yml up --build -d
  ```
  (atenção: em host mode não existe `ports:`; a página fica na 20000 do próprio host)
- **macOS**: host mode **não** é o macOS — o "host" é a VM Linux do Docker (medido: hostname `colima`, `eth0` 192.168.5.1; serviços do Mac ligados ao loopback não respondem; só portas publicadas pelo Docker na VM aparecem). Mantenha o modo bridge com `host.docker.internal`, que é o padrão deste projeto.

## Limitações

- Em macOS, serviços ligados **apenas** ao loopback do Mac podem não aparecer na varredura via `host.docker.internal`, dependendo da versão do Docker Desktop.
- O IP do Mac na LAN não é descobrível de dentro do container em bridge mode; digite o IP no campo de texto se quiser varrê-lo.
- Portas bloqueadas pelo navegador (ex.: 6000, 6665-6669) podem ter links que o navegador recusa abrir.
- O link abre em `http` por padrão; para serviços HTTPS o navegador faz o upgrade se você trocar o esquema.

## Licença

MIT — veja [LICENSE](LICENSE).

