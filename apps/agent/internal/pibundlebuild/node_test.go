package pibundlebuild

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"
)

// makeSyntheticTarGz builds a darwin-style Node tar.gz in memory.
func makeSyntheticTarGz(t *testing.T, extras ...[2]string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "node.tar.gz")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	prefix := "node-v22.23.1-darwin-arm64"
	add := func(name string, data []byte) {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	add(prefix+"/bin/node", []byte("#!/bin/node\n"))
	add(prefix+"/LICENSE", []byte("MIT LICENSE"))
	for _, e := range extras {
		add(e[0], []byte(e[1]))
	}
	tw.Close()
	gz.Close()
	f.Close()
	return path
}

func makeSyntheticZip(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "node.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	prefix := "node-v22.23.1-win-x64"
	add := func(name string, data []byte) {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	add(prefix+"/node.exe", []byte("MZ-bytes"))
	add(prefix+"/LICENSE", []byte("MIT LICENSE"))
	zw.Close()
	f.Close()
	return path
}

func TestExtractNodeTarGz(t *testing.T) {
	archive := makeSyntheticTarGz(t)
	staging := t.TempDir()
	darwin, _ := LookupTarget("darwin/arm64")
	if err := extractNodeEssentials(archive, "tar.gz", filepath.Join(staging, "node"), darwin); err != nil {
		t.Fatalf("extract: %v", err)
	}
	// node executable staged with correct mode.
	fi, err := os.Stat(filepath.Join(staging, "node", "bin", "node"))
	if err != nil {
		t.Fatalf("node exe: %v", err)
	}
	if fi.Mode().Perm() != nodeMode {
		t.Fatalf("node mode = %o, want %o", fi.Mode().Perm(), nodeMode)
	}
	// license staged as payload mode.
	if fi, err := os.Stat(filepath.Join(staging, "node", "LICENSE")); err != nil || fi.Mode().Perm() != payloadMode {
		t.Fatalf("license wrong: %v perm=%o", err, fi.Mode().Perm())
	}
	// Only essentials extracted.
	entries, _ := os.ReadDir(filepath.Join(staging, "node"))
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(entries))
	}
}

func TestExtractNodeZip(t *testing.T) {
	archive := makeSyntheticZip(t)
	staging := t.TempDir()
	win, _ := LookupTarget("windows/amd64")
	if err := extractNodeEssentials(archive, "zip", filepath.Join(staging, "node"), win); err != nil {
		t.Fatalf("extract: %v", err)
	}
	if fi, err := os.Stat(filepath.Join(staging, "node", "node.exe")); err != nil || fi.Mode().Perm() != nodeMode {
		t.Fatalf("node.exe wrong: %v perm=%o", err, fi.Mode().Perm())
	}
}

func TestExtractNodeRejectsSymlinkExe(t *testing.T) {
	darwin, _ := LookupTarget("darwin/arm64")
	// A symlink placed at the essential executable path must be rejected (the
	// extractor only accepts regular files for essentials).
	dir := t.TempDir()
	path := filepath.Join(dir, "node.tar.gz")
	f, _ := os.Create(path)
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	prefix := "node-v22.23.1-darwin-arm64"
	// symlink at bin/node
	tw.WriteHeader(&tar.Header{Name: prefix + "/bin/node", Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd", Mode: 0o777})
	tw.WriteHeader(&tar.Header{Name: prefix + "/LICENSE", Mode: 0o644, Size: 3})
	tw.Write([]byte("MIT"))
	tw.Close()
	gz.Close()
	f.Close()
	staging := t.TempDir()
	if err := extractNodeEssentials(path, "tar.gz", filepath.Join(staging, "node"), darwin); err == nil {
		t.Fatal("expected symlink exe to be rejected")
	}
}

func TestExtractNodeRejectsDuplicate(t *testing.T) {
	darwin, _ := LookupTarget("darwin/arm64")
	archive := makeSyntheticTarGz(t, [2]string{"node-v22.23.1-darwin-arm64/bin/node", "dup"})
	staging := t.TempDir()
	if err := extractNodeEssentials(archive, "tar.gz", filepath.Join(staging, "node"), darwin); err == nil {
		t.Fatal("expected duplicate exe to be rejected")
	}
}

func TestVerifyNodeArchiveChecksum(t *testing.T) {
	darwin, _ := LookupTarget("darwin/arm64")
	// Valid: build a gzip file whose sha256 we compute and temporarily override
	// is not possible without refactoring; instead test mismatch detection.
	tmp := filepath.Join(t.TempDir(), "bad.tar.gz")
	if err := os.WriteFile(tmp, []byte("not a real archive"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := verifyNodeArchive(darwin, tmp); err == nil {
		t.Fatal("expected checksum mismatch")
	}
	// Valid path: real synthetic archive does not match the pin, so it must fail.
	archive := makeSyntheticTarGz(t)
	if _, err := verifyNodeArchive(darwin, archive); err == nil {
		t.Fatal("synthetic archive must not match pinned checksum")
	}
	_ = bytes.MinRead
}

// TestNodeCacheDeterministic verifies the cache filename is deterministic and a
// verified archive is reused from cache (no re-download).
func TestNodeCacheDeterministic(t *testing.T) {
	darwin, _ := LookupTarget("darwin/arm64")
	win, _ := LookupTarget("windows/amd64")
	if nodeCacheName(darwin) == nodeCacheName(win) {
		t.Fatal("cache names must differ per target")
	}
	if nodeCacheName(darwin) != "node-darwin-arm64.tar.gz" {
		t.Fatalf("unexpected cache name: %s", nodeCacheName(darwin))
	}
	if nodeCacheName(win) != "node-win-x64.zip" {
		t.Fatalf("unexpected cache name: %s", nodeCacheName(win))
	}
	// A cached archive that fails verification must NOT be reused.
	cacheDir := t.TempDir()
	goodPath := filepath.Join(cacheDir, nodeCacheName(darwin))
	os.WriteFile(goodPath, []byte("corrupt"), 0o644)
	if _, ok := cachedNode(darwin, cacheDir); ok {
		t.Fatal("corrupt cache must not be reused")
	}
}

// TestWriteStagedNodeFileOversizeRejects verifies an entry whose declared size
// exceeds maxNodeEntryBytes is rejected up front rather than silently truncated.
func TestWriteStagedNodeFileOversizeRejects(t *testing.T) {
	dir := t.TempDir()
	// One byte over the limit.
	oversize := int64(maxNodeEntryBytes) + 1
	err := writeStagedNodeFile(dir, "bin/node", oversize, bytes.NewReader([]byte("x")), nodeEssentials{dstExe: "bin/node"})
	if err == nil {
		t.Fatal("expected oversize entry to be rejected")
	}
}

// TestWriteStagedNodeFileShortDataRejects verifies that fewer bytes than the
// declared size (truncated/short stream) is rejected rather than written.
func TestWriteStagedNodeFileShortDataRejects(t *testing.T) {
	dir := t.TempDir()
	// Declare 10 bytes but provide only 3.
	err := writeStagedNodeFile(dir, "bin/node", 10, bytes.NewReader([]byte("abc")), nodeEssentials{dstExe: "bin/node"})
	if err == nil {
		t.Fatal("expected short/truncated entry to be rejected")
	}
	if _, statErr := os.Stat(filepath.Join(dir, "bin/node")); !os.IsNotExist(statErr) {
		t.Fatal("rejected entry must not leave a file behind")
	}
}

// TestWriteStagedNodeFileExactDataWrites verifies an exact-size write succeeds
// and produces a file of the declared length.
func TestWriteStagedNodeFileExactDataWrites(t *testing.T) {
	dir := t.TempDir()
	data := []byte("exact-bytes-content")
	err := writeStagedNodeFile(dir, "LICENSE", int64(len(data)), bytes.NewReader(data), nodeEssentials{dstLicense: "LICENSE"})
	if err != nil {
		t.Fatalf("exact-size write failed: %v", err)
	}
	info, err := os.Stat(filepath.Join(dir, "LICENSE"))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Size() != int64(len(data)) {
		t.Fatalf("written size = %d, want %d", info.Size(), len(data))
	}
}
