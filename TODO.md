# Code Mirror TODO

## Current MVP

- [x] Add SQLite persistence for cloud devices.
- [x] Replace shell deploy with Ansible playbook.
- [x] Add Agent Wails release packaging playbook.
- [x] Add Agent auto update core and release metadata.
- [x] Initialize repository scaffold for Go cloud, Wails agent, React web, and shared protocol.
- [x] Implement cloud server health endpoint and configuration loading.
- [x] Implement user authentication for the cloud server.
- [x] Implement device registration and device token revocation.
- [x] Implement Agent-to-Cloud WebSocket tunnel with heartbeat and reconnect.
- [x] Implement request/response RPC routing between Cloud and Agent.
- [x] Implement Agent-side opencode process management.
- [x] Implement Agent-side project instance management for multiple local projects.
- [x] Proxy the initial opencode API allowlist through Agent.
- [x] Implement Web UI login, device list, project list, session list, and chat view.
- [x] Add development, VPS deployment, and Agent setup documentation.

## Security Requirements

- [x] Keep `opencode serve` bound to `127.0.0.1` only.
- [x] Require HTTPS for Cloud in production.
- [x] Use per-device tokens for Agent registration and tunnel authentication.
- [x] Support device token revocation from Cloud.
- [x] Restrict Cloud-to-Agent calls to an explicit opencode API allowlist.
- [x] Add request size limits and RPC timeouts.
- [x] Add workspace allowlist enforcement on Agent.
- [ ] Require confirmation for high-risk actions such as shell execution, permission approval, and file writes.
- [ ] Avoid storing prompt, code, and file content on Cloud by default.
- [ ] Add audit logs for user, device, action, status, and timestamp.

## Long-Term Roadmap

- [ ] Add TOTP or passkey-based second-factor authentication.
- [ ] Add end-to-end encryption for Agent RPC payloads.
- [ ] Add multi-user and team support.
- [ ] Add Cloud-side retention policies for logs and temporary artifacts.
- [ ] Add Wails tray integration for macOS, Linux, and Windows.
- [ ] Add macOS LaunchAgent installation support.
- [ ] Add Linux systemd user service installation support.
- [ ] Add Windows Service or startup task installation support.
- [ ] Add QR-code pairing for Agent registration.
- [ ] Add automatic opencode binary detection and diagnostics.
- [ ] Add project discovery from opencode history and manually configured workspace roots.
- [ ] Add project pinning and recent-project shortcuts.
- [ ] Add file diff view for sessions.
- [ ] Add permission request inbox in the Web UI.
- [ ] Add offline device notifications.
- [ ] Add mobile PWA install metadata and offline shell.
- [x] Add release packaging for Cloud and Agent.
- [ ] Add Docker and systemd deployment examples for VPS.
- [x] Add Caddy reverse proxy example with automatic HTTPS.
- [ ] Add integration tests for Cloud-Agent RPC flows.
