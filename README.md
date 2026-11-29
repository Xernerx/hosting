<!-- @format -->

# Xernerx Hosting Node Daemon (`Wings`)

Standalone VPS Node Daemon ("Wings") for **Xernerx Studios** infrastructure (`one-dummi`, `two-dummi`, `three-dummi`, etc.). The Master Panel UI and central control plane live natively in **Xernerx Suite** (`panel.xernerx.com` + `api.xernerx.com`) and connect directly out to each listening node daemon over HTTPS/WSS.

## Architecture

- **`packages/protocol` (`@xernerx-hosting/protocol`)**: Shared Zod schemas, container/SSH helpers, HMAC-SHA256 browser ticket utilities, and typed HTTP/WebSocket RPC envelopes.
- **`apps/daemon` (`@xernerx-hosting/daemon`)**: Autonomous listening HTTP + WebSocket daemon (`XernerxDaemonServer` on port `8090` by default) managing local Docker / Compose / Railpack deployments, Caddy v2 JSON Admin API reverse proxy routes, jailed project filesystems, interactive PTY terminals, live container log streams, host `/proc` telemetry, and managed SSH `authorized_keys`.
- **`docker/Dockerfile.daemon`**: Production container image bundling Node.js, Docker CLI + Buildx + Compose, Git, Railpack, and Python3 PTY bridge.
- **`docker/Dockerfile.caddy`**: Custom Caddy v2 image compiled with `caddy-dns/cloudflare` for HTTP-01 and wildcard DNS-01 TLS automation.
- **`scripts/install-daemon.sh`**: Zero-touch Ubuntu 24.04 / Debian 12 bootstrapper that provisions Docker, Caddy, and `xernerx-daemon` (with optional automatic HTTPS/WSS reverse proxy via `DAEMON_DOMAIN`).

## Endpoints & Security

- **`GET /health`**: Health probe returning `{ ok: true, nodeId, version, timestamp }`.
- **`POST /rpc`**: Control-plane JSON-RPC endpoint authenticated with `Authorization: Bearer <NODE_SECRET>`. Supports `node.info`, `service.deploy`, `service.control`, `proxy.sync`, `ssh.syncKeys`, and `files.{tree,read,write,create,rename,delete,search}`.
- **`WS /ws?ticket=<payloadB64Url>.<sigB64Url>`**: Direct browser-to-daemon WebSocket authenticated via short-lived HMAC-SHA256 tickets minted by `api.xernerx.com` (or `Authorization: Bearer <NODE_SECRET>`). Streams live 2s telemetry snapshots, interactive terminals, container logs, and low-latency file/service RPCs.

## Local Development

```bash
pnpm install
pnpm build
NODE_ID=local-node NODE_SECRET=dev-secret pnpm dev
```

Verification commands:

```bash
pnpm format
pnpm build
pnpm typecheck
pnpm test
```

## Building Docker Images

```bash
# Node Daemon ("Wings") image
docker build -f docker/Dockerfile.daemon -t ghcr.io/xernerx/hosting-daemon:latest .

# Caddy v2 + Cloudflare DNS-01 image
docker build -f docker/Dockerfile.caddy -t ghcr.io/xernerx/hosting-caddy:latest docker/
```

## Provisioning a VPS Node

Run `scripts/install-daemon.sh` as `root` on Ubuntu 24.04 / Debian 12:

```bash
curl -fsSL https://raw.githubusercontent.com/Xernerx/hosting/main/scripts/install-daemon.sh | \
  sudo NODE_ID="three-dummi" \
       NODE_SECRET="<shared-secret>" \
       DAEMON_PORT="8090" \
       DAEMON_DOMAIN="three-dummi.nodes.xernerx.com" \
       bash
```
