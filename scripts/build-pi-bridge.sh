#!/usr/bin/env bash
set -euo pipefail

# Builds the Pi bridge (Node SDK sidecar). Requires Node >=22.19.
# Uses `pnpm install --frozen-lockfile --ignore-scripts` for reproducibility
# from the committed pnpm-lock.yaml, then type-checks and bundles to dist/main.js.
#
# Production Pi enablement remains gated on bundling Node + the compiled
# bridge assets atomically in the installer/updater; this script only builds
# the bridge source locally for development and health validation.

ROOT_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRIDGE_DIR="$ROOT_DIR/apps/pi-bridge"

if [ ! -f "$BRIDGE_DIR/pnpm-lock.yaml" ]; then
  echo "pi-bridge: pnpm-lock.yaml missing; cannot build" >&2
  exit 1
fi

pnpm --dir "$BRIDGE_DIR" install --frozen-lockfile --ignore-scripts
pnpm --dir "$BRIDGE_DIR" run build

printf 'Built pi-bridge dist/main.js\n'
