#!/usr/bin/env bash
set -euo pipefail

# Xernerx Hosting Node Daemon ("Wings") Bootstrapper for Ubuntu 24.04 / Debian 12
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Xernerx/hosting/main/scripts/install-daemon.sh | \
#     sudo NODE_ID="three-dummi" NODE_SECRET="xxx" DAEMON_PORT="8090" DAEMON_DOMAIN="three-dummi.nodes.xernerx.com" bash

if [ "$(id -u)" -ne 0 ]; then
	echo "Please run as root (use sudo)." >&2
	exit 1
fi

NODE_SECRET="${NODE_SECRET:-${NODE_TOKEN:-}}"

: "${NODE_ID:?NODE_ID is required}"
: "${NODE_SECRET:?NODE_SECRET is required}"

DAEMON_PORT="${DAEMON_PORT:-8090}"
DAEMON_HOST="${DAEMON_HOST:-0.0.0.0}"
DAEMON_DOMAIN="${DAEMON_DOMAIN:-}"
DAEMON_IMAGE="${DAEMON_IMAGE:-ghcr.io/xernerx/hosting-daemon:latest}"
CADDY_IMAGE="${CADDY_IMAGE:-ghcr.io/xernerx/hosting-caddy:latest}"
PROJECTS_ROOT="${PROJECTS_ROOT:-/opt/xernerx/projects}"

echo "==> [1/5] Installing Docker Engine, Buildx, and Compose..."
if ! command -v docker >/dev/null 2>&1; then
	curl -fsSL https://get.docker.com | sh
	systemctl enable --now docker
fi

echo "==> [2/5] Preparing /opt/xernerx directories and proxy network..."
mkdir -p "${PROJECTS_ROOT}" /opt/xernerx/caddy/data /opt/xernerx/caddy/config /root/.ssh
chmod 700 /root/.ssh
touch /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
docker network inspect xernerx_proxy >/dev/null 2>&1 || docker network create xernerx_proxy

echo "==> [3/5] Starting Caddy v2 (with Cloudflare DNS-01)..."
if ! docker image inspect "${CADDY_IMAGE}" >/dev/null 2>&1; then
	if ! docker pull "${CADDY_IMAGE}" >/dev/null 2>&1; then
		echo "    Building local caddy-cloudflare image (${CADDY_IMAGE})..."
		TMP_CADDY="$(mktemp -d)"
		cat <<'EOF' > "${TMP_CADDY}/Dockerfile"
FROM caddy:2-builder AS builder
RUN xcaddy build --with github.com/caddy-dns/cloudflare
FROM caddy:2-alpine
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
EOF
		docker build -t "${CADDY_IMAGE}" "${TMP_CADDY}"
		rm -rf "${TMP_CADDY}"
	fi
fi

docker rm -f xernerx-caddy >/dev/null 2>&1 || true
docker run -d \
	--name xernerx-caddy \
	--restart unless-stopped \
	--network xernerx_proxy \
	--add-host=host.docker.internal:host-gateway \
	-p 80:80 \
	-p 443:443 \
	-p 127.0.0.1:2019:2019 \
	-v /opt/xernerx/caddy/data:/data \
	-v /opt/xernerx/caddy/config:/config \
	"${CADDY_IMAGE}" \
	caddy run --resume --environ

echo "==> [4/5] Deploying Xernerx Node Daemon (${NODE_ID}) on port ${DAEMON_PORT}..."
if ! docker image inspect "${DAEMON_IMAGE}" >/dev/null 2>&1; then
	docker pull "${DAEMON_IMAGE}"
fi

docker rm -f xernerx-daemon >/dev/null 2>&1 || true
docker run -d \
	--name xernerx-daemon \
	--restart unless-stopped \
	--network host \
	-e NODE_ID="${NODE_ID}" \
	-e NODE_SECRET="${NODE_SECRET}" \
	-e DAEMON_HOST="${DAEMON_HOST}" \
	-e DAEMON_PORT="${DAEMON_PORT}" \
	-e DAEMON_DOMAIN="${DAEMON_DOMAIN}" \
	-e PROJECTS_ROOT="${PROJECTS_ROOT}" \
	-e CADDY_ADMIN_URL="http://127.0.0.1:2019" \
	-e HOST_PROC_PATH="/host/proc" \
	-e SSH_AUTHORIZED_KEYS_PATH="/host/ssh/authorized_keys" \
	-v /var/run/docker.sock:/var/run/docker.sock \
	-v /opt/xernerx:/opt/xernerx \
	-v /proc:/host/proc:ro \
	-v /root/.ssh:/host/ssh \
	"${DAEMON_IMAGE}"

if [ -n "${DAEMON_DOMAIN}" ]; then
	echo "==> [5/5] Configuring Caddy automatic HTTPS/WSS reverse proxy (${DAEMON_DOMAIN} -> 127.0.0.1:${DAEMON_PORT})..."
	for _ in $(seq 1 15); do
		if curl -fsS "http://127.0.0.1:2019/config/" >/dev/null 2>&1; then
			break
		fi
		sleep 1
	done

	curl -fsSL -X POST "http://127.0.0.1:2019/load" \
		-H "Content-Type: application/json" \
		-d "{
			\"admin\": { \"listen\": \"0.0.0.0:2019\" },
			\"apps\": {
				\"http\": {
					\"servers\": {
						\"xernerx_https\": {
							\"listen\": [\":80\", \":443\"],
							\"routes\": [
								{
									\"@id\": \"route_xernerx_daemon\",
									\"match\": [{ \"host\": [\"${DAEMON_DOMAIN}\"] }],
									\"handle\": [
										{
											\"handler\": \"reverse_proxy\",
											\"flush_interval\": -1,
											\"lb_policy\": \"first\",
											\"lb_try_duration\": \"2s\",
											\"upstreams\": [
												{ \"dial\": \"host.docker.internal:${DAEMON_PORT}\" },
												{ \"dial\": \"127.0.0.1:${DAEMON_PORT}\" }
											]
										}
									],
									\"terminal\": true
								}
							]
						}
					}
				}
			}
		}"
	echo "==> Xernerx Node Daemon is live at https://${DAEMON_DOMAIN} (WSS: wss://${DAEMON_DOMAIN}/ws)"
else
	echo "==> [5/5] Xernerx Node Daemon is running on port ${DAEMON_PORT}! Check logs with: docker logs -f xernerx-daemon"
fi
