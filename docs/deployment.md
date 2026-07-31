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

## Optional Direct STUN

The deployment can install coturn as a STUN-only discovery service for the direct WebRTC data path. It does not provide TURN relays: allocations, relay traffic, credentials, TLS/DTLS listeners, and the coturn CLI are disabled. If direct connectivity cannot be established, Code Mirror continues through its existing Cloud tunnel; there is no relay fallback.

Set `code_mirror_stun_enabled=true` and `code_mirror_direct_stun_dns_name` to a dedicated hostname such as `stun.example.com`. With the default IPv4 listener (`0.0.0.0`), publish only an A record that resolves directly to the VPS. Publish an AAAA record only after configuring coturn to listen on IPv6. Do not proxy either record through a CDN, Caddy, or another HTTP/TLS proxy. Open the configured UDP port (default `3478`) directly in both the VPS/provider firewall and host firewall. TCP on the same port is optional for clients that use STUN over TCP. The playbook deliberately does not modify an unknown host firewall.

The defaults are `code_mirror_stun_listen_address=0.0.0.0`, `code_mirror_stun_listen_port=3478`, `code_mirror_stun_external_ip=''`, `code_mirror_stun_realm=code-mirror-stun`, and `code_mirror_stun_server_name='Code Mirror STUN'`. When enabled, `code_mirror_direct_stun_urls` derives to `stun:<DNS>:<port>`; configured URLs must use that hostname and port. Set `code_mirror_stun_external_ip` when coturn is behind NAT. Production always uses Debian's `/etc/turnserver.conf` and `/etc/default/coturn`; path overrides are reserved for isolated test fixtures. A fresh install is allowed only when both files and `coturn.service` are absent; an existing service with alternate configuration or systemd overrides is preserved and causes the enabled preflight to fail.

After deployment, verify from a separate network with coturn's client utility:

```sh
turnutils_stunclient -p 3478 stun.example.com
```

The playbook also verifies that coturn has a local UDP listener. That check cannot prove public DNS, firewall, or NAT reachability.

Set `code_mirror_stun_enabled=false` to stop and disable `coturn.service` and remove its files only when both the Debian enablement file and main configuration have their exact Code Mirror managed markers. A missing, partial, or unrelated coturn installation is left untouched. DNS records and provider or host firewall rules are not changed; remove those separately if they are no longer needed.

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

Caddy is never restarted by this playbook. Its first play preflights and confirms every target host, one at a time, before the deployment play can install packages, build Cloud, create directories, or write any Cloud- or Caddy-managed file. Its second, read-only play recalculates and guards every approved snapshot before the third, per-host deployment play can begin. It renders and hashes the same Caddy template used for deployment in controller memory, along with the local certificate and key SHA-256 hashes, then compares them with the remote certificate, key, site config, and root-owned mode `0600` state at `{{ code_mirror_env_dir }}/caddy-reload.state`. No certificate or key contents are stored in state.

If those comparisons find no drift, deployment continues without a Caddy warning or reload. If a reload is required, the playbook warns with the host and non-secret reasons, then stops before any Cloud- or Caddy-managed file changes unless the operator types exactly `RELOAD CADDY`. Hosts run one at a time so each host has its own acknowledgement; a rejection aborts the complete play. Non-interactive automation must explicitly set `-e code_mirror_confirm_caddy_reload=true`. The all-host guard then recalculates and strictly compares every complete approved snapshot before any deployment write; a changed local input or remote observation, including an illegal state path, aborts and requires a full rerun. After every guard passes, the normal interval before each host's deployment is unavoidable. A rejected or incorrect confirmation leaves managed files unchanged. A state path that is a directory, symlink, or other non-regular object is identified during preflight and must be manually removed or repaired before deployment.

`ansible-playbook --check deploy/cloud.yml` runs only the read-only preflight. It reports predicted reload drift, does not prompt or require confirmation, and ends before deployment writes or a real reload.

Run the focused fixture suite with `deploy/tests/run-caddy-reload-fixtures.sh`.

After confirmation, Cloud handlers are flushed and local socket or TCP health is verified before Caddy reload. The socket check runs as the configured Caddy user, verifying the proxy can traverse the runtime directory and connect rather than merely proving root access. A site-config change uses ordinary `caddy reload`; a certificate, key, or state-only change uses `caddy reload --force`. Successful reload state is written only after reload; failures or interruption therefore cause a retry on the next run. Cloud itself can restart when its binary, environment, or systemd unit changes.

The reload is not isolated to the Code Mirror site: current Caddy streaming behavior can close all `reverse_proxy` WebSocket connections on every configuration reload, including WSS connections for unrelated sites sharing the instance. Schedule confirmed reloads accordingly.

This reload path depends on Caddy's admin API, enabled by default in the standard package. Configuring `admin off` causes reload to fail and leaves the hash state mismatched until the admin API is restored.

For a guided VPS deployment, use `docs/production-playbook.md` and `deploy/cloud.yml`.
