#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"
VERSION="${VERSION:-$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || printf dev)}"
BUILD_TIME="${BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
GOOS="${GOOS:-linux}"
GOARCH="${GOARCH:-amd64}"
CGO_ENABLED="${CGO_ENABLED:-0}"

mkdir -p "$OUT_DIR"

pnpm --dir "$ROOT_DIR/apps/web" install --frozen-lockfile
VITE_CODE_MIRROR_COMMIT="$VERSION" \
VITE_CODE_MIRROR_BUILD_TIME="$BUILD_TIME" \
  pnpm --dir "$ROOT_DIR/apps/web" run build

rm -rf "$ROOT_DIR/apps/cloud/internal/cloud/web/dist"
mkdir -p "$ROOT_DIR/apps/cloud/internal/cloud/web/dist"
cp -R "$ROOT_DIR/apps/web/dist/." "$ROOT_DIR/apps/cloud/internal/cloud/web/dist/"

GOOS="$GOOS" GOARCH="$GOARCH" CGO_ENABLED="$CGO_ENABLED" go build \
  -ldflags "-s -w -X code-mirror/apps/cloud/internal/cloud.Version=$VERSION -X code-mirror/apps/cloud/internal/cloud.BuildTime=$BUILD_TIME" \
  -o "$OUT_DIR/code-mirror-cloud" \
  "$ROOT_DIR/apps/cloud/cmd/cloud"

printf 'Built %s for %s/%s version=%s build_time=%s\n' "$OUT_DIR/code-mirror-cloud" "$GOOS" "$GOARCH" "$VERSION" "$BUILD_TIME"
