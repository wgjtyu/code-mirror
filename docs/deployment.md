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
ExecStartPre=+/usr/bin/setfacl --set u::rwx,u:caddy:--x,g::---,m::--x,o::---,d:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::--- /run/code-mirror
ExecStart=/usr/local/bin/code-mirror-cloud
ExecStartPost=+/usr/bin/setfacl --set u::rwx,u:caddy:--x,g::---,m::--x,o::---,d:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::--- /run/code-mirror
Restart=always
RestartSec=5
RuntimeDirectory=code-mirror
RuntimeDirectoryMode=0700
UMask=0007
ReadWritePaths=/var/lib/code-mirror /run/code-mirror

[Install]
WantedBy=multi-user.target
```

The production playbook installs the `acl` package whenever Unix socket mode is enabled, independently of its overridable base-package list. On every Cloud start, a root-privileged `ExecStartPre` installs the access and default ACLs before Cloud can create the socket, ensuring the new socket inherits Caddy's `rw-` entry. Systemd then reapplies its `RuntimeDirectoryMode=0700` baseline while launching Cloud, which can reset the directory access ACL mask, so an identical `ExecStartPost` restores the effective mask afterward. The named `caddy` user receives only traverse (`--x`) access to the directory; Caddy can connect but cannot list, create, or delete directory entries. The Cloud data directory remains mode `0700`, Cloud uses `UMask=0007`, and explicit ACL entries provide the narrow runtime-directory exception while keeping its owning-group entry at `---`. Cloud remains `code-mirror:code-mirror` without access to Caddy's TLS private key.

Older playbook versions added `caddy` to the persistent `code-mirror` group. Deployment now checks that specific membership with `getent` and removes only it with `gpasswd --delete`, preserving Caddy's other supplementary groups and never restarting Caddy. The running process can retain the old GID in memory, but the private data-directory mode and runtime `group::---` ACL immediately prevent it from granting access.

The Cloud application directory and binary are root-owned mode `0755`, so the service user can execute but cannot replace its own binary.

Caddy is enabled and started before its managed files are changed, but it is never restarted by this playbook. After deploying and validating the complete configuration, the playbook hashes the remote certificate, private key, and site config with SHA-256 and compares those hashes with root-owned mode `0600` state in `/etc/code-mirror/caddy-reload.state`. No certificate or key contents are stored there.

Cloud handlers are flushed and local socket or TCP health is verified before a required forced graceful Caddy reload. The socket check runs as the configured Caddy user, verifying the proxy can traverse the runtime directory and connect rather than merely proving root access. Successful reload state is written atomically only after reload; failures or interruption therefore cause a retry on the next run. Cloud itself can restart when its binary, environment, or systemd unit changes, while Caddy is only started or gracefully reloaded.

This reload path depends on Caddy's admin API, enabled by default in the standard package. Configuring `admin off` causes reload to fail and leaves the hash state mismatched until the admin API is restored.

For a guided VPS deployment, use `docs/production-playbook.md` and `deploy/cloud.yml`.
