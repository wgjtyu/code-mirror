#!/usr/bin/env bash
# Prepare the deterministic embedded Pi runtime archive for one target.
#
# Downloads (or uses a local override of) the pinned Node 22.23.1 distribution,
# extracts the runtime essentials, builds the pi-bridge in an isolated temp copy,
# and writes a deterministic, content-addressed ZIP that the prod Agent embeds.
#
# Each target has its own asset filename (pi-runtime-<target>.zip), so
# concurrent cross-target builds never overwrite one another.
#
# Usage: scripts/prepare-pi-runtime.sh <repo-root> <goos> <goarch>
#
# Env:
#   NODE_ARCHIVE   - optional local Node archive override (still checksum-verified)
#   NODE_CACHE     - Node download cache dir (default $REPO_ROOT/.cache/pi-node)
set -euo pipefail

REPO_ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
GOOS="${2:-}"
GOARCH="${3:-}"

if [ -z "$GOOS" ] || [ -z "$GOARCH" ]; then
  echo "usage: $0 <repo-root> <goos> <goarch>" >&2
  exit 2
fi

TARGET="${GOOS}/${GOARCH}"
PI_BUNDLE_DIR="$REPO_ROOT/apps/agent/internal/pibundle"

mkdir -p "$PI_BUNDLE_DIR/assets"

# Build the argv array explicitly so each optional flag/value pair is a separate
# element and paths with spaces are preserved exactly (no word splitting or
# globbing). The command derives the target-specific asset filename itself, so
# concurrent cross-target builds never overwrite one another.
args=(
  -repo-root "$REPO_ROOT"
  -target "$TARGET"
)
if [ -n "${NODE_ARCHIVE:-}" ]; then
  args+=(--node-archive "$NODE_ARCHIVE")
fi
if [ -n "${NODE_CACHE:-}" ]; then
  args+=(--node-cache "$NODE_CACHE")
fi

# Run the builder via `go run` so the command always reflects the current source
# and pins; a stale, ignored binary cannot survive source/pin changes.
# Rebuilds are cheap for a one-shot release step and avoid a persistent binary.
cd "$REPO_ROOT"
go run ./apps/agent/cmd/prepare-pi-runtime "${args[@]}"

OUTPUT="$PI_BUNDLE_DIR/assets/pi-runtime-${GOOS}-${GOARCH}.zip"
printf 'Prepared %s for %s\n' "$OUTPUT" "$TARGET"
