#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"
VERSION="${VERSION:-$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || printf dev)}"

mkdir -p "$OUT_DIR"

# Build the Pi bridge only when explicitly requested via BUILD_PI_BRIDGE=1,
# which delegates to build-pi-bridge.sh (fails clearly if prerequisites missing).
if [ "${BUILD_PI_BRIDGE:-0}" = "1" ]; then
  bash "$ROOT_DIR/scripts/build-pi-bridge.sh" "$ROOT_DIR"
fi

# When BUILD_PI_BUNDLE=1, prepare the embedded runtime archive for the current
# GOOS/GOARCH and build the Agent with -tags prod so it embeds that payload.
# Without it the build stays dev (no bundle embedded).
if [ "${BUILD_PI_BUNDLE:-0}" = "1" ]; then
  GOOS="${GOOS:-$(go env GOOS)}"
  GOARCH="${GOARCH:-$(go env GOARCH)}"
  bash "$ROOT_DIR/scripts/prepare-pi-runtime.sh" "$ROOT_DIR" "$GOOS" "$GOARCH"
  go build -tags prod \
    -ldflags "-s -w -X code-mirror/apps/agent/internal/agent.Version=$VERSION" \
    -o "$OUT_DIR/code-mirror-agent" \
    "$ROOT_DIR/apps/agent/cmd/agent"
  printf 'Built %s (prod, embedded bundle for %s/%s)\n' "$OUT_DIR/code-mirror-agent" "$GOOS" "$GOARCH"
  exit 0
fi

go build \
  -ldflags "-s -w -X code-mirror/apps/agent/internal/agent.Version=$VERSION" \
  -o "$OUT_DIR/code-mirror-agent" \
  "$ROOT_DIR/apps/agent/cmd/agent"

printf 'Built %s\n' "$OUT_DIR/code-mirror-agent"
