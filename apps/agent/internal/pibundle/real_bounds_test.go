package pibundle

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestRealArchiveBounds validates that the prepared production archive (if
// present in this worktree) falls within the extractor's file/entry/manifest
// bounds. This guards the bound constants against the real Node 22.23.1 +
// pi-bridge 0.84.1 dependency tree (~19k files, ~4.3 MiB manifest).
func TestRealArchiveBounds(t *testing.T) {
	here, _ := os.Getwd()
	// Look for any prepared target-specific asset.
	candidates, _ := filepath.Glob(filepath.Join(here, "assets", "pi-runtime-*.zip"))
	var data []byte
	for _, p := range candidates {
		if d, err := os.ReadFile(p); err == nil {
			data = d
			break
		}
	}
	if data == nil {
		t.Skip("no prepared pi-runtime-*.zip present")
	}

	// Read the manifest directly to count declared files.
	m, err := readManifest(data)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	n := len(m.Files)
	if n < 10000 {
		t.Fatalf("unexpectedly few files in real archive: %d", n)
	}
	if n > maxFiles {
		t.Fatalf("real archive files %d exceed maxFiles %d — raise the bound", n, maxFiles)
	}
	if len(m.Files) > maxFiles {
		t.Fatalf("manifest files exceed bound")
	}
	// The full payload must validate and extract for its declared target.
	if _, _, err := ResolvePayload(data, m.Target, t.TempDir()); err != nil {
		t.Fatalf("real archive did not extract for target %s: %v", m.Target, err)
	}
	t.Logf("real archive: target=%s files=%d (bound %d)", m.Target, n, maxFiles)
}

func readManifest(data []byte) (*Manifest, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	for _, f := range zr.File {
		if f.Name != manifestName {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		defer rc.Close()
		var m Manifest
		if err := json.NewDecoder(rc).Decode(&m); err != nil {
			return nil, err
		}
		return &m, nil
	}
	return nil, os.ErrNotExist
}
