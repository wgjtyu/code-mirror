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

- Builds the Web UI.
- Embeds the Web UI into the Cloud binary.
- Builds `dist/code-mirror-cloud` for Linux amd64.
- Uploads the binary to the VPS.
- Uploads the Caddy TLS certificate and private key.
- Renders `/etc/code-mirror/cloud.env` with production settings.
- Renders a systemd service.
- Renders `/etc/caddy/sites-enabled/code-mirror.caddy`.
- Restarts Cloud and Caddy.

By default Cloud listens on a Unix socket at `/run/code-mirror/cloud.sock`, and Caddy proxies to it with `reverse_proxy unix//run/code-mirror/cloud.sock`. The playbook adds the `caddy` user to the `code-mirror` group so it can access the socket. Override `code_mirror_cloud_socket` with an empty value if you need the older TCP listener.

The Cloud build script defaults to `GOOS=linux`, `GOARCH=amd64`, and `CGO_ENABLED=0` because the production VPS target is fixed to Linux amd64. The deploy playbook verifies that the local binary is an x86-64 ELF before uploading it.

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

Then validate and reload Caddy on the VPS:

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

If your server uses a different include directory, override both variables in `deploy/hosts.ini`:

```ini
code_mirror_caddy_import_glob=/etc/caddy/conf.d/*.caddy
code_mirror_caddy_config_path=/etc/caddy/conf.d/code-mirror.caddy
```

The deploy playbook restarts Caddy instead of only reloading it because Unix socket access may depend on newly applied group membership.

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

## Agent Release

Build Wails desktop Agent releases and update metadata for macOS Apple Silicon and Windows amd64:

```sh
ansible-playbook deploy/agent-release.yml
```

Defaults live in `deploy/group_vars/code_mirror_agent.yml`. Override at runtime or in inventory:

```sh
ansible-playbook deploy/agent-release.yml \
  -e agent_release_base_url=https://file.example.com/code-mirror-agent
```

The playbook writes:

- `build/bin/code-mirror-agent_darwin_arm64_<version>`
- `build/bin/code-mirror-agent_windows_amd64_<version>.exe`
- `build/agent_version`
- Optional bsdiff incremental patches when the previous full binary exists and `bsdiff` is installed.

To upload artifacts, configure `agent_release_upload_command`. The command receives `artifact_path` and `artifact_name` as environment variables:

```yaml
agent_release_upload_command: qshell rput your-bucket "$artifact_name" "$artifact_path"
```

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
