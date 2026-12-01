# Code Mirror

Code Mirror is a remote control plane for Pi. A Go Cloud service runs on a VPS, and a Go/Wails Agent runs on the productivity device. The Agent connects outbound to Cloud and proxies an allowlisted subset of local Pi SDK operations.

## Architecture

```txt
Browser / Mobile PWA
  -> HTTPS Cloud
  -> WebSocket tunnel
  -> Wails Agent
  -> local Pi SDK bridge
```

Selected chats consume bounded content snapshots; Recent views use metadata-only
account hints and authorized history revalidation. See
[ADR-0067](docs/ADR/0067.pi-live-content-and-recent-revalidation.md) for the
live-update and cache-ordering decision. OpenCode support was removed in
[ADR-0153](docs/ADR/0153.pi-only-product.md).

Devices can run Google Antigravity CLI (`agy`) beside Pi. Projects are shared
between backends and a session chooses its backend when it is created; the
choice is immutable. See [ADR-0163](docs/ADR/0163.shared-projects-session-backends.md)
and [ADR-0164](docs/ADR/0164.dual-runtime-backend-routing.md).

The Pi bridge omits invalid individual model records while preserving catalog
size and identity checks. The model picker shows loading, failure, unsupported,
and empty states separately. Failed loads offer a retry; failed refreshes keep
the last loaded list. See
[ADR-0162](docs/ADR/0162.pi-model-catalog-record-isolation.md).

The Web loads the active project session list and archive count from the Cloud
project catalog. It loads archived pages when the user expands the archive. See
[ADR-0174](docs/ADR/0174.use-cloud-project-session-catalog.md).

Session status snapshots update one coding backend at a time. See
[ADR-0175](docs/ADR/0175.scope-runtime-status-by-backend.md).

The Cloud retains the last complete project catalog while refreshing it. See
[ADR-0176](docs/ADR/0176.require-complete-project-session-catalog.md).

## Workspace

- `apps/cloud`: Go Cloud server for auth, devices, WebSocket tunnels, and API routing.
- `apps/agent`: Go/Wails Agent for desktop devices.
- `apps/web`: React/Vite Web UI and mobile PWA.
- `packages/protocol`: Shared Go protocol types for Cloud-Agent RPC.
- `deploy`: VPS deployment examples.
- `docs`: Project design and operating notes.

## Development

See `docs/development.md` for local commands and `docs/deployment.md` for the initial VPS shape.

## Build

```sh
scripts/build-all.sh
```

Build outputs are written to `dist/`.

Build the Wails Agent release metadata with:

```sh
ansible-playbook deploy/agent-release.yml
```

Build a signed, notarized macOS app for sharing:

```sh
scripts/build-agent-macos-app.sh
```

See `docs/macos-distribution.md` for signing, notarization and recipient
requirements.

## Deploy

See `docs/production-playbook.md` for the Ansible VPS playbook.

Third-party Pi bridge license notices are documented in
`docs/third-party-notices.md`.
