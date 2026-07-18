#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"
VERSION="${VERSION:-$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || printf dev)}"

mkdir -p "$OUT_DIR"

go build \
  -ldflags "-s -w -X code-mirror/apps/agent/internal/agent.Version=$VERSION" \
  -o "$OUT_DIR/code-mirror-agent" \
  "$ROOT_DIR/apps/agent/cmd/agent"

go build \
  -ldflags "-s -w" \
  -o "$OUT_DIR/code-mirror-mcp" \
  "$ROOT_DIR/apps/agent/cmd/code-mirror-mcp"

printf 'Built %s\n' "$OUT_DIR/code-mirror-agent"
printf 'Built %s\n' "$OUT_DIR/code-mirror-mcp"
