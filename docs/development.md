# Development

## Requirements

- Go 1.26 or newer.
- Node.js 20.19 or newer for `apps/web`.
- opencode installed on devices that run the Agent.

## Cloud

Run the Cloud server locally:

```sh
CODE_MIRROR_CLOUD_ADDR=:8080 go run ./apps/cloud/cmd/cloud
```

For production-style local socket testing, use `CODE_MIRROR_CLOUD_SOCKET` instead:

```sh
CODE_MIRROR_CLOUD_SOCKET=/tmp/code-mirror-cloud.sock go run ./apps/cloud/cmd/cloud
curl --unix-socket /tmp/code-mirror-cloud.sock http://localhost/healthz
```

By default, Cloud stores persistent device records in `code-mirror.db` in the current directory. Override it with:

```sh
CODE_MIRROR_DB_PATH=/var/lib/code-mirror/code-mirror.db
```

Device lifecycle endpoints are owner/admin-only. `POST /api/devices/{id}/credentials/rotate` returns a new Agent token while preserving the device ID and all Cloud projects, sessions, routes, and grants; it immediately disconnects the old Agent tunnel. `DELETE /api/devices/{id}` permanently removes the Cloud device record, cached project/session metadata, and all related grants. Neither operation deletes Agent-local configuration, OpenCode state, workspace files, or any other files on the productivity device.

In development mode, `CODE_MIRROR_RESOURCE_SECRET` defaults to a deterministic fallback so that resource URLs remain stable across local restarts. In production you must set it to a long random string; the server refuses to start if it is missing or set to the development default.

Health endpoints:

```sh
curl http://localhost:8080/healthz
curl http://localhost:8080/api/health
```

## Agent

Run the Agent CLI locally:

```sh
go run ./apps/agent/cmd/agent
```

The Agent reads local configuration from the OS user config directory:

```sh
~/Library/Application Support/code-mirror-agent/config.json
%AppData%\code-mirror-agent\config.json
~/.config/code-mirror-agent/config.json
```

Use the Wails desktop Agent settings page to save Cloud URL, Device ID, Device Token, workspace roots, opencode path, and update settings. Environment variables are not used for Agent runtime configuration.

The Agent starts one shared local opencode serve rooted at the first configured workspace root:

```sh
opencode serve --hostname 127.0.0.1 --port <allocated-port>
```

The localhost bind is mandatory. Do not expose raw `opencode serve` to the internet.

Project selection happens through opencode request parameters, not by starting a new process per project. The shared serve root is the process working directory. The request directory is the project/directory selected by the Web console and is forwarded to opencode through query parameters or request metadata.

For example, the Web console asks the Agent for sessions with:

```text
GET /session?directory=/path/to/project
```

The Agent validates every requested directory against `workspaceRoots`, forwards the request through the device tunnel, and keeps raw `opencode serve` bound to `127.0.0.1`.

Shared serve data flow:

- `serveRoot`: workspace root used as the local `opencode serve` working directory.
- `requestDirectory`: selected project/directory for a proxied request, usually serialized as the compatibility `projectPath` tunnel field.
- `sessionID`: primary routing key for messages, events, permissions, questions, and task status.
- `sessionID -> directory`: Agent/Web auxiliary index learned from session responses and session events.
- pending `projectPath`: attribution/display metadata for Inbox and project badges, not the primary routing key.

When opencode returns session records with a `directory`, that directory overrides the request directory for session attribution. Events for unknown session IDs are not assigned to the fallback request directory; they remain unattributed until a session lookup resolves them. This avoids showing permissions or questions under the wrong project when one shared serve handles multiple directories.

Persisted Agent state still uses the legacy SQLite column name `project_path`, but its value is normalized to the shared `serveRoot`. Old per-project records are migrated or removed during Agent startup.

## Web

Install dependencies and build the Web UI:

```sh
npm install --prefix apps/web
npm run build --prefix apps/web
```

## Pi runtime bundle

In production the Agent bundles Node + the Pi bridge and runs them automatically
(no separate Node install). The bundle is prepared by
`scripts/prepare-pi-runtime.sh` and embedded into the prod Agent build
(`-tags prod`). Supported targets are `darwin/arm64` and `windows/amd64`,
pinned to Node 22.23.1 and `@earendil-works/pi-coding-agent` 0.84.1.

Prepare the bundle for the current platform and build the prod Agent CLI:

```sh
BUILD_PI_BUNDLE=1 scripts/build-agent.sh
```

Or prepare a single target's archive directly (writes the target-specific
`apps/agent/internal/pibundle/assets/pi-runtime-<target>.zip`, e.g.
`pi-runtime-darwin-arm64.zip`):

```sh
scripts/prepare-pi-runtime.sh . darwin arm64
```

The generated archives are git-ignored; a prod build hard-fails if preparation
did not create the asset for the current target. The prepared payload is
~80 MB (compressed) and contains ~19k files. Development builds
(`BUILD_PI_BUNDLE` unset) embed no bundle and the `pi-bridge` path fields fall
back to explicit development overrides.

To clear the bridge override and use the bundled runtime, leave the Bridge Path
empty in the Agent settings page. The Bridge field is an advanced development
override and must point at the Code Mirror build output
`apps/pi-bridge/dist/main.js` — never the npm `pi` package, `pi.cmd`, or a CLI
wrapper.

## Verification

Run the current checks before committing:

```sh
go test ./...
npm run build --prefix apps/web
npm run build --prefix apps/agent/frontend
```
