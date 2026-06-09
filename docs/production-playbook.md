# Production Playbook

This playbook deploys the Cloud service and embedded Web UI to a VPS for personal use.

## Prerequisites

- A VPS reachable over SSH.
- A domain pointed at the VPS.
- Caddy installed and serving the domain.
- systemd on the VPS.
- Local Go and Node.js toolchains.

## Deploy

Run from the repository root:

```sh
DEPLOY_HOST=your.vps.example.com \
DOMAIN=code-mirror.example.com \
CODE_MIRROR_CLOUD_PASSWORD='replace-with-a-long-password' \
scripts/deploy-vps.sh
```

Optional settings:

```sh
DEPLOY_USER=root
PUBLIC_URL=https://code-mirror.example.com
REMOTE_DATA_DIR=/var/lib/code-mirror
REMOTE_ADDR=127.0.0.1:8080
SSH_OPTS='-p 22'
CADDY_SITE_PATH=/etc/caddy/Caddyfile.d/code-mirror.caddy
```

The script performs these steps:

- Builds the Web UI.
- Embeds the Web UI into the Cloud binary.
- Builds `dist/code-mirror-cloud`.
- Uploads the binary to the VPS.
- Writes `/etc/code-mirror/cloud.env` with production settings.
- Installs a systemd service.
- Writes or appends a Caddy reverse proxy block.
- Restarts Cloud and reloads Caddy.

## Verify Cloud

```sh
curl https://code-mirror.example.com/healthz
```

Then open `https://code-mirror.example.com` in a browser and log in as `admin` with `CODE_MIRROR_CLOUD_PASSWORD`.

## Register Agent

In the Web UI, register a device and copy the returned token. Run the Agent on your productivity device:

```sh
CODE_MIRROR_CLOUD_URL=https://code-mirror.example.com \
CODE_MIRROR_DEVICE_ID=dev_xxx \
CODE_MIRROR_DEVICE_TOKEN=token_from_web \
CODE_MIRROR_WORKSPACE_ROOTS="$HOME/work:$HOME/src" \
dist/code-mirror-agent
```

## Rollback

The deploy script replaces `/usr/local/bin/code-mirror-cloud`. To roll back, copy a previous binary to that path and restart:

```sh
sudo systemctl restart code-mirror-cloud
```

## Logs

```sh
sudo journalctl -u code-mirror-cloud -f
```
