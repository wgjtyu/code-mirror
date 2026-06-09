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
