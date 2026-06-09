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

Health endpoints:

```sh
curl http://localhost:8080/healthz
curl http://localhost:8080/api/health
```

## Agent

Run the Agent placeholder locally:

```sh
CODE_MIRROR_CLOUD_URL=https://example.com CODE_MIRROR_DEVICE_TOKEN=dev go run ./apps/agent/cmd/agent
```

The Wails desktop Agent also supports automatic update checks:

```sh
CODE_MIRROR_AGENT_AUTO_UPDATE=true
CODE_MIRROR_AGENT_UPDATE_URL=https://file.example.com/code-mirror-agent/agent_version
```

Set `CODE_MIRROR_WORKSPACE_ROOTS` to the local project roots the Agent may access. Use the OS path-list separator (`:` on macOS/Linux, `;` on Windows):

```sh
CODE_MIRROR_WORKSPACE_ROOTS="$HOME/work:$HOME/src"
```

If unset, the Agent only allows the directory it was started from.

The Agent is designed to start per-project opencode instances with:

```sh
opencode serve --hostname 127.0.0.1 --port <allocated-port>
```

The localhost bind is mandatory. Do not expose raw `opencode serve` to the internet.

## Web

Install dependencies and build the Web UI:

```sh
npm install --prefix apps/web
npm run build --prefix apps/web
```

## Verification

Run the current checks before committing:

```sh
go test ./...
npm run build --prefix apps/web
npm run build --prefix apps/agent/frontend
```
