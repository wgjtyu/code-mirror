#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

: "${DEPLOY_HOST:?Set DEPLOY_HOST to your VPS hostname or IP}"
: "${DOMAIN:?Set DOMAIN to your public domain, for example code.example.com}"
: "${CODE_MIRROR_CLOUD_PASSWORD:?Set CODE_MIRROR_CLOUD_PASSWORD for the Cloud login password}"

DEPLOY_USER="${DEPLOY_USER:-root}"
SSH_TARGET="$DEPLOY_USER@$DEPLOY_HOST"
SSH_OPTS="${SSH_OPTS:-}"
REMOTE_BIN="${REMOTE_BIN:-/usr/local/bin/code-mirror-cloud}"
REMOTE_ENV="${REMOTE_ENV:-/etc/code-mirror/cloud.env}"
REMOTE_DATA_DIR="${REMOTE_DATA_DIR:-/var/lib/code-mirror}"
REMOTE_ADDR="${REMOTE_ADDR:-127.0.0.1:8080}"
PUBLIC_URL="${PUBLIC_URL:-https://$DOMAIN}"
SERVICE_NAME="${SERVICE_NAME:-code-mirror-cloud}"
CADDY_SITE_PATH="${CADDY_SITE_PATH:-}"

"$ROOT_DIR/scripts/build-cloud.sh"

scp $SSH_OPTS "$ROOT_DIR/dist/code-mirror-cloud" "$SSH_TARGET:/tmp/code-mirror-cloud"

ssh $SSH_OPTS "$SSH_TARGET" \
  "DOMAIN='$DOMAIN' \
   PUBLIC_URL='$PUBLIC_URL' \
   CLOUD_PASSWORD='$CODE_MIRROR_CLOUD_PASSWORD' \
   REMOTE_BIN='$REMOTE_BIN' \
   REMOTE_ENV='$REMOTE_ENV' \
   REMOTE_DATA_DIR='$REMOTE_DATA_DIR' \
   REMOTE_ADDR='$REMOTE_ADDR' \
   SERVICE_NAME='$SERVICE_NAME' \
   CADDY_SITE_PATH='$CADDY_SITE_PATH' \
   bash -s" <<'REMOTE_SCRIPT'
set -euo pipefail

install -m 0755 /tmp/code-mirror-cloud "$REMOTE_BIN"
rm -f /tmp/code-mirror-cloud

install -d -m 0750 -o root -g root "$(dirname "$REMOTE_ENV")"
install -d -m 0750 -o root -g root "$REMOTE_DATA_DIR"

cat > "$REMOTE_ENV" <<EOF
CODE_MIRROR_ENV=production
CODE_MIRROR_CLOUD_ADDR=$REMOTE_ADDR
CODE_MIRROR_PUBLIC_URL=$PUBLIC_URL
CODE_MIRROR_DB_PATH=$REMOTE_DATA_DIR/code-mirror.db
CODE_MIRROR_CLOUD_USERNAME=admin
CODE_MIRROR_CLOUD_PASSWORD=$CLOUD_PASSWORD
EOF
chmod 0600 "$REMOTE_ENV"

cat > "/etc/systemd/system/$SERVICE_NAME.service" <<EOF
[Unit]
Description=Code Mirror Cloud
After=network.target

[Service]
Type=simple
EnvironmentFile=$REMOTE_ENV
ExecStart=$REMOTE_BIN
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=$REMOTE_DATA_DIR

[Install]
WantedBy=multi-user.target
EOF

if [ -n "$CADDY_SITE_PATH" ] && [ -d "$(dirname "$CADDY_SITE_PATH")" ]; then
  cat > "$CADDY_SITE_PATH" <<EOF
$DOMAIN {
  encode zstd gzip
  reverse_proxy $REMOTE_ADDR
}
EOF
elif [ -f /etc/caddy/Caddyfile ]; then
  if ! grep -q "# code-mirror managed block" /etc/caddy/Caddyfile; then
    cat >> /etc/caddy/Caddyfile <<EOF

# code-mirror managed block
$DOMAIN {
  encode zstd gzip
  reverse_proxy $REMOTE_ADDR
}
EOF
  fi
else
  echo "Caddy config path not found. Install Caddy or set CADDY_SITE_PATH to a writable imported file." >&2
fi

systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

if command -v caddy >/dev/null 2>&1; then
  caddy fmt --overwrite /etc/caddy/Caddyfile >/dev/null 2>&1 || true
  systemctl reload caddy || systemctl restart caddy || true
fi

systemctl --no-pager --full status "$SERVICE_NAME"
REMOTE_SCRIPT

printf 'Deployed Code Mirror Cloud to %s at %s\n' "$SSH_TARGET" "$PUBLIC_URL"
