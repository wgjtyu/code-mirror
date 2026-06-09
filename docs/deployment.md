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
  reverse_proxy 127.0.0.1:8080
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
Environment=CODE_MIRROR_CLOUD_ADDR=127.0.0.1:8080
Environment=CODE_MIRROR_DB_PATH=/var/lib/code-mirror/code-mirror.db
ExecStart=/usr/local/bin/code-mirror-cloud
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

For a guided VPS deployment, use `docs/production-playbook.md` and `deploy/cloud.yml`.
