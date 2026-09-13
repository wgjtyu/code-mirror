#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"
VERSION="${VERSION:-$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || printf dev)}"

mkdir -p "$OUT_DIR"

# Every Agent binary must embed the bridge built from the current source tree.
bash "$ROOT_DIR/scripts/ensure-pi-bridge-assets.sh" "$ROOT_DIR"

go build \
	-tags prod \
	-ldflags "-s -w -X code-mirror/apps/agent/internal/agent.Version=$VERSION" \
  -o "$OUT_DIR/code-mirror-agent" \
  "$ROOT_DIR/apps/agent/cmd/agent"

printf 'Built %s\n' "$OUT_DIR/code-mirror-agent"
