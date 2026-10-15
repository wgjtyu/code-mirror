# Production Playbook

This playbook deploys the Cloud service and embedded Web UI to a VPS for personal use.

## Prerequisites

- A VPS reachable over SSH.
- A domain pointed at the VPS.
- Ansible installed locally.
- systemd on the VPS.
- Local Go and Node.js toolchains.

## Deploy

Create an inventory from the example:

```sh
cp deploy/hosts.ini.example deploy/hosts.ini
```

Edit `deploy/hosts.ini` and set the host, domain, public URL, `code_mirror_cloud_password`, and `code_mirror_resource_secret` (a long random string used to sign opaque resource IDs). You can also put secrets in Ansible Vault instead of plain inventory.

Cloud deployment defaults live in `deploy/group_vars/all.yml`. Site-specific values, including Caddy include paths, should live in `deploy/hosts.ini` under `[code_mirror:vars]`.

Run the playbook:

```sh
ansible-playbook -i deploy/hosts.ini deploy/cloud.yml
```

The script performs these steps:

- First performs a read-only Caddy reload preflight and confirms every target host before any host is deployed.
- Then recalculates and guards every approved snapshot before starting per-host deployment.
- Builds the Web UI and Cloud binary only after the preflight permits deployment.
- Uploads the root-owned binary, environment, systemd unit, TLS files, and Caddy site config.
- Starts Cloud when needed, verifies the local upstream, and reloads Caddy only when the preflight detected managed-file drift.

The preflight renders and hashes the exact deployment Caddy template in controller memory and compares its SHA-256, plus the local certificate and key hashes, against the remote managed files and root-owned `0600` state at `{{ code_mirror_env_dir }}/caddy-reload.state`. A no-change run emits no Caddy warning and does not reload Caddy. When reload is required, the playbook displays the host and non-secret reasons, then makes no Cloud- or Caddy-managed file changes until the operator enters the exact phrase `RELOAD CADDY`. The subsequent all-host guard recalculates and compares every approved snapshot before deployment begins; any changed local input, remote observation, or illegal state path aborts and requires a full rerun. The interval after all guards pass and before each host deploys is unavoidable. A directory, symlink, or other non-regular state path must be manually removed or repaired before deployment. For non-interactive deployment, explicitly acknowledge the impact with:

```sh
ansible-playbook -i deploy/hosts.ini deploy/cloud.yml \
  -e code_mirror_confirm_caddy_reload=true
```

An incorrect phrase aborts the play before managed-file writes. Hosts run one at a time, and all hosts must be acknowledged before deployment starts on any host. The acknowledgement is needed only when preflight requires a reload. In check mode, the playbook reports predicted reloads without prompting or requiring confirmation, then stops before deployment writes or a real reload.

Run the focused fixture suite with `deploy/tests/run-caddy-reload-fixtures.sh`.

## Optional Direct STUN

Enable direct WebRTC candidate discovery with these inventory or Vault variables:

```ini
code_mirror_stun_enabled=true
code_mirror_direct_stun_dns_name=stun.example.com
code_mirror_stun_listen_address=0.0.0.0
code_mirror_stun_listen_port=3478
# Set only when the VPS is behind NAT.
code_mirror_stun_external_ip=
code_mirror_stun_realm=code-mirror-stun
code_mirror_stun_server_name=Code Mirror STUN
```

`code_mirror_direct_stun_urls` automatically becomes `stun:stun.example.com:3478` when STUN is enabled; configured URLs must use that hostname and port. The playbook supports Debian-family coturn only and installs it only when enabled. Its generated configuration is STUN-only: it enables no TURN allocations or relay fallback, has no credentials, and disables TLS/DTLS listeners and the coturn CLI. Logs go to syslog/journald rather than an unbounded application log file. Production always uses Debian's `/etc/turnserver.conf` and `/etc/default/coturn`; path overrides are reserved for isolated test fixtures. The enabled preflight treats an existing `coturn.service` with both canonical files absent as an unmanaged installation, because it may have alternate configuration or systemd overrides.

Create `stun.example.com` as a DNS-only A record that resolves directly to the VPS when using the default IPv4 listener (`0.0.0.0`). Publish an AAAA record only after configuring coturn to listen on IPv6. It must not be proxied by a CDN, Caddy, or any HTTP/TLS proxy. Open UDP `3478` (or the configured port) directly in both the provider firewall and host firewall. TCP on that port is optional for STUN-over-TCP clients. The playbook does not guess or manage an unknown host firewall.

Verify from a client on a separate network after deployment:

```sh
turnutils_stunclient -p 3478 stun.example.com
```

The deployment verifies only that coturn has a local UDP listener; it cannot verify public DNS, firewall, or NAT traversal. If STUN or direct WebRTC fails, Code Mirror keeps using the existing Cloud tunnel. It does not deploy TURN, so symmetric NAT and other blocked peer-to-peer cases have no relay fallback.

To disable the local STUN service, set `code_mirror_stun_enabled=false` and rerun the playbook. It stops and disables `coturn.service` and removes its files only when both the Debian enablement file and main configuration have their exact Code Mirror managed markers. Missing, partially managed, and unrelated coturn installations are preserved. DNS records and provider or host firewall rules remain the operator's responsibility.

By default `code_mirror_runtime_dir` is `/run/code-mirror`, `code_mirror_cloud_socket` is derived from it as `/run/code-mirror/cloud.sock`, and Caddy proxies to it with `reverse_proxy unix//run/code-mirror/cloud.sock`. A custom runtime directory must be a single safe path component directly below `/run`, with the socket directly inside it. Override `code_mirror_cloud_socket` with an empty value if you need the older TCP listener.

Unix socket mode installs the `acl` package independently of the overridable base-package list. On every Cloud start, a privileged `ExecStartPre` installs the access and default ACLs before Cloud can create the socket, so the new socket inherits Caddy's `rw-` entry. Systemd then reapplies its `RuntimeDirectoryMode=0700` baseline while launching Cloud, which can reset the directory access ACL mask, and an identical `ExecStartPost` restores that mask. The named `caddy` user has traverse-only (`--x`) directory access; Caddy cannot list, create, or delete directory entries. The data directory remains mode `0700`, Cloud uses `UMask=0007`, and explicit ACL entries provide the narrow exception to the runtime directory's `0700` systemd baseline while keeping its owning-group entry at `---`.

As a migration from older deployments, the playbook checks the persistent `code-mirror` group entry and uses `gpasswd --delete` only when `caddy` is listed, preserving all other supplementary groups. It does not restart Caddy. An already-running Caddy process may retain the old supplementary GID in memory until it is restarted outside this playbook, but mode `0700` on the data directory and `group::---` on the runtime ACL immediately prevent that credential from granting access. Cloud remains `code-mirror:code-mirror` and receives no access to Caddy's TLS private key.

The application directory and Cloud binary are root-owned mode `0755`. The service user can execute the binary but cannot replace it.

The Cloud build script defaults to `GOOS=linux`, `GOARCH=amd64`, and `CGO_ENABLED=0` because the production VPS target is fixed to Linux amd64. The deploy playbook verifies that the local binary is an x86-64 ELF before uploading it.

## Optional Idle Web Push (VAPID)

Cloud can send a Web Push notification when a task started through Cloud with `prompt_async` reaches idle, reaching every subscribed device of the account whose page is suspended or closed, including a phone that did not start the task. It is opt-in and all-or-none: set all three of these inventory or Vault variables together, or leave all three unset to keep Web Push disabled. The playbook rejects a partial set before any deployment write, and Cloud repeats the check at startup, where it also validates that the public key is an uncompressed P-256 point, the private key is a matching 32-byte scalar, and the subject is a `mailto:` or `https:` URL.

Generate a fresh key pair:

```sh
npx web-push generate-vapid-keys --json
```

Then put the values in Ansible Vault (never plain inventory or this repo):

```ini
code_mirror_vapid_public_key=<publicKey from the output>
code_mirror_vapid_private_key=<privateKey from the output>
code_mirror_vapid_subject=mailto:admin@code-mirror.example.com
```

Redeploy with the playbook. The values render only into the root-owned mode `0600` `/etc/code-mirror/cloud.env` as `CODE_MIRROR_VAPID_PUBLIC_KEY`, `CODE_MIRROR_VAPID_PRIVATE_KEY`, and `CODE_MIRROR_VAPID_SUBJECT`; the env-file task runs with `no_log` and the deployment summary prints only whether idle Web Push is enabled. The manual service example (`deploy/systemd/code-mirror-cloud.service.example`) shows the equivalent `Environment` lines, with `EnvironmentFile` preferred for the private key.

Keep the private key in your disaster-recovery backups; without it Cloud cannot sign pushes and every send fails until the key is replaced. Rotate by generating a new pair, updating all three variables, and redeploying; the Web client detects the changed application-server key and re-subscribes automatically, and old subscriptions are discarded.

Verify after deployment: enable "Push notifications" in the installed app's Settings, then run a Cloud task to idle while the page is closed. The push-only service worker shows the native notification; the durable in-app notification history is authoritative regardless of native display. Approval and question pushes from Inbox also arrive while every page is closed.

After three distinct task-idle notifications accepted by the push service without later visible, authenticated app activity, that subscription's future native idle pushes pause; a push-service `2xx` is acceptance only, never proof of display or open. Interaction pushes (approvals and questions) are exempt and neither advance nor stop at the threshold. Opening or foregrounding the bound app resets only that device and resumes its idle pushes. Suppressed and old native pushes are never replayed; the durable in-app history stays available and reconciles via HTTP snapshot plus SSE, not WSS (ADR-0040, ADR-0083).

Web Push on iOS/iPadOS requires iOS/iPadOS 16.4+, an HTTPS origin, and an installed home-screen app — a Safari tab cannot push. Add the app with Share → "Add to Home Screen", open it, then grant the notification permission by activating the "Enable push" control inside that user gesture; Safari ignores permission requests without one.

Idle Web Push assumes a single Cloud process. Durable watchers, the one-per-device Agent event subscriber, and the push outbox are not distributed; do not run multiple Cloud processes behind the proxy until shared leasing, cross-process coordination, and safe outbox claiming exist (ADR-0039).

## Cloud Logs

Production Cloud logs are written to:

```txt
/var/lib/code-mirror/logs/detail.log
```

The Cloud service uses zap JSON logs in production. logMansion forwarding is enabled by default at debug level, but only starts when these inventory values are set:

```ini
code_mirror_log_backend=https://log.example.com/
code_mirror_log_project_id=1
code_mirror_log_key=replace-with-log-key
```

Override `code_mirror_log_enabled=false` to disable remote forwarding while keeping local file logs. Keep `code_mirror_log_key` in ignored inventory or Ansible Vault.

Use the project opencode subagent `agent-log-investigator` for production LogMansion log queries.

Keep `code_mirror_log_backend` with a trailing slash, for example `https://log.atsuas.cn/`. The LogMansion client concatenates this value with `api/log/new2`.

Code Mirror currently pins `github.com/wgjtyu/logMansion v0.0.2`. Do not upgrade it to `v0.0.3` without fixing timestamp encoding: `v0.0.3` emits `ts` as a string, while the LogMansion server expects an int64 millisecond timestamp.

## TLS Certificate

The playbook expects an ESA/origin certificate and private key on the local machine:

```txt
deploy/certs/origin.crt
deploy/certs/origin.key
```

These files are ignored by git. During deployment they are uploaded to the VPS:

```txt
/etc/caddy/certs/code-mirror-origin.crt
/etc/caddy/certs/code-mirror-origin.key
```

The Caddy site config uses them explicitly:

```caddyfile
tls /etc/caddy/certs/code-mirror-origin.crt /etc/caddy/certs/code-mirror-origin.key
```

Override the paths in `deploy/hosts.ini` if your local certificate filenames or remote paths differ.

## Existing Caddy

The playbook does not overwrite `/etc/caddy/Caddyfile`. It writes only the Code Mirror site file under `/etc/caddy/sites-enabled/` and validates that the main Caddyfile imports that directory.

Add this line to `/etc/caddy/Caddyfile` before the first deployment if it is not already present:

```caddyfile
import /etc/caddy/sites-enabled/*.caddy
```

Then validate Caddy on the VPS. Before manually running `caddy reload --force`, account for the shared WSS disconnection risk and obtain explicit operator confirmation for the maintenance window:

```sh
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --force
```

If your server uses a different include directory, override both variables in `deploy/hosts.ini`:

```ini
code_mirror_caddy_import_glob=/etc/caddy/conf.d/*.caddy
code_mirror_caddy_config_path=/etc/caddy/conf.d/code-mirror.caddy
```

The playbook does not overwrite `/etc/caddy/Caddyfile` and never restarts Caddy. Before changing managed files it calculates expected SHA-256 hashes for the controller certificate, key, and the exact rendered site template, then compares them with remote files and root-owned mode `0600` state at `/etc/code-mirror/caddy-reload.state`. These hashes contain no secret file contents.

After the explicit acknowledgement, Cloud handlers are flushed, Cloud is started, and its local socket or TCP health endpoint must pass before reload. The Unix-socket check executes as the configured Caddy user, so it verifies the proxy user's actual ability to traverse the runtime directory and connect; the TCP fallback is unchanged. A changed site config uses ordinary `caddy reload`; when only the certificate, key, or reload state changed, the playbook uses `caddy reload --force`. Successful hash state is written only after reload succeeds. A failed or interrupted reload leaves state mismatched, so the next run retries; interruption after reload but before the state write can cause one repeated reload. Cloud itself may restart when its binary, environment, or unit changes.

Reload is a shared-Caddy operation, not a Code Mirror-only change. Current Caddy streaming behavior can terminate all `reverse_proxy` WSS connections on a reload, including connections for unrelated sites on the same instance. Schedule the confirmed operation with that limitation in mind.

Graceful reload depends on Caddy's admin API, which the standard Caddy package enables by default. A main configuration containing `admin off` prevents reload; validation can still succeed, but the hash state remains mismatched until the admin API is restored.

## Verify Cloud

```sh
curl https://code-mirror.example.com/healthz
```

Then open `https://code-mirror.example.com` in a browser and log in as `admin` with `CODE_MIRROR_CLOUD_PASSWORD`.

## Register Agent

Build the Agent CLI for local testing:

```sh
scripts/build-agent.sh
```

In the Web UI, register a device and copy the returned token. Open the Wails Agent on your productivity device and save these values in the settings page:

- Cloud URL: `https://code-mirror.example.com`
- Device ID: the registered device ID.
- Device Token: the token returned during registration.
- Workspace Roots: one allowed local project root per line.

The Agent stores settings in the OS user config directory and restarts its tunnel immediately after saving.

To move the same Cloud device record to a new Agent installation, rotate its credentials with `POST /api/devices/{id}/credentials/rotate`, then update the Agent token. Rotation preserves Cloud metadata and sharing grants but closes the old tunnel immediately. Deleting a device with `DELETE /api/devices/{id}` permanently removes its Cloud metadata and grants; it never deletes files, settings, or OpenCode data stored on the Agent machine.

## Agent Release

Build Wails desktop Agent releases and update metadata for macOS Apple Silicon and Windows amd64:

```sh
ansible-playbook -i deploy/hosts.ini deploy/agent-release.yml
```

Set `code_mirror_agent_qiniu_bucket` and `code_mirror_agent_base_url` in `deploy/hosts.ini`. Override the retention defaults (`code_mirror_agent_keep_full_count`, default 2, and `code_mirror_agent_keep_incremental_count`, default 10) in the same file; set `code_mirror_agent_prune_dry_run=true` to report planned deletions first. See `docs/deployment.md` and ADR-0080.

The playbook writes:

- `build/bin/code-mirror-agent_darwin_arm64_<version>`
- `build/bin/code-mirror-agent_windows_amd64_<version>.exe`
- `build/agent_version`
- Optional bsdiff incremental patches when the previous full binary exists and `bsdiff` is installed.

After the upload and the remote manifest check succeed, the playbook prunes older artifacts with `scripts/prune-agent-releases.sh`. Retention is per platform: the newest two full packages and the newest ten incremental patches stay, while `agent_version` and objects that do not match a known release name are never deleted. Pruning runs last and fails the release when the listing, the just-published version, or the deletion outcome cannot be verified. Run the focused fixture suite from the repository root with `deploy/tests/run-agent-release-prune-fixtures.sh`.

## Agent Auto Update

The Wails Agent supports Workmate-style update metadata:

```json
{
  "version": "20260609_123456_abcdef0",
  "downloadUrl": {
    "darwin_arm64": "https://.../code-mirror-agent_darwin_arm64_...",
    "windows_amd64": "https://.../code-mirror-agent_windows_amd64_...exe"
  },
  "sha1": {
    "darwin_arm64": "...",
    "windows_amd64": "..."
  },
  "incremental": {
    "darwin_arm64": {
      "oldVersion": { "link": "https://.../old_to_new_incremental", "sha1": "..." }
    },
    "windows_amd64": {
      "oldVersion": { "link": "https://.../old_to_new_incremental", "sha1": "..." }
    }
  }
}
```

Enable auto update in the Agent settings page by setting the update metadata URL to `https://file.example.com/code-mirror-agent/agent_version` and turning on automatic updates.

The Agent first tries an incremental patch for the current version, verifies SHA1, falls back to the full binary if needed, starts a detached updater copy, replaces the running executable, and restarts.

## Rollback

The playbook replaces `/opt/code-mirror/code-mirror-cloud`. To roll back, copy a previous binary to that path and restart:

```sh
sudo systemctl restart code-mirror-cloud
```

## Logs

```sh
sudo journalctl -u code-mirror-cloud -f
```
