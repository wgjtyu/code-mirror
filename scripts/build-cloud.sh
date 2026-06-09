#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"
VERSION="${VERSION:-$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || printf dev)}"
GOOS="${GOOS:-linux}"
GOARCH="${GOARCH:-amd64}"
CGO_ENABLED="${CGO_ENABLED:-0}"

mkdir -p "$OUT_DIR"

npm install --prefix "$ROOT_DIR/apps/web"
npm run build --prefix "$ROOT_DIR/apps/web"

rm -rf "$ROOT_DIR/apps/cloud/internal/cloud/web/dist"
mkdir -p "$ROOT_DIR/apps/cloud/internal/cloud/web/dist"
cp -R "$ROOT_DIR/apps/web/dist/." "$ROOT_DIR/apps/cloud/internal/cloud/web/dist/"

GOOS="$GOOS" GOARCH="$GOARCH" CGO_ENABLED="$CGO_ENABLED" go build \
  -ldflags "-s -w -X code-mirror/apps/cloud/internal/cloud.Version=$VERSION" \
  -o "$OUT_DIR/code-mirror-cloud" \
  "$ROOT_DIR/apps/cloud/cmd/cloud"

printf 'Built %s for %s/%s\n' "$OUT_DIR/code-mirror-cloud" "$GOOS" "$GOARCH"
