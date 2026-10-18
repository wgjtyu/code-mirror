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

`DELETE /api/resources/projects/{id}` deletes one OpenCode project and its full subtree. It requires owner access, deletes project sessions through the Agent first, then removes project/session grants, preferences, watches, notifications, and metadata in one transaction. Busy sessions, or an offline Agent while project sessions remain, leave Cloud state unchanged. A project-deletion tombstone stops later catalog syncs from recreating the project; opening the same path again through `/project/current` intentionally restores an empty project. See [ADR-0107](ADR/0107.opencode-project-deletion.md).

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
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web run build
```

## Pi bridge runtime

Production builds use the `prod` tag for production behavior but do not bundle
Node.js or the Pi SDK. For development, install Node.js 22.19 or newer with
pnpm available on `PATH`. Before a direct Go build or test, prepare the
generated bridge assets with:

```sh
scripts/ensure-pi-bridge-assets.sh
```

The ensure step fingerprints the current bridge source and skips unchanged
assets. `build-agent.sh` and the Wails build/dev startup hook run it
automatically. Restart `wails dev` after changing the Pi bridge source; do not
build an Agent from an older ignored `dist` or embedded asset directory. See
[ADR-0070](ADR/0070.require-current-embedded-pi-bridge.md).

The Agent embeds the bridge files and automatically finds Node.js on `PATH` and
in standard macOS and Windows installation locations. On first Pi use it runs
`npm ci --omit=dev --ignore-scripts` in a versioned cache directory to install
the pinned SDK dependencies. It first looks for npm next to the selected Node
executable, including `npm.cmd` on Windows. No Pi path settings are required.
See [ADR-0076](ADR/0076.use-npm-for-agent-pi-runtime.md).

On Windows, approved Pi `bash` tool calls run through Git Bash rather than
`%ComSpec%`. The Agent discovers Bash from the selected Git installation,
standard Git for Windows locations, or `PATH`; it does not fall back to CMD.
See [ADR-0079](ADR/0079.use-git-bash-for-windows-pi-shell.md).

The bridge must load `@earendil-works/pi-coding-agent@0.84.1` and speaks the
Code Mirror `pi-bridge.v11` JSONL protocol. Version 11 adds estimated context
usage to chat history snapshots and Pi chat events; version 10 added the
Agent-only `limits.set` control operation for the approval-review and
model-catalog slot pool; version 9 added tuple-scoped Pi session status
replacements; version 8 added Agent-brokered `write`, `edit`, and `bash` tools
with Pi-owned approvals; version 7 added bounded pre-ready startup-stage
diagnostics, and version 6 added workspace-contained read-only tools. The
protocol also supports the session catalog, text chat, bounded sequenced chat
events, and native model catalog and selection operations. Agents still accept
versions 4 through 10 with their reported capabilities disabled or reduced. Do
not configure the npm `pi`
CLI, `pi.cmd`, or another CLI wrapper as the bridge.

Active Pi chat runtimes reconcile idle SDK state with externally modified
session files while live event subscribers exist. See
[ADR-0062](ADR/0062.refresh-externally-modified-pi-sessions.md).

Running SDK sessions publish sanitized chat replacements, coalesced over 100ms,
with an immediate final flush and bounded, backpressured JSONL output. Web shares
history/event cursor ordering across selected chats, background tasks and Recent
previews, and retries failed initial snapshots without waiting for another event.
The account stream carries only canonical identity, cursor and status in
`pi_session_activity`; status-index events do not trigger history reads.

Visible Recent views serialize authorized reads, revalidate catalog metadata
every 30 seconds and check the 20 most recent previews every 60 seconds as a
missed-event fallback. Content hints coalesce targeted reads; hidden/offline views
and revoked scopes cancel pending work. These changes preserve `pi-bridge.v9`.
See [ADR-0067](ADR/0067.pi-live-content-and-recent-revalidation.md).

Pi chat reads only literal API keys or OAuth records from the local Pi
`auth.json`. Command-backed credentials are rejected and never executed. Model
responses expose only bounded identifiers, display names, token limits, and a
reasoning flag. Provider credentials, URLs, headers, costs, sampling and
compatibility data, native session IDs, and absolute workspace paths remain
local. The `read`, `grep`, `find`, and `ls` tools are confined to the current
workspace. Workspace-contained `write` and `edit` operations execute through
the Agent broker; external files and every shell command require a Web Inbox
approval. User extensions from `~/.pi/agent/extensions` are loaded with their
normal local authority; project extensions, settings/package extension sources,
attachments, skills, prompt templates, themes, and unbrokered built-in mutation
or shell tools remain disabled. Extensions can still perform local actions with
their own full process authority. Standard Pi context files are loaded for each
cwd-bound session runtime: the global `agentDir` file is followed by matching
files from filesystem ancestors through the current directory, with the SDK's
normal same-directory override rules. Context becomes model system-prompt content
but does not expand tool permissions. Source context is not directly serialized
into Cloud/Web transcript storage, although responses or extensions may repeat
its content. See [ADR-0073](ADR/0073.enable-user-pi-extensions.md) and
[ADR-0078](ADR/0078.restore-standard-pi-context-files.md).

Pi's SDK-facing `bash.timeout` parameter is measured in seconds. The bridge
normalizes it to milliseconds for the strict reverse tool frame consumed by the
Agent. An omitted timeout runs for at most 120 seconds; an explicit timeout may
request up to 120 seconds. Human approval waiting has no timeout and does not
reduce the shell execution budget; cancellation or runtime/session shutdown
still cancels the pending request. The Agent returns bounded error categories
such as `tool_timed_out` and `approval_rejected` without exposing the command or
its output.

## Verification

Run the current checks before committing:

```sh
scripts/ensure-pi-bridge-assets.sh
go test ./...
pnpm --dir apps/pi-bridge test
pnpm --dir apps/web run build
pnpm --dir apps/agent/frontend run build
```
