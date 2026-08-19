#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRIDGE_DIR="$ROOT_DIR/apps/pi-bridge"
ASSET_DIR="$ROOT_DIR/apps/agent/internal/pibridgeembed/assets"

for file in dist/main.js package.json package-lock.json THIRD_PARTY_NOTICES.md; do
  if [ ! -f "$BRIDGE_DIR/$file" ]; then
    echo "pi-bridge asset missing: $BRIDGE_DIR/$file" >&2
    exit 1
  fi
  cp "$BRIDGE_DIR/$file" "$ASSET_DIR/$(basename "$file")"
done
