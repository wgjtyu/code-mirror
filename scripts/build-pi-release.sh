#!/usr/bin/env bash
# Build the Pi release payload for one target and immediately build the prod
# Wails Agent (with -tags prod) so it embeds that exact payload. The payload is
# prepared immediately before the Wails build for the SAME target, and never
# shared across targets (each target has its own asset filename).
#
# Usage: scripts/build-pi-release.sh <repo-root> <goos> <goarch>
#
# Env:
#   NODE_ARCHIVE   - optional local Node archive override (still checksum-verified)
#   NODE_CACHE     - Node download cache dir (default $REPO_ROOT/.cache/pi-node)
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

# 1) Prepare the embedded runtime archive for this exact target.
"$REPO_ROOT/scripts/prepare-pi-runtime.sh" "$REPO_ROOT" "$GOOS" "$GOARCH"

# 2) Build the Wails Agent with -tags prod so it embeds the freshly-prepared
# archive. Mirrors deploy/agent-release.yml flags/output naming.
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

printf 'Built prod Agent for %s with embedded bundle\n' "$TARGET"
