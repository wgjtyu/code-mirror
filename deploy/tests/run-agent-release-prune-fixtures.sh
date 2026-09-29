#!/bin/sh
# Fixtures for scripts/prune-agent-releases.sh. The qshell binary is replaced
# with a listing simulator so retention decisions are verified without bucket
# access.
set -eu

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
prune="$repo_root/scripts/prune-agent-releases.sh"
root=/tmp/code-mirror-agent-release-prune-fixture
ansible_root=/tmp/code-mirror-agent-release-prune-ansible-fixture

cleanup() {
    rm -rf "$root" "$ansible_root"
}

trap cleanup EXIT HUP INT TERM
cleanup
mkdir -p "$root/bin"

export PATH="$root/bin:$PATH"
cp "$repo_root/deploy/tests/agent-release-prune/fake-qshell" "$root/bin/qshell"
chmod +x "$root/bin/qshell"
chmod +x "$prune"

fail() {
    printf 'FAIL: %s\n' "$1" >&2
    exit 1
}

ansible-playbook -i 'localhost,' --syntax-check "$repo_root/deploy/agent-release.yml"

row() { # <object name>; listings carry full keys, including the prefix
    printf '%s\t1024\tetag\t17250000000000000\tapplication/octet-stream\t0\t\n' \
        "code-mirror-agent/$1" >>"$FAKE_QSH_LIST"
}

full() { # <platform> <version> [extension]
    row "code-mirror-agent_${1}_${2}${3:-}"
}

patch() { # <platform> <from-version> <to-version>
    row "code-mirror-agent_${1}_${2}_to_${3}_incremental"
}

new_listing() { # <name>
    FAKE_QSH_LIST="$root/$1.listing"
    FAKE_QSH_DELETED="$root/$1.deleted"
    export FAKE_QSH_LIST FAKE_QSH_DELETED
    : >"$FAKE_QSH_LIST"
    rm -f "$FAKE_QSH_DELETED"
}

# Four full packages per platform, twelve Darwin patches and three Windows
# patches, plus metadata and unmanaged objects that retention must not touch.
build_mixed_rows() {
    for version in 000001 000002 000003 000004; do
        full darwin_arm64 "20260101_${version}_aaaaaaa"
        full windows_amd64 "20260101_${version}_bbbbbbb" .exe
    done
    row agent_version
    row notes.txt
    row code-mirror-agent_darwin_arm64_manual-build
    index=1
    while [ "$index" -le 12 ]; do
        patch darwin_arm64 \
            "$(printf '20260101_%06d_aaaaaaa' "$index")" \
            "$(printf '20260101_%06d_aaaaaaa' "$((index + 1))")"
        index=$((index + 1))
    done
    index=1
    while [ "$index" -le 3 ]; do
        patch windows_amd64 \
            "$(printf '20260101_%06d_bbbbbbb' "$index")" \
            "$(printf '20260101_%06d_bbbbbbb' "$((index + 1))")"
        index=$((index + 1))
    done
}

build_mixed_listing() {
    new_listing mixed
    build_mixed_rows
}

run_prune() { # <log name> [args...]; leaves the exit code in prune_rc
    log="$1"
    shift
    prune_rc=0
    "$prune" "$@" >"$root/$log" 2>&1 || prune_rc=$?
}

expect_success() { # <log name> <description> [args...]
    log="$1"
    description="$2"
    shift 2
    run_prune "$log" "$@"
    [ "$prune_rc" -eq 0 ] || {
        cat "$root/$log" >&2
        fail "$description failed"
    }
}

expect_failure() { # <log name> <description> [args...]
    log="$1"
    description="$2"
    shift 2
    run_prune "$log" "$@"
    [ "$prune_rc" -ne 0 ] || fail "$description unexpectedly succeeded"
}

assert_deleted() { # <expected keys>
    if [ -e "$FAKE_QSH_DELETED" ]; then
        sort "$FAKE_QSH_DELETED" >"$root/actual.sorted"
    else
        : >"$root/actual.sorted"
    fi
    printf '%s\n' "$1" | sed '/^$/d' | sort >"$root/expected.sorted"
    diff -u "$root/expected.sorted" "$root/actual.sorted" ||
        fail "deleted object set differs from expectation"
}

assert_listing_has() { # <substring>
    grep -q -F "$1" "$FAKE_QSH_LIST" || fail "listing unexpectedly lost: $1"
}

assert_listing_missing() { # <substring>
    if grep -q -F "$1" "$FAKE_QSH_LIST"; then
        fail "listing unexpectedly kept: $1"
    fi
}

assert_listing_lacks_key() { # <object name>; exact object key match
    if awk -F'\t' -v key="code-mirror-agent/$1" '$1 == key { found = 1 } END { exit found ? 0 : 1 }' "$FAKE_QSH_LIST"; then
        fail "listing unexpectedly kept key: $1"
    fi
}

# --- retention keeps the newest two full builds and ten patches per platform
build_mixed_listing
expect_success mixed.log "mixed retention" \
    test-bucket code-mirror-agent 2 10 --protect-version 20260101_000004_aaaaaaa
grep -q '^prune deleted: 6 objects$' "$root/mixed.log" || {
    cat "$root/mixed.log" >&2
    fail "expected six deletions"
}
assert_deleted "$(cat <<'EOF'
code-mirror-agent/code-mirror-agent_darwin_arm64_20260101_000001_aaaaaaa
code-mirror-agent/code-mirror-agent_darwin_arm64_20260101_000002_aaaaaaa
code-mirror-agent/code-mirror-agent_windows_amd64_20260101_000001_bbbbbbb.exe
code-mirror-agent/code-mirror-agent_windows_amd64_20260101_000002_bbbbbbb.exe
code-mirror-agent/code-mirror-agent_darwin_arm64_20260101_000001_aaaaaaa_to_20260101_000002_aaaaaaa_incremental
code-mirror-agent/code-mirror-agent_darwin_arm64_20260101_000002_aaaaaaa_to_20260101_000003_aaaaaaa_incremental
EOF
)"
assert_listing_has 'code-mirror-agent_darwin_arm64_20260101_000003_aaaaaaa'
assert_listing_has 'code-mirror-agent_windows_amd64_20260101_000003_bbbbbbb.exe'
assert_listing_has 'code-mirror-agent_darwin_arm64_20260101_000011_aaaaaaa_to_20260101_000012_aaaaaaa_incremental'
assert_listing_has 'code-mirror-agent_windows_amd64_20260101_000001_bbbbbbb_to_20260101_000002_bbbbbbb_incremental'
assert_listing_has 'agent_version'
assert_listing_has 'notes.txt'
assert_listing_has 'code-mirror-agent_darwin_arm64_manual-build'

# --- the protected version survives even when it ranks outside the window
build_mixed_listing
expect_success protected.log "protected retention" \
    test-bucket code-mirror-agent 2 10 --protect-version 20260101_000001_aaaaaaa
grep -q '^prune deleted: 5 objects$' "$root/protected.log" || {
    cat "$root/protected.log" >&2
    fail "protected release was pruned"
}
assert_listing_has 'code-mirror-agent_darwin_arm64_20260101_000001_aaaaaaa'
assert_listing_missing 'code-mirror-agent_windows_amd64_20260101_000001_bbbbbbb.exe'

# --- dry-run reports but does not delete
build_mixed_listing
expect_success dry-run.log "dry-run retention" \
    test-bucket code-mirror-agent 2 10 --protect-version 20260101_000004_aaaaaaa --dry-run
grep -q '^prune dry-run: would delete 6 objects$' "$root/dry-run.log" || {
    cat "$root/dry-run.log" >&2
    fail "dry-run did not plan six deletions"
}
[ ! -e "$FAKE_QSH_DELETED" ] || fail "dry-run deleted objects"
assert_listing_has 'code-mirror-agent_darwin_arm64_20260101_000001_aaaaaaa'

# --- invalid keep counts are rejected before listing
new_listing invalid
expect_failure invalid.log "zero keep-full count" test-bucket code-mirror-agent 0 10
grep -q 'keep-full must be a positive integer' "$root/invalid.log" || {
    cat "$root/invalid.log" >&2
    fail "unexpected error for zero keep-full count"
}

# --- an empty listing aborts without deleting
new_listing empty
expect_failure empty.log "empty listing" test-bucket code-mirror-agent 2 10
grep -q 'agent_version is not in the listing' "$root/empty.log" || {
    cat "$root/empty.log" >&2
    fail "unexpected error for an empty listing"
}
[ ! -e "$FAKE_QSH_DELETED" ] || fail "empty listing deleted objects"

# --- a listing without agent_version aborts without deleting
new_listing no-metadata
full darwin_arm64 20260101_000001_aaaaaaa
expect_failure no-metadata.log "listing without agent_version" test-bucket code-mirror-agent 2 10
grep -q 'agent_version is not in the listing' "$root/no-metadata.log" || {
    cat "$root/no-metadata.log" >&2
    fail "unexpected error for missing metadata"
}
[ ! -e "$FAKE_QSH_DELETED" ] || fail "missing metadata deleted objects"

# --- an unlisted just-published version aborts without deleting
build_mixed_listing
expect_failure unlisted.log "missing protected version" \
    test-bucket code-mirror-agent 2 10 --protect-version 20260101_000099_ccccccc
grep -q 'just-published release 20260101_000099_ccccccc is not in the listing' "$root/unlisted.log" || {
    cat "$root/unlisted.log" >&2
    fail "unexpected error for a missing protected version"
}
[ ! -e "$FAKE_QSH_DELETED" ] || fail "missing protected version deleted objects"

# --- a failed listing aborts without deleting
build_mixed_listing
FAKE_QSH_LISTBUCKET_RC=1
export FAKE_QSH_LISTBUCKET_RC
expect_failure list-failure.log "failed listing" test-bucket code-mirror-agent 2 10
unset FAKE_QSH_LISTBUCKET_RC
grep -q 'listbucket failed' "$root/list-failure.log" || {
    cat "$root/list-failure.log" >&2
    fail "unexpected error for a failed listing"
}
[ ! -e "$FAKE_QSH_DELETED" ] || fail "failed listing deleted objects"

# --- a failed batchdelete fails the run
build_mixed_listing
FAKE_QSH_BATCHDELETE_RC=1
export FAKE_QSH_BATCHDELETE_RC
expect_failure delete-failure.log "failed batchdelete" test-bucket code-mirror-agent 2 10
unset FAKE_QSH_BATCHDELETE_RC
grep -q 'batchdelete failed' "$root/delete-failure.log" || {
    cat "$root/delete-failure.log" >&2
    fail "unexpected error for a failed batchdelete"
}

# --- leftovers after batchdelete fail post-delete verification
build_mixed_listing
FAKE_QSH_KEEP_DELETED=1
export FAKE_QSH_KEEP_DELETED
expect_failure leftover.log "leftover objects" test-bucket code-mirror-agent 2 10
unset FAKE_QSH_KEEP_DELETED
grep -q 'deleted objects are still listed' "$root/leftover.log" || {
    cat "$root/leftover.log" >&2
    fail "unexpected error for leftover objects"
}

# --- clock skew cannot prune the just-published release
new_listing skewed
for version in 000003 000004; do
    full darwin_arm64 "20260101_${version}_aaaaaaa"
done
full darwin_arm64 20990101_000001_fffffff
full darwin_arm64 20990101_000002_fffffff
full windows_amd64 20260101_000004_bbbbbbb .exe
full windows_amd64 20990101_000001_fffffff .exe
full windows_amd64 20990101_000002_fffffff .exe
row agent_version
index=1
while [ "$index" -le 11 ]; do
    patch darwin_arm64 20980101_000000_fffffff \
        "$(printf '20990101_%06d_fffffff' "$index")"
    index=$((index + 1))
done
patch darwin_arm64 20260101_000003_aaaaaaa 20260101_000004_aaaaaaa
expect_success skewed.log "clock-skewed retention" \
    test-bucket code-mirror-agent 2 10 --protect-version 20260101_000004_aaaaaaa
grep -q '^prune deleted: 3 objects$' "$root/skewed.log" || {
    cat "$root/skewed.log" >&2
    fail "expected three deletions under clock skew"
}
assert_listing_has 'code-mirror-agent_darwin_arm64_20260101_000004_aaaaaaa'
assert_listing_has 'code-mirror-agent_darwin_arm64_20260101_000003_aaaaaaa_to_20260101_000004_aaaaaaa_incremental'
assert_listing_lacks_key 'code-mirror-agent_darwin_arm64_20260101_000003_aaaaaaa'
assert_listing_missing 'code-mirror-agent_windows_amd64_20260101_000004_bbbbbbb.exe'
assert_listing_missing 'code-mirror-agent_darwin_arm64_20980101_000000_fffffff_to_20990101_000001_fffffff_incremental'

# --- the release playbook task wires the arguments and change reporting
rm -rf "$ansible_root"
mkdir -p "$ansible_root/bin"
cp "$repo_root/deploy/tests/agent-release-prune/fake-qshell" "$ansible_root/bin/qshell"
chmod +x "$ansible_root/bin/qshell"
FAKE_QSH_LIST="$ansible_root/listing.txt"
FAKE_QSH_DELETED="$ansible_root/deleted.txt"
export FAKE_QSH_LIST FAKE_QSH_DELETED
: >"$FAKE_QSH_LIST"
build_mixed_rows
cp "$FAKE_QSH_LIST" "$ansible_root/listing.reset.txt"

ansible-playbook -i 'localhost,' "$repo_root/deploy/tests/agent-release-prune-fixture.yml" \
    -e "fixture_root=$ansible_root"

printf 'agent release prune fixtures passed\n'
