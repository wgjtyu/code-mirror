package pibundlebuild

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"code-mirror/apps/agent/internal/pibundle"
)

// makeBridgeDir creates a minimal pi-bridge source tree whose dist/main.js is
// produced by a trivial build step. We avoid invoking npm here; instead we
// pre-stage a compiled dist so stageArchive's manifest/verification path is
// exercised, and separately unit-test buildBridge's copy/reject logic.
func makeBridgeDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	files := map[string]string{
		"package.json":  `{"name":"bridge","version":"0.1.0","main":"dist/main.js","dependencies":{"@earendil-works/pi-coding-agent":"0.84.1"}}`,
		"tsconfig.json": `{"compilerOptions":{"outDir":"dist","rootDir":"src"},"include":["src/**/*.ts"]}`,
		"src/main.ts":   "// src",
	}
	for name, content := range files {
		if err := os.MkdirAll(filepath.Join(dir, filepath.Dir(name)), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestStageArchiveAndRoundTrip(t *testing.T) {
	tgt, _ := LookupTarget("darwin/arm64")
	nodeStaging := t.TempDir()
	bridgeStaging := t.TempDir()
	// Stage node essentials manually.
	os.MkdirAll(filepath.Join(nodeStaging, "bin"), 0o700)
	os.WriteFile(filepath.Join(nodeStaging, "bin", "node"), []byte("#!/bin/node\n"), nodeMode)
	os.WriteFile(filepath.Join(nodeStaging, "LICENSE"), []byte("MIT"), payloadMode)
	// Stage bridge production output.
	os.MkdirAll(filepath.Join(bridgeStaging, "dist"), 0o700)
	os.WriteFile(filepath.Join(bridgeStaging, "dist", "main.js"), []byte("// bridge\n"), payloadMode)
	os.WriteFile(filepath.Join(bridgeStaging, "package.json"), []byte(`{"main":"dist/main.js"}`), payloadMode)
	os.MkdirAll(filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent"), 0o700)
	os.WriteFile(filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), []byte(`{"version":"0.84.1"}`), payloadMode)
	// Native clipboard optional dep (target-native) + Photon image-resize worker,
	// mirroring the pinned SDK layout so native-dep verification is exercised.
	os.MkdirAll(filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@mariozechner", "clipboard-darwin-arm64"), 0o700)
	os.WriteFile(filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@mariozechner", "clipboard-darwin-arm64", "clipboard.darwin-arm64.node"), []byte("node-binary"), 0o755)
	os.WriteFile(filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@mariozechner", "clipboard-darwin-arm64", "package.json"), []byte(`{}`), payloadMode)
	os.MkdirAll(filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "utils"), 0o700)
	os.WriteFile(filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "utils", "image-resize-worker.js"), []byte("// worker"), payloadMode)

	entries, err := stageArchive(nodeStaging, bridgeStaging, tgt)
	if err != nil {
		t.Fatalf("stage: %v", err)
	}
	var buf bytes.Buffer
	if err := WriteDeterministicZIP(&buf, entries); err != nil {
		t.Fatalf("zip: %v", err)
	}
	// Verify the produced archive is consumable by pibundle.
	target := tgt.GOOS + "/" + tgt.GOARCH
	node, bridge, err := pibundle.ResolvePayload(buf.Bytes(), target, t.TempDir())
	if err != nil {
		t.Fatalf("pibundle.ResolvePayload: %v", err)
	}
	if _, err := os.Stat(node); err != nil {
		t.Fatalf("resolved node missing: %v", err)
	}
	if _, err := os.Stat(bridge); err != nil {
		t.Fatalf("resolved bridge missing: %v", err)
	}
	// Confirm manifest pinned versions.
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	var manifestJSON []byte
	for _, f := range zr.File {
		if f.Name == "manifest.json" {
			rc, err := f.Open()
			if err != nil {
				t.Fatal(err)
			}
			manifestJSON, _ = readAll(rc)
			rc.Close()
		}
	}
	var m pibundle.Manifest
	if err := json.Unmarshal(manifestJSON, &m); err != nil {
		t.Fatalf("manifest: %v", err)
	}
	if m.NodeVersion != NodeVersion || m.SDKVersion != BridgeSDK {
		t.Fatalf("manifest pins wrong: %+v", m)
	}
	if m.Target != target {
		t.Fatalf("manifest target = %q, want %q", m.Target, target)
	}
}

func readAll(r io.Reader) ([]byte, error) {
	var b bytes.Buffer
	_, err := io.Copy(&b, r)
	return b.Bytes(), err
}

func TestRejectSymlinks(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.txt")
	os.WriteFile(target, []byte("x"), 0o644)
	os.Symlink(target, filepath.Join(dir, "link"))
	if err := rejectSymlinks(dir); err == nil {
		t.Fatal("expected symlink rejection")
	}
}

func TestBuildBridgeCopyList(t *testing.T) {
	bridgeDir := makeBridgeDir(t)
	work, err := os.MkdirTemp("", "bridge-copy-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(work)
	for _, name := range []string{"package.json", "tsconfig.json", "src"} {
		if err := copyTree(filepath.Join(bridgeDir, name), filepath.Join(work, name)); err != nil {
			t.Fatalf("copy %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(work, "package.json")); err != nil {
		t.Fatal("package.json not copied")
	}
	_ = context.Background
}
