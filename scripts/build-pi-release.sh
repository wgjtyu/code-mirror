#!/usr/bin/env bash
# Build the Agent release for one target. Pi is external to the Agent release:
# users provide Node.js, the Pi SDK dependencies, and the Code Mirror bridge.
#
# Usage: scripts/build-pi-release.sh <repo-root> <goos> <goarch>
#
# Env:
#   VERSION        - release version string (ldflags)
#   UPDATE_URL     - release metadata URL embedded in the Agent
set -euo pipefail

REPO_ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
GOOS="${2:-}"
GOARCH="${3:-}"
VERSION="${VERSION:-$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || printf dev)}"
UPDATE_URL="${UPDATE_URL:-}"

if [ -z "$GOOS" ] || [ -z "$GOARCH" ]; then
  echo "usage: $0 <repo-root> <goos> <goarch>" >&2
  exit 2
fi

TARGET="${GOOS}/${GOARCH}"

# Build the Wails Agent without the prod Pi bundle tag.
cd "$REPO_ROOT/apps/agent"
EXTRA_FLAGS=()
if [ "$GOOS" = "windows" ]; then
  EXTRA_FLAGS+=("-webview2=embed")
fi
if [ "$GOOS" = "darwin" ]; then
  EXTRA_FLAGS+=("-nopackage")
fi
wails build -nocolour -tags prod \
  "${EXTRA_FLAGS[@]}" \
  -platform="${GOOS}/${GOARCH}" \
  -o="code-mirror-agent_${GOOS}_${GOARCH}_${VERSION}" \
  -ldflags "-s -w -X main.BuildTime=${VERSION} -X main.GitTag=${VERSION} -X main.Environment=production -X main.UpdateURL=${UPDATE_URL} -X code-mirror/apps/agent/internal/agent.Version=${VERSION}"

printf 'Built Agent for %s; Pi runtime is external\n' "$TARGET"
