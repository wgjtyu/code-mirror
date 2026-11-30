# Development

## Requirements

- Go 1.26 or newer.
- Node.js 20.19 or newer for `apps/web`.
- Node.js available on devices that run the Agent (the Pi SDK sidecar uses npm).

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

Device lifecycle endpoints are owner/admin-only. `POST /api/devices/{id}/credentials/rotate` returns a new Agent token while preserving the device ID and all Cloud projects, sessions, routes, and grants; it immediately disconnects the old Agent tunnel. `DELETE /api/devices/{id}` permanently removes the Cloud device record, cached project/session metadata, and all related grants. Neither operation deletes Agent-local configuration, workspace files, or any other files on the productivity device.

`DELETE /api/resources/projects/{id}` deletes one Pi project and its full subtree. It requires owner access, deletes project sessions through the Agent first, then removes project/session grants, preferences, notifications, and metadata in one transaction. Busy sessions, or an offline Agent while project sessions remain, leave Cloud state unchanged. A project-deletion tombstone stops later catalog syncs from recreating the project. See [ADR-0153](ADR/0153.pi-only-product.md) for the Pi-only product decision.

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

Use the Wails desktop Agent settings page to save Cloud URL, Device ID, Device Token, workspace roots, Pi approval settings, and update settings. Environment variables are not used for Agent runtime configuration.

The Agent starts one local Pi SDK sidecar. The sidecar keeps models and credentials
local. Browser access is limited to catalog, text chat, and approval operations.

Project selection uses the Pi project catalog. The Web console lists Pi projects
through the coding-agent operation union, and every session operation carries the
canonical Pi project id.

Shared routing:

- `projectId`: canonical Pi project id selected in the Web console.
- `sessionId`: native Pi session id (ADR-0131) used for chat, events, and approvals.
- `projectPath`: bounded project metadata key, not the native workspace path.
- pending approvals: Pi approval events, scoped to a device and session.

The Agent validates every requested directory against `workspaceRoots`. Selected
chats consume bounded content snapshots. Antigravity sends ordered `chat.patch` frames on
both direct and relay streams. The Web client resumes from its last applied frame
through `chat.replay`. It reads history only if it has no usable baseline.
See [ADR-0169](ADR/0169.stream-antigravity-chat-patches.md).
For an existing Antigravity session, Agent stages history from a separate ACP reader.
It checks UTF-8 byte counts at turn boundaries before publishing the snapshot.
Opening a session does not cancel a native turn. Idle restored sessions revalidate
on access after a native timestamp change or one minute. Active turns keep streaming.
See [ADR-0170](ADR/0170.verify-antigravity-history-on-load.md).
After a successful Codex turn, the Agent generates a short title for an unnamed
thread and syncs it through the session index. The title appears after the
reply. See [ADR-0173](ADR/0173.generate-codex-session-titles.md).
Recent views use metadata-only account hints and authorized history revalidation.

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
Code Mirror `pi-bridge.v12` JSONL protocol. Version 12 adds Pi compaction
summaries and visible thinking content to chat history and chat events;
version 11 added measured output token speed, and version 10 added estimated
context usage. Version 10 also added
the Agent-only `limits.set` control operation for the approval-review and
model-catalog slot pool; version 9 added tuple-scoped Pi session status
replacements; version 8 added Agent-brokered `write`, `edit`, and `bash` tools
with Pi-owned approvals; version 7 added bounded pre-ready startup-stage
diagnostics, and version 6 added workspace-contained read-only tools. The
protocol also supports the session catalog, text chat, bounded sequenced chat
events, manual context compaction through `chat.compact`, and native model
catalog and selection operations. A `chat.prompt` can carry up to four images
or UTF-8 text files, bounded per file and in total; the bridge turns images into
Pi image content and text files into `<file>` blocks. Other binary files are
rejected. Agents still accept versions 4 through 12 with their reported
capabilities disabled or reduced. Do not configure the npm `pi` CLI, `pi.cmd`,
or another CLI wrapper as the bridge.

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
missed-event fallback. Each metadata batch coalesces its resource-list reads into
one trailing refresh; content hints coalesce targeted reads, and hidden/offline
views and revoked scopes cancel pending work. These changes preserve
`pi-bridge.v9`. See [ADR-0067](ADR/0067.pi-live-content-and-recent-revalidation.md)
and [ADR-0135](ADR/0135.pi-recent-poll-cycle-coalescing.md).

Pi chat reads only literal API keys or OAuth records from the local Pi
`auth.json`. Command-backed credentials are rejected and never executed. Model
responses expose only bounded identifiers, display names, token limits, and a
reasoning flag. Provider credentials, URLs, headers, costs, sampling and
compatibility data and absolute workspace paths remain local. Session IDs are
the public native Pi IDs described in ADR-0131. The `read`, `grep`, `find`, and
`ls` tools are confined to the current workspace. Workspace-contained `write` and `edit` operations execute through
the Agent broker; external files and every shell command require a Web Inbox
approval. An approval decision can carry an optional user note. A note on a
rejection becomes text after the `approval_rejected` error; a note on an allow
is returned as a separate tool-result text block after execution. Notes apply
only to that tool call, are bounded to 1024 bytes, and are excluded from the
local approval audit. See
[ADR-0146](ADR/0146.pi-approval-user-note.md). User extensions from
`~/.pi/agent/extensions` are loaded with their normal local authority; project
extensions, settings/package extension sources,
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

## Antigravity backend

The Agent can run Google Antigravity CLI (`agy`) next to Pi. The backend is
optional and starts only when the binary is available.

Install and sign in on the device:

```sh
brew install --cask antigravity-cli   # versioned install, auto-update disabled
agy acp --login                       # browser sign-in; paste the code over SSH
agy models                            # confirm the account's model list
```

The Agent resolves `agy` from `PATH`. Set `agyBinaryPath` in the Agent config to
use an explicit path, and `agySandbox` to add `--sandbox` to the ACP server. The
Agent always sets `AGY_CLI_DISABLE_AUTO_UPDATE=1` so the backend cannot change
under a running session (ADR-0165).

A session chooses its backend when it is created; the choice is immutable. The
Agent validates `cwd` against `workspaceRoots` before calling `session/new`, and
Antigravity runs its own tools inside that process (ADR-0165). If `agy` is not
installed or not signed in, creation fails with a clear error instead of falling
back to Pi.

## Verification

Run the current checks before committing:

```sh
scripts/ensure-pi-bridge-assets.sh
go test ./...
pnpm --dir apps/pi-bridge test
pnpm --dir apps/web run build
pnpm --dir apps/agent/frontend run build
```
