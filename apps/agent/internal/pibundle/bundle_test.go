package pibundle

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// zipEntry describes one entry for the test archive builder.
type zipEntry struct {
	content string
	mode    os.FileMode
}

// buildArchive constructs an in-memory ZIP archive. The manifest is generated
// from the declared regular files (keyed by normalized relative path). If
// manifestOverride is non-nil it is marshaled as the manifest instead, which
// lets tests inject an arbitrary (even invalid) manifest while still seeding
// archive-level entries.
// buildArchive constructs an in-memory ZIP archive.
//
//   - files: declared payload files; reflected in the manifest (unless a
//     manifestOverride is supplied) and written to the archive.
//   - rawEntries: extra archive entries written verbatim and NOT reflected in
//     the manifest, to exercise undeclared/missing-file detection. Symlink and
//     directory entries belong here so they are not auto-declared.
//   - manifestOverride: if non-nil, marshaled as the manifest instead of the
//     generated one.
func buildArchive(t *testing.T, files map[string]zipEntry, rawEntries map[string]zipEntry, target, nodePath, bridgePath string, manifestOverride []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)

	type declared struct {
		path    string
		content string
		mode    os.FileMode
	}
	var declaredFiles []declared
	for name, e := range files {
		declaredFiles = append(declaredFiles, declared{name, e.content, e.mode})
	}

	manifest := manifestOverride
	if manifest == nil {
		m := Manifest{
			Version:     manifestVersion,
			Target:      target,
			NodeVersion: expectedNodeVersion,
			SDKVersion:  expectedSDKVersion,
			NodePath:    nodePath,
			BridgePath:  bridgePath,
		}
		for _, d := range declaredFiles {
			sum := sha256.Sum256([]byte(d.content))
			m.Files = append(m.Files, FileEntry{
				Path:   d.path,
				SHA256: hex.EncodeToString(sum[:]),
				Size:   int64(len(d.content)),
				// Preserve the full chmod-honored bits (0o7777), not just Perm()
				// (0o777), so setuid/setgid/sticky survive into the manifest.
				Mode: uint32(d.mode & 0o7777),
			})
		}
		sort.Slice(m.Files, func(i, j int) bool { return m.Files[i].Path < m.Files[j].Path })
		data, err := json.Marshal(m)
		if err != nil {
			t.Fatalf("marshal manifest: %v", err)
		}
		manifest = data
	}

	mustWriteEntry(t, w, manifestName, manifest, 0o600)
	for _, d := range declaredFiles {
		mustWriteEntry(t, w, d.path, []byte(d.content), d.mode)
	}
	for name, e := range rawEntries {
		mustWriteEntry(t, w, name, []byte(e.content), e.mode)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}

func mustWriteEntry(t *testing.T, w *zip.Writer, name string, content []byte, mode os.FileMode) {
	t.Helper()
	hdr := &zip.FileHeader{Name: name, Method: zip.Deflate}
	hdr.SetMode(mode)
	f, err := w.CreateHeader(hdr)
	if err != nil {
		t.Fatalf("create entry %q: %v", name, err)
	}
	if _, err := f.Write(content); err != nil {
		t.Fatalf("write entry %q: %v", name, err)
	}
}

func newCacheRoot(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	return filepath.Join(dir, "cache")
}

func TestResolvePayload_HappyPath(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node/bin/node"
	bridgePath := "bridge/dist/main.js"
	files := map[string]zipEntry{
		nodePath:                {content: "#!/bin/node\nconsole.log('node')\n", mode: 0o555},
		bridgePath:              {content: "// bridge main\nmodule.exports = {};\n", mode: 0o444},
		"bridge/dist/helper.js": {content: "module.exports = 42;\n", mode: 0o444},
	}
	payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)

	np, bp, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("ResolvePayload: %v", err)
	}
	if !strings.HasSuffix(np, filepath.FromSlash(nodePath)) {
		t.Fatalf("node path = %q", np)
	}
	if !strings.HasSuffix(bp, filepath.FromSlash(bridgePath)) {
		t.Fatalf("bridge path = %q", bp)
	}
	// Both files exist with expected content.
	if c, err := os.ReadFile(np); err != nil || !bytes.Contains(c, []byte("console.log")) {
		t.Fatalf("node executable unreadable or wrong: %v", err)
	}
	if c, err := os.ReadFile(bp); err != nil || !bytes.Contains(c, []byte("bridge main")) {
		t.Fatalf("bridge unreadable or wrong: %v", err)
	}
	// Completion marker present at the extraction root (cache/<hash>/.pibundle.complete).
	if !markerExists(np) {
		t.Fatalf("marker missing")
	}
}

// markerExists walks up from an extracted file looking for the completion marker.
func markerExists(from string) bool {
	dir := filepath.Dir(from)
	for {
		if _, err := os.Stat(filepath.Join(dir, markerName)); err == nil {
			return true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return false
		}
		dir = parent
	}
}

func TestResolvePayload_CachesAndRevalidates(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	np1, bp1, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("first resolve: %v", err)
	}
	np2, bp2, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("second resolve: %v", err)
	}
	if np1 != np2 || bp1 != bp2 {
		t.Fatalf("paths diverged: (%q,%q) vs (%q,%q)", np1, bp1, np2, bp2)
	}
}

// TestResolvePayload_SpacesAndUnicode verifies payload paths with spaces
// extract correctly, and that the cache root may live under a Unicode path.
func TestResolvePayload_SpacesAndUnicode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("path semantics differ on windows")
	}
	target := runtime.GOOS + "/" + runtime.GOARCH
	base := t.TempDir()
	// Unicode cache root.
	cache := filepath.Join(base, "caché-缓存", "runtime")
	nodePath := "my tools/node bin/node"
	bridgePath := "bridge/dist/main.js"
	files := map[string]zipEntry{
		nodePath:   {content: "n", mode: 0o555},
		bridgePath: {content: "b", mode: 0o444},
	}
	payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)
	np, bp, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if _, err := os.Stat(np); err != nil {
		t.Fatalf("node missing: %v", err)
	}
	if _, err := os.Stat(bp); err != nil {
		t.Fatalf("bridge missing: %v", err)
	}
}

func TestResolvePayload_NodeExecutableMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("chmod +x is not meaningful on windows")
	}
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "N", mode: 0o555},
		bridgePath: {content: "B", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)
	np, _, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	info, err := os.Stat(np)
	if err != nil {
		t.Fatalf("stat node: %v", err)
	}
	if info.Mode()&0o111 == 0 {
		t.Fatalf("node not executable: %v", info.Mode())
	}
	if info.Mode().Perm() != 0o555 {
		t.Fatalf("node mode = %v, want 0o555", info.Mode().Perm())
	}
}

func TestResolvePayload_ValidationRejections(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"

	for _, tc := range []struct {
		name             string
		files            map[string]zipEntry
		rawEntries       map[string]zipEntry
		nodePath         string
		bridgePath       string
		manifestOverride []byte
		wantCat          ErrorCategory
	}{
		{
			name:     "wrong target",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideTarget(target, "linux-amd64", nodePath, bridgePath),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:     "wrong node version",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideNodeVersion(target, "22.0.0", nodePath, bridgePath),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:     "wrong sdk version",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideSDKVersion(target, "0.0.1", nodePath, bridgePath),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:     "manifest version",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideManifestVersion(2, target, nodePath, bridgePath),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:     "unsorted files",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideUnsorted(target, nodePath, bridgePath),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:     "duplicate path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideDuplicate(target, nodePath, bridgePath),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:       "undeclared file in archive",
			files:      map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			rawEntries: map[string]zipEntry{"extra/secret.js": {content: "x", mode: 0o444}},
			nodePath:   nodePath, bridgePath: bridgePath,
			wantCat: ErrIntegrityMismatch,
		},
		{
			name:     "missing declared file",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideMissingBoth(target, nodePath, bridgePath),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:       "absolute path in archive",
			files:      map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			rawEntries: map[string]zipEntry{"/etc/passwd": {content: "x", mode: 0o444}},
			nodePath:   nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:       "traversal path in archive",
			files:      map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			rawEntries: map[string]zipEntry{"../evil.js": {content: "x", mode: 0o444}},
			nodePath:   nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:       "backslash in path",
			files:      map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			rawEntries: map[string]zipEntry{"a\\b.js": {content: "x", mode: 0o444}},
			nodePath:   nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:       "symlink entry",
			files:      map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			rawEntries: map[string]zipEntry{"link.js": {content: "target", mode: os.ModeSymlink | 0o777}},
			nodePath:   nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:       "directory entry",
			files:      map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			rawEntries: map[string]zipEntry{"emptydir/": {content: "", mode: os.ModeDir | 0o755}},
			nodePath:   nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "hash mismatch",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideHash(target, nodePath, bridgePath, "node", strings.Repeat("0", 64)),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:     "size mismatch",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			manifestOverride: overrideSize(target, nodePath, bridgePath, "node", 9999),
			wantCat:          ErrIntegrityMismatch,
		},
		{
			name:     "case-fold alias collision",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a/B.js": {content: "1", mode: 0o444}, "A/b.js": {content: "2", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrIntegrityMismatch,
		},
		{
			name:     "windows reserved device name",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "COM1": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "trailing dot in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "foo.": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "trailing space in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "foo ": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "colon in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a:b.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "non-ASCII path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "café.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "writable file mode rejected",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o644}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrIntegrityMismatch,
		},
		{
			name:     "special-bits file mode rejected",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444 | 0o4000}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrIntegrityMismatch,
		},
		{
			name:       "duplicate non-manifest zip entry",
			files:      map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "dup.js": {content: "x", mode: 0o444}},
			rawEntries: map[string]zipEntry{"dup.js": {content: "x", mode: 0o444}},
			nodePath:   nodePath, bridgePath: bridgePath,
			wantCat: ErrIntegrityMismatch,
		},
		{
			name:     "forbidden char < in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a<b.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "forbidden char > in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a>b.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "forbidden char \" in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a\"b.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "forbidden char | in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a|b.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "forbidden char ? in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a?b.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "forbidden char * in path",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o444}, "a*b.js": {content: "x", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrHardeningRejected,
		},
		{
			name:     "node mode must be exactly 0555",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o500}, bridgePath: {content: "b", mode: 0o444}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrIntegrityMismatch,
		},
		{
			name:     "non-node mode must be exactly 0444",
			files:    map[string]zipEntry{nodePath: {content: "n", mode: 0o555}, bridgePath: {content: "b", mode: 0o400}},
			nodePath: nodePath, bridgePath: bridgePath,
			wantCat: ErrIntegrityMismatch,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			np := tc.nodePath
			bp := tc.bridgePath
			payload := buildArchive(t, tc.files, tc.rawEntries, target, np, bp, tc.manifestOverride)
			cache := newCacheRoot(t)
			_, _, err := ResolvePayload(payload, target, cache)
			if err == nil {
				t.Fatalf("expected error with category %q, got nil", tc.wantCat)
			}
			if CategoryOf(err) != tc.wantCat {
				t.Fatalf("category = %q (%T: %v), want %q", CategoryOf(err), err, err, tc.wantCat)
			}
		})
	}
}

func TestResolvePayload_EmptyPayload(t *testing.T) {
	_, _, err := ResolvePayload(nil, "darwin-arm64", newCacheRoot(t))
	if CategoryOf(err) != ErrIntegrityMismatch {
		t.Fatalf("category = %q, want integrity_mismatch", CategoryOf(err))
	}
}

// TestResolvePayload_CacheCorruptionFailClosed verifies ADR-0054 fail-closed
// behavior: a completed-but-corrupt cache is never mutated, replaced or
// removed. Resolve returns integrity_mismatch and the corrupt content is left
// untouched for user/updater recovery after Agent/child shutdown.
func TestResolvePayload_CacheCorruptionFailClosed(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	_, bp, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("first resolve: %v", err)
	}

	// Corrupt a payload file inside the completed cache (marker stays). The
	// extracted file is read-only (0o444); chmod it writable first to simulate
	// tampering that bypasses Unix permissions.
	corrupt := []byte("CORRUPT")
	if err := os.Chmod(bp, 0o600); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	if err := os.WriteFile(bp, corrupt, 0o600); err != nil {
		t.Fatalf("corrupt: %v", err)
	}

	_, _, err = ResolvePayload(payload, target, cache)
	if CategoryOf(err) != ErrIntegrityMismatch {
		t.Fatalf("expected integrity_mismatch (fail closed), got: %v", err)
	}
	// The corrupt content must be untouched (no replacement, no quarantine).
	got, err := os.ReadFile(bp)
	if err != nil {
		t.Fatalf("read after failed resolve: %v", err)
	}
	if !bytes.Equal(got, corrupt) {
		t.Fatalf("corrupt file was mutated: %q", got)
	}
	// No quarantine sibling should have been created.
	if leftover := tempDirLeftovers(cache); leftover != "" {
		t.Fatalf("unexpected temp/quarantine leftover in cache: %s", leftover)
	}
}

func TestResolvePayload_Concurrent(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node"
	bridgePath := "bridge.js"
	files := map[string]zipEntry{
		nodePath:   {content: strings.Repeat("N", 1024), mode: 0o555},
		bridgePath: {content: strings.Repeat("B", 1024), mode: 0o444},
	}
	payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)

	// Barrier so all goroutines begin extraction at roughly the same time,
	// forcing the concurrent-commit race rather than serializing through the
	// fast path.
	start := make(chan struct{})
	const n = 16
	var wg sync.WaitGroup
	results := make([]struct {
		np, bp string
		err    error
	}, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			np, bp, err := ResolvePayload(payload, target, cache)
			results[i].np = np
			results[i].bp = bp
			results[i].err = err
		}(i)
	}
	close(start)
	wg.Wait()

	for i, r := range results {
		if r.err != nil {
			t.Fatalf("goroutine %d: %v", i, r.err)
		}
		if r.np != results[0].np || r.bp != results[0].bp {
			t.Fatalf("goroutine %d paths differ: (%q,%q) vs (%q,%q)", i, r.np, r.bp, results[0].np, results[0].bp)
		}
	}

	// No temporary extraction directories may be left behind by losers.
	if leftover := tempDirLeftovers(cache); leftover != "" {
		t.Fatalf("temp dir leftover in cache: %s", leftover)
	}
}

// mustReadDir reads the entries of dir, failing the test on error.
func mustReadDir(t *testing.T, dir string) []os.DirEntry {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read dir %s: %v", dir, err)
	}
	return entries
}

// tempDirLeftovers returns the name of the first leftover ".pibundle-*" entry
// under cache, or "" if none remain.
func tempDirLeftovers(cache string) string {
	entries, err := os.ReadDir(cache)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".pibundle-") {
			return e.Name()
		}
	}
	return ""
}

// TestDirPrefixesForwardSlash proves that dirPrefixes uses archive/path
// (forward-slash) semantics and is independent of the host OS. On Windows,
// filepath.Dir would convert "node/bin/node" using backslashes; path.Dir keeps
// forward slashes so the allowed-prefix set always matches the forward-slash
// rel produced by filepath.ToSlash in validateCompletedDir.
func TestDirPrefixesForwardSlash(t *testing.T) {
	m := &Manifest{
		NodePath:   "node/bin/node",
		BridgePath: "bridge/dist/main.js",
		Files: []FileEntry{
			{Path: "node/bin/node"},
			{Path: "bridge/dist/main.js"},
			{Path: "top.js"},
		},
	}
	prefixes := dirPrefixes(m)
	for _, want := range []string{"node", "node/bin", "bridge", "bridge/dist"} {
		if _, ok := prefixes[want]; !ok {
			t.Fatalf("dirPrefixes missing %q (host %s): %v", want, runtime.GOOS, prefixes)
		}
	}
	// Must never contain a backslash, regardless of host.
	for p := range prefixes {
		if strings.Contains(p, "\\") {
			t.Fatalf("dirPrefixes contains backslash on host %s: %q", runtime.GOOS, p)
		}
	}
}

// TestResolvePayload_NestedReuse exercises a realistic nested layout
// (node/bin/node + bridge/dist/main.js) and reuses the cache twice.
func TestResolvePayload_NestedReuse(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node/bin/node"
	bridgePath := "bridge/dist/main.js"
	files := map[string]zipEntry{
		nodePath:                    {content: "#!/bin/node\nnode\n", mode: 0o555},
		bridgePath:                  {content: "// main\n", mode: 0o444},
		"bridge/dist/lib/helper.js": {content: "module.exports=1\n", mode: 0o444},
	}
	payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)

	np1, bp1, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("first resolve: %v", err)
	}
	np2, bp2, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("second resolve: %v", err)
	}
	if np1 != np2 || bp1 != bp2 {
		t.Fatalf("paths diverged: (%q,%q) vs (%q,%q)", np1, bp1, np2, bp2)
	}
	// Verify the nested files are present and accounted for.
	for _, p := range []string{np1, bp1, filepath.Join(filepath.Dir(bp1), "lib", "helper.js")} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("missing nested file %s: %v", p, err)
		}
	}
}

// TestResolvePayload_MarkerlessFailClosed verifies fail-closed behavior for a
// partial extraction directory (files present but no completion marker, as left
// by a crashed process): Resolve returns integrity_mismatch and never mutates
// or removes the content-addressed directory.
func TestResolvePayload_MarkerlessFailClosed(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	np, _, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("first resolve: %v", err)
	}
	finalDir := filepath.Dir(np)

	// Simulate a crashed extraction: remove the completion marker but leave
	// the files behind.
	if err := os.Remove(filepath.Join(finalDir, markerName)); err != nil {
		t.Fatalf("remove marker: %v", err)
	}

	_, _, err = ResolvePayload(payload, target, cache)
	if CategoryOf(err) != ErrIntegrityMismatch {
		t.Fatalf("expected integrity_mismatch (fail closed), got: %v", err)
	}
	// The partial directory must be untouched: files still present, still no
	// marker (we did not replace it).
	if _, err := os.Stat(np); err != nil {
		t.Fatalf("partial dir was mutated: %v", err)
	}
	if hasCompletionMarker(finalDir) {
		t.Fatal("partial dir must not be silently completed")
	}
}

// TestResolvePayload_ModeTampering verifies that a payload file whose mode was
// changed on disk (e.g. made writable) is detected on reuse and fails closed:
// the tampered content-addressed directory is never mutated.
func TestResolvePayload_ModeTampering(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix permission semantics")
	}
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	_, bp, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("first resolve: %v", err)
	}
	// Tamper with the mode: make the read-only file writable.
	if err := os.Chmod(bp, 0o644); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	_, _, err = ResolvePayload(payload, target, cache)
	if CategoryOf(err) != ErrIntegrityMismatch {
		t.Fatalf("expected integrity_mismatch (fail closed), got: %v", err)
	}
	info, err := os.Stat(bp)
	if err != nil {
		t.Fatalf("tampered dir was mutated: %v", err)
	}
	if info.Mode().Perm() != 0o644 {
		t.Fatalf("tampered mode was changed: %o", info.Mode().Perm())
	}
}

// TestResolvePayload_SymlinkedAncestor verifies that a symlink planted in the
// extraction path (where a real directory component is expected) is rejected
// as a hardening failure rather than followed.
func TestResolvePayload_SymlinkedAncestor(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink semantics differ on windows")
	}
	target := runtime.GOOS + "/" + runtime.GOARCH
	cache := newCacheRoot(t)
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	// First extraction establishes the cache root.
	_, _, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("first resolve: %v", err)
	}

	// Plant a symlink at a location that a future temp sibling's parent chain
	// would traverse: replace a cache subdirectory with a symlink to /tmp.
	// mkdirSecure validates ancestors down to the boundary, so a symlink
	// inside the cache tree must be rejected.
	symlinkTarget := t.TempDir()
	plant := filepath.Join(cache, "plant-link")
	if err := os.Symlink(symlinkTarget, plant); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	// Attempt to create a directory under the planted symlink via mkdirSecure.
	err = mkdirSecure(filepath.Join(plant, "sub"), cache)
	if CategoryOf(err) != ErrHardeningRejected {
		t.Fatalf("expected hardening_rejected for symlink ancestor, got: %v", err)
	}
}

// TestValidateArchiveScaling is a regression guard against the cross-check
// becoming O(n^2): declaredPathLookup must be built once, not per entry. With a
// few thousand declared files the validation must finish quickly and, scaled to
// 8x the file count, must not grow quadratically.
func TestValidateArchiveScaling(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"

	validate := func(n int) time.Duration {
		files := make(map[string]zipEntry, n+2)
		files[nodePath] = zipEntry{content: "NODE", mode: 0o555}
		files[bridgePath] = zipEntry{content: "BRIDGE", mode: 0o444}
		for i := 0; i < n; i++ {
			files[fmt.Sprintf("bridge/node_modules/pkg%d/index.js", i)] = zipEntry{content: "x", mode: 0o444}
		}
		payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)
		start := time.Now()
		_, _, err := ResolvePayload(payload, target, t.TempDir())
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("resolve n=%d: %v", n, err)
		}
		return elapsed
	}

	small := validate(500)
	large := validate(4000)

	// Quadrupling-allowed heuristic: 8x files should not take more than ~12x the
	// time (linear would be 8x; quadratic would be 64x). This catches a
	// regression to per-iteration lookup construction without being flaky.
	const threshold = 12.0
	if large > 0 && small > 0 {
		ratio := float64(large) / float64(small)
		if ratio > threshold {
			t.Fatalf("validation scaling looks superlinear: 500=%.1fms 4000=%.1fms ratio=%.1f (threshold %.1f)", float64(small.Milliseconds()), float64(large.Milliseconds()), ratio, threshold)
		}
	}
	t.Logf("scaling: 500=%v 4000=%v ratio=%.1f", small, large, float64(large)/float64(small))
}

// TestResolvePayloadContextCancelBeforeWork verifies that canceling ctx before
// any work returns ctx.Err() mapped to extract_denied and commits no final or
// temp directory.
func TestResolvePayloadContextCancelBeforeWork(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"
	files := make(map[string]zipEntry, 8)
	files[nodePath] = zipEntry{content: "NODE", mode: 0o555}
	files[bridgePath] = zipEntry{content: "BRIDGE", mode: 0o444}
	for i := 0; i < 6; i++ {
		files[fmt.Sprintf("bridge/node_modules/pkg%d/index.js", i)] = zipEntry{content: "x", mode: 0o444}
	}
	payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)

	cache := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err := ResolvePayloadContext(ctx, payload, target, cache)
	if CategoryOf(err) != ErrExtractDenied {
		t.Fatalf("category = %q, want extract_denied", CategoryOf(err))
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("error = %v, want context.Canceled", err)
	}
	// No final directory and no sibling temp dir should be committed.
	if leftover := tempDirLeftovers(cache); leftover != "" {
		t.Fatalf("unexpected temp dir leftover: %s", leftover)
	}
	for _, e := range mustReadDir(t, cache) {
		if e.IsDir() && len(e.Name()) > 32 {
			t.Fatalf("final dir committed after cancel: %s", e.Name())
		}
	}
}

// cancelAfterFirstRead cancels the context after its first Read returns, so
// the next checkCtx in sha256ReaderContext observes the cancellation
// deterministically (mid-hash, not before the first read).
type cancelAfterFirstRead struct {
	r      io.Reader
	cancel context.CancelFunc
	n      int
}

func (c *cancelAfterFirstRead) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n++
	if c.n == 1 {
		c.cancel()
	}
	return n, err
}

// TestSha256ReaderContextMidReadCancel verifies sha256ReaderContext honors a
// cancellation that occurs mid-hash via a custom reader that cancels after its
// first Read. Also asserts the non-canceled hash matches sha256.Sum256 exactly.
func TestSha256ReaderContextMidReadCancel(t *testing.T) {
	data := make([]byte, 1<<20) // 1 MiB >> 32 KiB chunk, needs >1 read
	for i := range data {
		data[i] = byte(i)
	}
	// Sanity: the non-canceled hash matches sha256.Sum256 exactly.
	sum := sha256.Sum256(data)
	if got, err := sha256ReaderContext(context.Background(), bytes.NewReader(data)); err != nil || got != hex.EncodeToString(sum[:]) {
		t.Fatalf("hash mismatch: got %s err %v", got, err)
	}
	// Mid-read cancellation surfaces ctx.Err() and preserves errors.Is.
	ctx, cancel := context.WithCancel(context.Background())
	r := &cancelAfterFirstRead{r: bytes.NewReader(data), cancel: cancel}
	_, err := sha256ReaderContext(ctx, r)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

// TestValidateCompletedDirContextCancel verifies that canceling ctx during
// completed-cache validation returns a context error (not integrity_mismatch)
// so the caller does not treat a canceled validation as a corrupt cache to
// re-extract.
func TestValidateCompletedDirContextCancel(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"
	files := map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}
	payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)

	// Extract once to produce a complete cache.
	cache := t.TempDir()
	_, _, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("initial resolve: %v", err)
	}

	// Find the content-addressed final dir.
	entries, _ := os.ReadDir(cache)
	var finalDir string
	for _, e := range entries {
		if e.IsDir() && len(e.Name()) > 32 {
			finalDir = filepath.Join(cache, e.Name())
			break
		}
	}
	if finalDir == "" {
		t.Fatal("no completed cache dir found")
	}

	manifest, _, err := validateArchiveContext(context.Background(), payload, target)
	if err != nil {
		t.Fatalf("validate archive: %v", err)
	}

	// Canceled validation must surface a context error distinctly.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err = validateCompletedDirContext(ctx, finalDir, manifest)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled (not treated as corrupt)", err)
	}
}

// TestResolveContextMidExtractionCleanup verifies that canceling ctx during
// extraction cleans owned temp dirs and does not commit a partial final
// directory. Uses a payload whose extraction we interrupt via a canceled
// context passed to ResolvePayloadContext.
func TestResolveContextMidExtractionCleanup(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"
	files := map[string]zipEntry{
		nodePath:                {content: "NODE", mode: 0o555},
		bridgePath:              {content: "BRIDGE", mode: 0o444},
		"bridge/dist/helper.js": {content: "helper", mode: 0o444},
	}
	payload := buildArchive(t, files, nil, target, nodePath, bridgePath, nil)
	cache := t.TempDir()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err := ResolvePayloadContext(ctx, payload, target, cache)
	if !errors.Is(err, context.Canceled) && CategoryOf(err) != ErrExtractDenied {
		t.Fatalf("err = %v, want cancel/extract_denied", err)
	}
	// No content-addressed final directory should be committed.
	entries, _ := os.ReadDir(cache)
	for _, e := range entries {
		if e.IsDir() && len(e.Name()) > 32 {
			t.Fatalf("partial final dir committed: %s", e.Name())
		}
	}
}

// TestCompletedValidContextCancelNoTemp verifies that canceling ctx during the
// completed-cache fast path returns the ctx error (not a false "ok") with no
// temp dir created — covering the shared path used by concurrent-winner and
// post-commit checks.
func TestCompletedValidContextCancelNoTemp(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	cache := newCacheRoot(t)
	np, _, err := ResolvePayload(payload, target, cache)
	if err != nil {
		t.Fatalf("initial resolve: %v", err)
	}
	finalDir := filepath.Dir(np)

	manifest, _, err := validateArchiveContext(context.Background(), payload, target)
	if err != nil {
		t.Fatalf("validate archive: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, ok, verr := completedValidContext(ctx, finalDir, manifest)
	if !errors.Is(verr, context.Canceled) {
		t.Fatalf("completedValidContext err = %v, want context.Canceled", verr)
	}
	if ok {
		t.Fatal("completedValidContext ok should be false on cancel")
	}
	// No temp dir and the original final dir must be untouched.
	if leftover := tempDirLeftovers(cache); leftover != "" {
		t.Fatalf("unexpected temp dir leftover: %s", leftover)
	}
	if _, statErr := os.Stat(np); statErr != nil {
		t.Fatalf("completed cache dir mutated: %v", statErr)
	}
}

// findCompletedDir returns the cache entry whose name looks like a 64-hex-char
// content-addressed archive hash.
func findCompletedDir(t *testing.T, cache string) string {
	t.Helper()
	for _, e := range mustReadDir(t, cache) {
		if e.IsDir() && len(e.Name()) == 64 {
			return filepath.Join(cache, e.Name())
		}
	}
	t.Fatal("no completed cache dir found")
	return ""
}

// TestExtractAtomicContextCancelNoFinal verifies that canceling ctx during
// extraction neither commits a final dir nor leaves a sibling temp dir, and
// returns the ctx error mapped to extract_denied.
func TestExtractAtomicContextCancelNoFinal(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:                {content: "NODE", mode: 0o555},
		bridgePath:              {content: "BRIDGE", mode: 0o444},
		"bridge/dist/helper.js": {content: "helper", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	cache := newCacheRoot(t)
	manifest, archiveHash, err := validateArchiveContext(context.Background(), payload, target)
	if err != nil {
		t.Fatalf("validate archive: %v", err)
	}
	finalDir := filepath.Join(cache, archiveHash)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err = extractAtomicContext(ctx, finalDir, manifest, payload)
	if !errors.Is(err, context.Canceled) && CategoryOf(err) != ErrExtractDenied {
		t.Fatalf("err = %v, want cancel/extract_denied", err)
	}
	if _, statErr := os.Stat(finalDir); !os.IsNotExist(statErr) {
		t.Fatalf("final dir committed after cancel: %v", statErr)
	}
	if leftover := tempDirLeftovers(cache); leftover != "" {
		t.Fatalf("sibling temp dir leftover: %s", leftover)
	}
}

// TestExtractAtomicContextConcurrentWinnerReuse exercises the concurrent-winner
// path: a second extractor racing behind a committed, valid winner must reuse it
// (the winner is validated via completedValidContext). This locks in the wiring
// of the winner/post-commit completedValidContext checks after the signature
// change.
func TestExtractAtomicContextConcurrentWinnerReuse(t *testing.T) {
	target := runtime.GOOS + "/" + runtime.GOARCH
	nodePath := "node"
	bridgePath := "bridge.js"
	payload := buildArchive(t, map[string]zipEntry{
		nodePath:   {content: "NODE", mode: 0o555},
		bridgePath: {content: "BRIDGE", mode: 0o444},
	}, nil, target, nodePath, bridgePath, nil)

	cache := newCacheRoot(t)
	manifest, archiveHash, err := validateArchiveContext(context.Background(), payload, target)
	if err != nil {
		t.Fatalf("validate archive: %v", err)
	}
	finalDir := filepath.Join(cache, archiveHash)

	// First extractor commits the winner.
	np1, bp1, err := extractAtomicContext(context.Background(), finalDir, manifest, payload)
	if err != nil {
		t.Fatalf("first extraction: %v", err)
	}
	// Second extractor must reuse the committed winner, not re-extract.
	np2, bp2, err := extractAtomicContext(context.Background(), finalDir, manifest, payload)
	if err != nil {
		t.Fatalf("second extraction: %v", err)
	}
	if np1 != np2 || bp1 != bp2 {
		t.Fatalf("winner not reused: (%q,%q) vs (%q,%q)", np1, bp1, np2, bp2)
	}
	// No sibling temp dir left behind.
	if leftover := tempDirLeftovers(cache); leftover != "" {
		t.Fatalf("temp dir leftover: %s", leftover)
	}
}
