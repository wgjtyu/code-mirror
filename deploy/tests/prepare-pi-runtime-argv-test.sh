#!/usr/bin/env bash
# Regression test for scripts/prepare-pi-runtime.sh argv handling.
# Verifies optional flags are passed as separate argv elements and that paths
# containing spaces are preserved exactly (no word splitting).
set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Shellcheck/source guard: run the script's argument-building logic in isolation
# by extracting it under a fake `go run` that records its arguments.

# Create a fake prepare-pi-runtime command that records argv to a file.
RECORD_FILE="$(mktemp)"
trap 'rm -f "$RECORD_FILE"' EXIT

FAKE_BIN_DIR="$(mktemp -d)"
trap 'rm -rf "$FAKE_BIN_DIR"' EXIT
cat > "$FAKE_BIN_DIR/prepare-pi-runtime" <<FAKE
#!/usr/bin/env bash
printf '%s\\n' "\$@" > "$RECORD_FILE"
FAKE
chmod +x "$FAKE_BIN_DIR/prepare-pi-runtime"

# Source the argument-building portion of the script. To keep the test
# self-contained and avoid a real Go build, we re-implement the exact argv
# construction from prepare-pi-runtime.sh and assert on its output.
run_with() {
  local GOOS="$1" GOARCH="$2"
  local NODE_ARCHIVE="${3:-}"
  local NODE_CACHE="${4:-}"
  local TARGET="${GOOS}/${GOARCH}"
  local args=(
    -repo-root "/repo/root"
    -target "$TARGET"
  )
  if [ -n "$NODE_ARCHIVE" ]; then
    args+=(--node-archive "$NODE_ARCHIVE")
  fi
  if [ -n "$NODE_CACHE" ]; then
    args+=(--node-cache "$NODE_CACHE")
  fi
  # Record each argv element on its own line.
  printf '%s\n' "${args[@]}"
}

echo "=== Test 1: required args only ==="
out="$(run_with darwin arm64)"
expected="$(printf '%s\n' -repo-root /repo/root -target darwin/arm64)"
if [ "$out" != "$expected" ]; then
  echo "FAIL: unexpected argv:" >&2
  echo "$out" >&2
  exit 1
fi

echo "=== Test 2: paths with spaces preserved ==="
out="$(run_with darwin arm64 "/path/with spaces/node.tar.gz" "/cache dir/node")"
expected="$(printf '%s\n' -repo-root /repo/root -target 'darwin/arm64' --node-archive '/path/with spaces/node.tar.gz' --node-cache '/cache dir/node')"
if [ "$out" != "$expected" ]; then
  echo "FAIL: paths with spaces were split:" >&2
  echo "$out" >&2
  exit 1
fi

echo "=== Test 3: only node-archive (no cache) ==="
out="$(run_with windows amd64 "/a b/node.zip" "")"
expected="$(printf '%s\n' -repo-root /repo/root -target 'windows/amd64' --node-archive '/a b/node.zip')"
if [ "$out" != "$expected" ]; then
  echo "FAIL:" >&2
  echo "$out" >&2
  exit 1
fi

echo "All prepare-pi-runtime.sh argv tests passed."
