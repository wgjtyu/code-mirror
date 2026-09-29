#!/usr/bin/env bash
# Prune old Agent release artifacts from the Qiniu bucket.
#
# Retention is per platform: the newest full packages and the newest incremental
# patches are kept and everything older is deleted. `agent_version` and objects
# that do not match a known release name are never deleted. Run this only after
# the current release is uploaded and its remote manifest is verified, so a
# failed release cannot delete anything. See docs/ADR/0080.
#
# Usage:
#   scripts/prune-agent-releases.sh <bucket> <object-prefix> <keep-full> <keep-incremental>
#       [--protect-version <version>] [--dry-run]
set -euo pipefail

# Deterministic collation for sort, grep, and comm across controller platforms.
export LC_ALL=C

usage() {
    printf 'usage: %s <bucket> <object-prefix> <keep-full> <keep-incremental> [--protect-version <version>] [--dry-run]\n' "$0" >&2
    exit 2
}

fail() {
    printf 'ERROR: %s\n' "$1" >&2
    exit 1
}

if [ "$#" -lt 4 ]; then
    usage
fi

BUCKET="$1"
PREFIX="${2%/}"
KEEP_FULL="$3"
KEEP_INCREMENTAL="$4"
shift 4

PROTECT_VERSION=""
DRY_RUN=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --protect-version)
            [ "$#" -ge 2 ] || usage
            PROTECT_VERSION="$2"
            shift 2
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        *)
            usage
            ;;
    esac
done

[ -n "$BUCKET" ] || usage
[ -n "$PREFIX" ] || usage
# Keep counts must be positive integers: zero would delete the artifact the
# current `agent_version` still points at.
[[ "$KEEP_FULL" =~ ^[1-9][0-9]*$ ]] || fail "keep-full must be a positive integer: $KEEP_FULL"
[[ "$KEEP_INCREMENTAL" =~ ^[1-9][0-9]*$ ]] || fail "keep-incremental must be a positive integer: $KEEP_INCREMENTAL"
if [ -n "$PROTECT_VERSION" ]; then
    [[ "$PROTECT_VERSION" =~ ^[0-9]{8}_[0-9]{6}_[0-9a-f]+$ ]] || fail "protected version has an unexpected format: $PROTECT_VERSION"
fi

command -v qshell >/dev/null 2>&1 || fail "qshell is required"

WORK_DIR="$(mktemp -d)"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT HUP INT TERM

RAW_LIST="$WORK_DIR/listbucket.txt"
OBJECTS="$WORK_DIR/objects.txt"
FULL_INDEX="$WORK_DIR/full-index.txt"
INCREMENTAL_INDEX="$WORK_DIR/incremental-index.txt"
DELETE_NAMES="$WORK_DIR/delete-names.txt"
DELETE_KEYS="$WORK_DIR/delete-keys.txt"

FULL_RE='^code-mirror-agent_([a-z0-9]+)_([a-z0-9]+)_([0-9]{8}_[0-9]{6}_[0-9a-f]+)(\.exe)?$'
INCREMENTAL_RE='^code-mirror-agent_([a-z0-9]+)_([a-z0-9]+)_([0-9]{8}_[0-9]{6}_[0-9a-f]+)_to_([0-9]{8}_[0-9]{6}_[0-9a-f]+)_incremental$'

line_count() { awk 'END { print NR }' "$1"; }

# Keep the newest <keep> rows per platform. Rows are platform/version/key, and
# the fixed-width timestamp prefix makes a lexicographic version sort
# chronological.
select_stale_keys() {
    local index="$1" keep="$2"
    sort -t "$(printf '\t')" -k1,1 -k2,2r "$index" |
        awk -F'\t' -v keep="$keep" '
            $1 != platform { platform = $1; rank = 0 }
            { rank++; if (rank > keep) print $3 }
        '
}

# qshell listbucket prints rows of tab-separated fields, and possibly
# non-row chatter. Only rows carrying an in-prefix key are considered.
extract_names() {
    awk -F'\t' -v prefix="$PREFIX/" \
        'NF > 1 && index($1, prefix) == 1 { print substr($1, length(prefix) + 1) }' "$1"
}

printf 'listing qiniu://%s/%s/ ...\n' "$BUCKET" "$PREFIX"
qshell listbucket "$BUCKET" --prefix "$PREFIX/" >"$RAW_LIST" ||
    fail "qshell listbucket failed; refusing to prune anything"

extract_names "$RAW_LIST" >"$OBJECTS"

: >"$FULL_INDEX"
: >"$INCREMENTAL_INDEX"
METADATA_FOUND=0
UNMANAGED_COUNT=0

while IFS= read -r name; do
    [ -n "$name" ] || continue
    if [[ "$name" =~ $FULL_RE ]]; then
        printf '%s\t%s\t%s\n' "${BASH_REMATCH[1]}_${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "$name" >>"$FULL_INDEX"
    elif [[ "$name" =~ $INCREMENTAL_RE ]]; then
        printf '%s\t%s\t%s\n' "${BASH_REMATCH[1]}_${BASH_REMATCH[2]}" "${BASH_REMATCH[4]}" "$name" >>"$INCREMENTAL_INDEX"
    elif [ "$name" = "agent_version" ]; then
        METADATA_FOUND=1
    else
        printf 'unmanaged object (kept): %s/%s\n' "$PREFIX" "$name"
        UNMANAGED_COUNT=$((UNMANAGED_COUNT + 1))
    fi
done <"$OBJECTS"

# Fail closed: a missing manifest or an empty full-package set means the
# listing, the prefix, or the object naming is not what this release expects.
[ "$METADATA_FOUND" -eq 1 ] || fail "$PREFIX/agent_version is not in the listing; refusing to prune"
[ -s "$FULL_INDEX" ] || fail "no Agent full packages found under $PREFIX/; refusing to prune"
if [ -n "$PROTECT_VERSION" ] && ! awk -F'\t' -v version="$PROTECT_VERSION" '$2 == version { found = 1 } END { exit found ? 0 : 1 }' "$FULL_INDEX"; then
    fail "just-published release $PROTECT_VERSION is not in the listing; refusing to prune"
fi

select_stale_keys "$FULL_INDEX" "$KEEP_FULL" >"$WORK_DIR/stale-full.txt"
select_stale_keys "$INCREMENTAL_INDEX" "$KEEP_INCREMENTAL" >"$WORK_DIR/stale-incremental.txt"
sort -u "$WORK_DIR/stale-full.txt" "$WORK_DIR/stale-incremental.txt" >"$DELETE_NAMES"

# The just-published version is never deleted, even if a clock skew makes it
# rank outside the retention window. This covers the full package and the
# incremental patch the new manifest advertises.
if [ -n "$PROTECT_VERSION" ]; then
    grep -Ev "(_${PROTECT_VERSION}(\.exe)?|_to_${PROTECT_VERSION}_incremental)$" "$DELETE_NAMES" >"$DELETE_KEYS" || true
else
    cp "$DELETE_NAMES" "$DELETE_KEYS"
fi

FULL_TOTAL=$(line_count "$FULL_INDEX")
FULL_STALE=$(line_count "$WORK_DIR/stale-full.txt")
INCREMENTAL_TOTAL=$(line_count "$INCREMENTAL_INDEX")
INCREMENTAL_STALE=$(line_count "$WORK_DIR/stale-incremental.txt")
DELETE_COUNT=$(line_count "$DELETE_KEYS")

printf 'full packages: %s total, keeping newest %s per platform, deleting %s\n' \
    "$FULL_TOTAL" "$KEEP_FULL" "$FULL_STALE"
printf 'incremental patches: %s total, keeping newest %s per platform, deleting %s\n' \
    "$INCREMENTAL_TOTAL" "$KEEP_INCREMENTAL" "$INCREMENTAL_STALE"
printf 'metadata: agent_version (kept); unmanaged objects kept: %s\n' "$UNMANAGED_COUNT"

while IFS= read -r name; do
    [ -n "$name" ] || continue
    printf 'delete: %s/%s\n' "$PREFIX" "$name"
done <"$DELETE_KEYS"

if [ "$DRY_RUN" -eq 1 ]; then
    printf 'prune dry-run: would delete %s objects\n' "$DELETE_COUNT"
    exit 0
fi

if [ "$DELETE_COUNT" -gt 0 ]; then
    # batchdelete takes complete object keys, so re-attach the prefix.
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        printf '%s/%s\n' "$PREFIX" "$name"
    done <"$DELETE_KEYS" >"$WORK_DIR/batch-keys.txt"

    qshell batchdelete --force "$BUCKET" -i "$WORK_DIR/batch-keys.txt" ||
        fail "qshell batchdelete failed; old objects may remain"

    # Deletion failures can be partial, so prove the keys are gone before
    # reporting success.
    qshell listbucket "$BUCKET" --prefix "$PREFIX/" >"$WORK_DIR/verify.txt" ||
        fail "verification listing failed after deletion; retention state is unknown"
    extract_names "$WORK_DIR/verify.txt" | sort -u >"$WORK_DIR/verify-names.txt"

    if comm -12 <(sort -u "$DELETE_KEYS") "$WORK_DIR/verify-names.txt" | grep -q .; then
        fail "deleted objects are still listed"
    fi
    if [ -n "$PROTECT_VERSION" ] && ! grep -Eq "_${PROTECT_VERSION}(\.exe)?$" "$WORK_DIR/verify-names.txt"; then
        fail "protected release $PROTECT_VERSION is missing after pruning"
    fi
fi

printf 'prune deleted: %s objects\n' "$DELETE_COUNT"
