#!/usr/bin/env bash
# Build, sign, notarize and package the macOS Agent as a DMG.
#
# This build is separate from the auto-update release pipeline. It produces a
# real .app bundle and leaves UpdateURL empty, because replacing the executable
# inside a signed bundle would invalidate the code signature.
#
# Usage:
#   scripts/build-agent-macos-app.sh [options]
#
# Options:
#   --arch universal|arm64|amd64   Target architecture (default: universal)
#   --version VERSION              Build version (default: YYYYMMDD_HHMMSS_<git>)
#   --sign IDENTITY                Code signing identity
#   --notary-profile PROFILE       notarytool Keychain profile
#   --notary-key FILE              App Store Connect API private key (.p8)
#   --notary-key-id ID             App Store Connect API Key ID
#   --notary-issuer UUID           App Store Connect API Issuer ID
#   --out-dir DIR                  Output directory (default: dist)
#   --help                         Show this help
#
# Environment variables with the same names are also accepted.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Code Mirror Agent"
APP_DIR="$ROOT_DIR/apps/agent"
APP_PATH="$APP_DIR/build/bin/$APP_NAME.app"
ENTITLEMENTS="$APP_DIR/build/darwin/entitlements.plist"
DMG_README="$APP_DIR/build/darwin/dmg/README.txt"

ARCH="${ARCH:-universal}"
VERSION="${VERSION:-$(date +%Y%m%d_%H%M%S)_$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || printf dev)}"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"
MACOS_MIN="${MACOS_MIN:-13.0}"
UPDATE_URL="${UPDATE_URL:-}"
SIGN_IDENTITY="${SIGN_IDENTITY:-}"
NOTARY_PROFILE="${NOTARY_PROFILE:-}"
NOTARY_KEY="${NOTARY_KEY:-}"
NOTARY_KEY_ID="${NOTARY_KEY_ID:-}"
NOTARY_ISSUER="${NOTARY_ISSUER:-}"

usage() {
    sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --arch)
            ARCH="${2:-}"
            shift 2
            ;;
        --arch=*)
            ARCH="${1#*=}"
            shift
            ;;
        --version)
            VERSION="${2:-}"
            shift 2
            ;;
        --version=*)
            VERSION="${1#*=}"
            shift
            ;;
        --sign)
            SIGN_IDENTITY="${2:-}"
            shift 2
            ;;
        --sign=*)
            SIGN_IDENTITY="${1#*=}"
            shift
            ;;
        --notary-profile)
            NOTARY_PROFILE="${2:-}"
            shift 2
            ;;
        --notary-profile=*)
            NOTARY_PROFILE="${1#*=}"
            shift
            ;;
        --notary-key)
            NOTARY_KEY="${2:-}"
            shift 2
            ;;
        --notary-key=*)
            NOTARY_KEY="${1#*=}"
            shift
            ;;
        --notary-key-id)
            NOTARY_KEY_ID="${2:-}"
            shift 2
            ;;
        --notary-key-id=*)
            NOTARY_KEY_ID="${1#*=}"
            shift
            ;;
        --notary-issuer)
            NOTARY_ISSUER="${2:-}"
            shift 2
            ;;
        --notary-issuer=*)
            NOTARY_ISSUER="${1#*=}"
            shift
            ;;
        --out-dir)
            OUT_DIR="${2:-}"
            shift 2
            ;;
        --out-dir=*)
            OUT_DIR="${1#*=}"
            shift
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            printf 'unknown argument: %s\n' "$1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

case "$ARCH" in
    universal|arm64|amd64) ;;
    *)
        printf 'unsupported architecture: %s (use universal, arm64 or amd64)\n' "$ARCH" >&2
        exit 2
        ;;
esac

if [ -z "$VERSION" ]; then
    printf 'version must not be empty\n' >&2
    exit 2
fi

# Cloud validates this header and rejects unknown shapes. Keep the default
# compatible with apps/cloud/internal/cloud/agent_diagnostics.go.
if ! printf '%s' "$VERSION" | grep -Eq '^(dev|v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?|[0-9a-f]{7,40}|[0-9]{8}_[0-9]{6}_[0-9a-f]{7,40})$'; then
    printf 'error: version %s is not accepted by Cloud; use a semver, a git hash, or YYYYMMDD_HHMMSS_<hash>\n' "$VERSION" >&2
    exit 2
fi

# 默认使用本机第一张 Developer ID Application 证书；没有证书时退回 ad-hoc。
if [ -z "$SIGN_IDENTITY" ]; then
    SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null \
        | sed -n 's/.*"\(Developer ID Application: .*\)"/\1/p' \
        | head -n 1)"
fi

if [ -z "$SIGN_IDENTITY" ]; then
    printf 'warning: no Developer ID Application identity found; using ad-hoc signing\n' >&2
fi
if [ -n "$UPDATE_URL" ]; then
    printf 'warning: UPDATE_URL is set; self-update replaces the signed executable and invalidates the app signature\n' >&2
fi

# Keychain profiles can trigger a Keychain prompt in some shells. Accept direct
# API key arguments too, so unattended builds can avoid the Keychain entirely.
NOTARY_ARGS=()
NOTARY_ENABLED=false
if [ -n "$NOTARY_PROFILE" ]; then
    NOTARY_ENABLED=true
    NOTARY_ARGS=(--keychain-profile "$NOTARY_PROFILE")
elif [ -n "$NOTARY_KEY" ]; then
    if [ -z "$NOTARY_KEY_ID" ] || [ -z "$NOTARY_ISSUER" ]; then
        printf 'error: --notary-key requires --notary-key-id and --notary-issuer\n' >&2
        exit 2
    fi
    NOTARY_ENABLED=true
    NOTARY_ARGS=(--key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER")
fi

for tool in pnpm wails; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        printf 'error: %s is required\n' "$tool" >&2
        exit 1
    fi
done

if [ ! -f "$ENTITLEMENTS" ]; then
    printf 'error: missing entitlements file: %s\n' "$ENTITLEMENTS" >&2
    exit 1
fi
if [ ! -f "$DMG_README" ]; then
    printf 'error: missing DMG README: %s\n' "$DMG_README" >&2
    exit 1
fi

mkdir -p "$OUT_DIR"

printf '==> Preparing embedded Pi bridge assets\n'
bash "$ROOT_DIR/scripts/ensure-pi-bridge-assets.sh" "$ROOT_DIR" --rebuild

printf '==> Building Agent frontend\n'
pnpm --dir "$APP_DIR/frontend" install --frozen-lockfile
pnpm --dir "$APP_DIR/frontend" run build

printf '==> Building %s app bundle\n' "$ARCH"
# 使用与 Go 运行时一致的最低 macOS 版本，避免 Wails 默认的 10.13 与 SDK 不一致。
export CGO_CFLAGS="-mmacosx-version-min=$MACOS_MIN${CGO_CFLAGS:+ $CGO_CFLAGS}"
export CGO_CXXFLAGS="-mmacosx-version-min=$MACOS_MIN${CGO_CXXFLAGS:+ $CGO_CXXFLAGS}"
export CGO_LDFLAGS="-mmacosx-version-min=$MACOS_MIN${CGO_LDFLAGS:+ $CGO_LDFLAGS}"

# 删除旧 bundle，避免 Wails 覆盖打包时残留过期资源。
rm -rf "$APP_PATH"

(
    cd "$APP_DIR"
    wails build -nocolour -tags prod -skipbindings -s -m -nosyncgomod \
        -platform="darwin/$ARCH" \
        -ldflags "-s -w -X main.BuildTime=$VERSION -X main.GitTag=$VERSION -X main.Environment=production -X main.UpdateURL=$UPDATE_URL -X code-mirror/apps/agent/internal/agent.Version=$VERSION"
)

if [ ! -d "$APP_PATH" ]; then
    printf 'error: expected app bundle was not created: %s\n' "$APP_PATH" >&2
    exit 1
fi

printf '==> Signing app\n'
if [ -n "$SIGN_IDENTITY" ]; then
    codesign --force --options runtime --timestamp \
        --entitlements "$ENTITLEMENTS" \
        --sign "$SIGN_IDENTITY" "$APP_PATH"
else
    codesign --force --deep --sign - "$APP_PATH"
fi
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

if [ "$NOTARY_ENABLED" = true ]; then
    if [ -z "$SIGN_IDENTITY" ]; then
        printf 'error: notarization requires a Developer ID Application identity\n' >&2
        exit 1
    fi
    printf '==> Notarizing app\n'
    NOTARY_ZIP="$(mktemp "${TMPDIR:-/tmp}/code-mirror-notarize.XXXXXX")"
    NOTARY_ZIP="$NOTARY_ZIP.zip"
    trap 'rm -f "$NOTARY_ZIP"' EXIT
    ditto -c -k --keepParent "$APP_PATH" "$NOTARY_ZIP"
    xcrun notarytool submit "$NOTARY_ZIP" "${NOTARY_ARGS[@]}" --wait
    rm -f "$NOTARY_ZIP"
    trap - EXIT
    xcrun stapler staple "$APP_PATH"
    xcrun stapler validate "$APP_PATH"
fi

printf '==> Building DMG\n'
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/code-mirror-dmg.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT
ditto "$APP_PATH" "$STAGE_DIR/$APP_NAME.app"
ln -s /Applications "$STAGE_DIR/Applications"
cp "$DMG_README" "$STAGE_DIR/README.txt"

DMG="$OUT_DIR/Code-Mirror-Agent_${VERSION}_macOS_${ARCH}.dmg"
rm -f "$DMG"
hdiutil create -volname "$APP_NAME" -srcfolder "$STAGE_DIR" -ov -format UDZO "$DMG"

if [ -n "$SIGN_IDENTITY" ]; then
    codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG"
fi

if [ "$NOTARY_ENABLED" = true ]; then
    printf '==> Notarizing DMG\n'
    xcrun notarytool submit "$DMG" "${NOTARY_ARGS[@]}" --wait
    xcrun stapler staple "$DMG"
    xcrun stapler validate "$DMG"
fi

shasum -a 256 "$DMG" > "$DMG.sha256"

printf '==> Verifying\n'
codesign -dv --verbose=4 "$APP_PATH" 2>&1 | sed -n '1,20p'
if [ "$NOTARY_ENABLED" = true ]; then
    xcrun stapler validate "$APP_PATH"
    xcrun stapler validate "$DMG"
    spctl -a -vvv -t exec "$APP_PATH"
    spctl -a -t open --context context:primary-signature -v "$DMG" || true
fi

printf '\nApp:    %s\n' "$APP_PATH"
printf 'DMG:    %s\n' "$DMG"
printf 'SHA256: %s\n' "$(cut -d ' ' -f 1 "$DMG.sha256")"
if [ "$NOTARY_ENABLED" = false ]; then
    printf '\nNotarization skipped. Set --notary-profile or --notary-key to produce a Gatekeeper-approved DMG.\n'
fi
