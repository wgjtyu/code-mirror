# Code Mirror

Code Mirror is a remote control plane for opencode. A Go Cloud service runs on a VPS, and a Go/Wails Agent runs on the productivity device. The Agent connects outbound to Cloud and proxies an allowlisted subset of local `opencode serve` APIs.

## Architecture

```txt
Browser / Mobile PWA
  -> HTTPS Cloud
  -> WebSocket tunnel
  -> Wails Agent
  -> localhost opencode serve
```

`opencode serve` must stay bound to `127.0.0.1`. Cloud should never directly expose a raw opencode port.

Pi devices use an Agent-local SDK bridge. Selected chats consume bounded content
snapshots; Recent views use metadata-only account hints and authorized history
revalidation. See [ADR-0067](docs/ADR/0067.pi-live-content-and-recent-revalidation.md)
for the live-update and cache-ordering decision.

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

## Deploy

See `docs/production-playbook.md` for the Ansible VPS playbook.

Third-party Pi bridge license notices are documented in
`docs/third-party-notices.md`.
