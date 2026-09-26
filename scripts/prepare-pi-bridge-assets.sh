#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRIDGE_DIR="$ROOT_DIR/apps/pi-bridge"
ASSET_DIR="$ROOT_DIR/apps/agent/internal/pibridgeembed/assets"
SOURCE_HASH="${2:-}"

if [[ ! "$SOURCE_HASH" =~ ^[0-9a-f]{40,64}$ ]]; then
  printf 'usage: %s <repo-root> <source-hash>\n' "$0" >&2
  exit 2
fi

STAGE_DIR="$(mktemp -d "$ASSET_DIR/.prepare.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

for file in dist/main.js package.json package-lock.json THIRD_PARTY_NOTICES.md; do
  if [ ! -f "$BRIDGE_DIR/$file" ]; then
    echo "pi-bridge asset missing: $BRIDGE_DIR/$file" >&2
    exit 1
  fi
  cp "$BRIDGE_DIR/$file" "$STAGE_DIR/$(basename "$file")"
done

printf '%s\n' "$SOURCE_HASH" > "$STAGE_DIR/.source-hash"
for file in main.js package.json package-lock.json THIRD_PARTY_NOTICES.md; do
  mv "$STAGE_DIR/$file" "$ASSET_DIR/$file"
done
mv "$STAGE_DIR/.source-hash" "$ASSET_DIR/.source-hash"
