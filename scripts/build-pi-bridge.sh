#!/usr/bin/env bash
set -euo pipefail

# Builds the Pi bridge (Node SDK sidecar). Requires Node >=22.19.
# Uses `npm ci --ignore-scripts` for reproducibility from the committed
# package-lock.json, then compiles TypeScript to dist/main.js.
#
# Production Pi enablement remains gated on bundling Node + the compiled
# bridge assets atomically in the installer/updater; this script only builds
# the bridge source locally for development and health validation.

ROOT_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRIDGE_DIR="$ROOT_DIR/apps/pi-bridge"

if [ ! -f "$BRIDGE_DIR/package-lock.json" ]; then
  echo "pi-bridge: package-lock.json missing; cannot build" >&2
  exit 1
fi

npm ci --prefix "$BRIDGE_DIR" --ignore-scripts
npm run build --prefix "$BRIDGE_DIR"

printf 'Built pi-bridge dist/main.js\n'
