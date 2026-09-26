#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

if ! command -v git >/dev/null 2>&1; then
    printf 'pi-bridge: git is required to fingerprint bridge sources\n' >&2
    exit 1
fi

sources=(
    "apps/pi-bridge/package.json"
    "apps/pi-bridge/pnpm-lock.yaml"
    "apps/pi-bridge/package-lock.json"
    "apps/pi-bridge/tsconfig.json"
    "apps/pi-bridge/THIRD_PARTY_NOTICES.md"
)
source_list="$(git -C "$ROOT_DIR" ls-files --cached --others --exclude-standard -- apps/pi-bridge/src | LC_ALL=C sort)"
if [ -z "$source_list" ]; then
    printf 'pi-bridge: no bridge source files found\n' >&2
    exit 1
fi
while IFS= read -r source; do
    sources+=("$source")
done <<< "$source_list"

for source in "${sources[@]}"; do
    if [ ! -f "$ROOT_DIR/$source" ]; then
        printf 'pi-bridge source missing: %s\n' "$ROOT_DIR/$source" >&2
        exit 1
    fi
done

for source in "${sources[@]}"; do
    printf '%s\0' "$source"
    git -C "$ROOT_DIR" hash-object -- "$source"
done | git -C "$ROOT_DIR" hash-object --stdin
