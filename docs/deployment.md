# Deployment

## VPS Shape

The first production target is a single VPS running:

- Caddy or Nginx for HTTPS termination.
- `code-mirror-cloud` as a systemd service.
- SQLite under `/var/lib/code-mirror` for the initial single-user deployment.

## Security Boundary

- Cloud accepts browser traffic over HTTPS.
- Agent connects outbound to Cloud over a persistent tunnel.
- Cloud never opens inbound connections to productivity devices.
- Agent calls local opencode only through `127.0.0.1`.
- Raw opencode ports must not be published through Caddy, Nginx, firewall rules, or tunnel products.

## Initial Caddy Shape

If Caddy already serves other sites, keep the main `/etc/caddy/Caddyfile` and import per-site configs:

```caddyfile
import /etc/caddy/sites-enabled/*.caddy
```

The Code Mirror deployment writes `/etc/caddy/sites-enabled/code-mirror.caddy`:

```caddyfile
code-mirror.example.com {
  reverse_proxy unix//run/code-mirror/cloud.sock
}
```

## Initial systemd Shape

```ini
[Unit]
Description=Code Mirror Cloud
After=network.target

[Service]
Type=simple
User=code-mirror
Group=code-mirror
Environment=CODE_MIRROR_ENV=production
Environment=CODE_MIRROR_CLOUD_SOCKET=/run/code-mirror/cloud.sock
Environment=CODE_MIRROR_DB_PATH=/var/lib/code-mirror/code-mirror.db
Environment=CODE_MIRROR_PUBLIC_URL=https://code-mirror.example.com
Environment=CODE_MIRROR_CLOUD_PASSWORD=replace-with-a-long-password
Environment=CODE_MIRROR_RESOURCE_SECRET=replace-with-a-long-random-secret
ExecStart=/usr/local/bin/code-mirror-cloud
Restart=always
RestartSec=5
RuntimeDirectory=code-mirror
RuntimeDirectoryMode=0750
UMask=0007

[Install]
WantedBy=multi-user.target
```

The production playbook adds the `caddy` user to the `code-mirror` group so Caddy can read and write the socket. It restarts Caddy after deployment so the running process picks up the new group membership.

For a guided VPS deployment, use `docs/production-playbook.md` and `deploy/cloud.yml`.
