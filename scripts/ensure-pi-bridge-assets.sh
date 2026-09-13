#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRIDGE_DIR="$ROOT_DIR/apps/pi-bridge"
ASSET_DIR="$ROOT_DIR/apps/agent/internal/pibridgeembed/assets"
SOURCE_HASH_FILE="$ASSET_DIR/.source-hash"
LOCK_DIR="$ASSET_DIR/.prepare-lock"
force=false
if [ "${2:-}" = "--rebuild" ]; then
    force=true
elif [ -n "${2:-}" ]; then
    printf 'usage: %s [repo-root] [--rebuild]\n' "$0" >&2
    exit 2
fi

lock_acquired=false
for _ in {1..300}; do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
        lock_acquired=true
        break
    fi
    sleep 0.1
done
if [ "$lock_acquired" != true ]; then
    printf 'pi-bridge: timed out waiting for embedded asset preparation lock\n' >&2
    exit 1
fi
trap 'rmdir "$LOCK_DIR"' EXIT

expected_hash="$(bash "$ROOT_DIR/scripts/pi-bridge-source-hash.sh" "$ROOT_DIR")"
actual_hash=""
if [ -f "$SOURCE_HASH_FILE" ]; then
    IFS= read -r actual_hash < "$SOURCE_HASH_FILE" || true
fi

fresh=true
if [ "$force" = true ]; then
    fresh=false
fi
if [ "$actual_hash" != "$expected_hash" ] || [ ! -f "$BRIDGE_DIR/dist/main.js" ] || [ ! -f "$ASSET_DIR/main.js" ]; then
    fresh=false
fi
for file in package.json package-lock.json THIRD_PARTY_NOTICES.md; do
    if [ ! -f "$ASSET_DIR/$file" ] || ! cmp -s "$BRIDGE_DIR/$file" "$ASSET_DIR/$file"; then
        fresh=false
    fi
done
if [ "$fresh" = true ] && ! cmp -s "$BRIDGE_DIR/dist/main.js" "$ASSET_DIR/main.js"; then
    fresh=false
fi

if [ "$fresh" = true ]; then
    printf 'Pi bridge embedded assets are current\n'
    exit 0
fi

bash "$ROOT_DIR/scripts/build-pi-bridge.sh" "$ROOT_DIR"
if [ "$expected_hash" != "$(bash "$ROOT_DIR/scripts/pi-bridge-source-hash.sh" "$ROOT_DIR")" ]; then
    printf 'pi-bridge sources changed during the bridge build; retry the build\n' >&2
    exit 1
fi
bash "$ROOT_DIR/scripts/prepare-pi-bridge-assets.sh" "$ROOT_DIR" "$expected_hash"

post_build_hash=""
IFS= read -r post_build_hash < "$SOURCE_HASH_FILE" || true
if [ "$post_build_hash" != "$expected_hash" ] || [ "$expected_hash" != "$(bash "$ROOT_DIR/scripts/pi-bridge-source-hash.sh" "$ROOT_DIR")" ]; then
    printf 'pi-bridge sources changed while preparing embedded assets; retry the build\n' >&2
    exit 1
fi
