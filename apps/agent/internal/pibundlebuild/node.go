package pibundlebuild

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// nodeEssentials describes, per archive kind, the archive-relative paths that
// are Node runtime essentials and where they are staged (relative to the staged
// node/ directory, forward-slash form).
type nodeEssentials struct {
	// archivePrefix is the top-level directory in the official archive, e.g.
	// "node-v22.23.1-darwin-arm64". Extraction strips this prefix.
	archivePrefix string
	// exe is the path (within the prefix) of the node executable.
	exe string
	// dstExe is the staged relative path for the executable.
	dstExe string
	// dstLicense is the staged relative path for the license.
	dstLicense string
}

// EssentialsFor returns the essentials descriptor for a target, using the
// archive prefix derived from the Node distribution name.
func (t Target) EssentialsFor() nodeEssentials {
	prefix := "node-v" + NodeVersion + "-" + t.NodeDist
	switch t.NodeArchive {
	case "tar.gz":
		return nodeEssentials{archivePrefix: prefix, exe: "bin/node", dstExe: "bin/node", dstLicense: "LICENSE"}
	default: // zip
		return nodeEssentials{archivePrefix: prefix, exe: "node.exe", dstExe: "node.exe", dstLicense: "LICENSE"}
	}
}

// downloadNode fetches the pinned Node archive (or uses a local override),
// verifies its SHA-256, and returns the path to the verified archive. Downloads
// go over HTTPS only, are bounded by maxNodeDownloadBytes, stream to a temp
// file, and are verified before being returned. A local override is still
// checksum-verified.
// nodeCacheName returns the deterministic per-target cache filename.
func nodeCacheName(t Target) string {
	return "node-" + t.NodeDist + "." + t.NodeArchive
}

// cachedNode returns the verified cache path if a valid cached archive exists.
func cachedNode(t Target, cacheDir string) (string, bool) {
	path := filepath.Join(cacheDir, nodeCacheName(t))
	if _, err := verifyNodeArchive(t, path); err == nil {
		return path, true
	}
	return "", false
}

func downloadNode(ctx context.Context, t Target, cacheDir, override string) (string, error) {
	if override != "" {
		return verifyNodeArchive(t, override)
	}
	if !strings.HasPrefix(t.NodeURL(), "https://") {
		return "", fmt.Errorf("refusing non-HTTPS node URL: %s", t.NodeURL())
	}
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return "", fmt.Errorf("node cache dir: %w", err)
	}
	// Reuse a valid cached archive if present.
	if path, ok := cachedNode(t, cacheDir); ok {
		return path, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.NodeURL(), nil)
	if err != nil {
		return "", fmt.Errorf("node request: %w", err)
	}
	client := &http.Client{Timeout: 5 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("node download: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("node download status %d", resp.StatusCode)
	}
	// Stream to a temp file with a bounded reader. Read max+1 so a file exactly
	// at the limit passes while anything larger is rejected (off-by-one safe).
	tmp, err := os.CreateTemp(cacheDir, "node-download-*")
	if err != nil {
		return "", fmt.Errorf("node temp: %w", err)
	}
	tmpName := tmp.Name()
	hr := &hashReader{r: io.LimitReader(resp.Body, maxNodeDownloadBytes+1), h: sha256.New()}
	if _, err := io.Copy(tmp, hr); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return "", fmt.Errorf("node write: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return "", err
	}
	if hr.n > maxNodeDownloadBytes {
		os.Remove(tmpName)
		return "", fmt.Errorf("node archive exceeds max size %d", maxNodeDownloadBytes)
	}
	// Verify before committing to the cache; reject corrupt/incomplete data.
	if _, err := verifyNodeArchive(t, tmpName); err != nil {
		os.Remove(tmpName)
		return "", err
	}
	// Atomically commit to the deterministic cache name.
	cachePath := filepath.Join(cacheDir, nodeCacheName(t))
	if err := os.Rename(tmpName, cachePath); err != nil {
		os.Remove(tmpName)
		return "", fmt.Errorf("node cache commit: %w", err)
	}
	return cachePath, nil
}

// verifyNodeArchive checks the SHA-256 of a local Node archive against the pin.
func verifyNodeArchive(t Target, archivePath string) (string, error) {
	f, err := os.Open(archivePath)
	if err != nil {
		return "", fmt.Errorf("open node archive: %w", err)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", fmt.Errorf("hash node archive: %w", err)
	}
	got := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(got, t.NodeSHA256()) {
		return "", fmt.Errorf("node archive checksum mismatch: got %s want %s", got, t.NodeSHA256())
	}
	return archivePath, nil
}

// extractNodeEssentials extracts only the Node runtime essentials from a
// verified archive into nodeStagingDir (the staged node/ directory). It rejects
// traversal paths, symlinks, hardlinks, specials, duplicates, and oversized
// entries — mirroring the pibundle extractor's hardening. Only the essentials
// (node executable + LICENSE) are extracted.
func extractNodeEssentials(archivePath, archiveKind, nodeStagingDir string, t Target) error {
	ess := t.EssentialsFor()
	if err := os.MkdirAll(nodeStagingDir, 0o700); err != nil {
		return err
	}
	switch archiveKind {
	case "tar.gz":
		return extractNodeTarGz(archivePath, nodeStagingDir, ess)
	case "zip":
		return extractNodeZip(archivePath, nodeStagingDir, ess)
	default:
		return fmt.Errorf("unknown archive kind %q", archiveKind)
	}
}

func extractNodeTarGz(archivePath, nodeStagingDir string, ess nodeEssentials) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("gzip open: %w", err)
	}
	defer gz.Close()
	return extractNodeTar(tar.NewReader(gz), nodeStagingDir, ess)
}

func extractNodeTar(tr *tar.Reader, nodeStagingDir string, ess nodeEssentials) error {
	seen := map[string]bool{}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("tar read: %w", err)
		}
		rel, ok := nodeEssentialRel(hdr.Name, ess)
		if !ok {
			continue // non-essential entry (incl. the many supporting files and
			// symlinks in the official archive): skip without extracting
		}
		// Only the essentials are extracted; validate those strictly.
		if err := checkNodeEntry(hdr.Name, hdr.FileInfo()); err != nil {
			return err
		}
		if seen[rel] {
			return fmt.Errorf("duplicate node entry: %q", hdr.Name)
		}
		seen[rel] = true
		if err := writeStagedNodeFile(nodeStagingDir, rel, hdr.Size, tr, ess); err != nil {
			return err
		}
	}
	return nil
}

func extractNodeZip(archivePath, nodeStagingDir string, ess nodeEssentials) error {
	zr, err := zip.OpenReader(archivePath)
	if err != nil {
		return fmt.Errorf("zip open: %w", err)
	}
	defer zr.Close()
	seen := map[string]bool{}
	for _, f := range zr.File {
		rel, ok := nodeEssentialRel(f.Name, ess)
		if !ok {
			continue
		}
		if err := checkNodeEntry(f.Name, f.FileInfo()); err != nil {
			return err
		}
		if seen[rel] {
			return fmt.Errorf("duplicate node entry: %q", f.Name)
		}
		seen[rel] = true
		rc, err := f.Open()
		if err != nil {
			return err
		}
		if err := writeStagedNodeFile(nodeStagingDir, rel, int64(f.UncompressedSize64), rc, ess); err != nil {
			rc.Close()
			return err
		}
		rc.Close()
	}
	return nil
}

// nodeEssentialRel returns the staged relative path for an archive entry if it
// is one of the Node essentials, stripping the top-level archive prefix. The
// bool reports whether the entry should be extracted.
func nodeEssentialRel(name string, ess nodeEssentials) (string, bool) {
	rel := strings.TrimPrefix(name, ess.archivePrefix+"/")
	if rel == name {
		return "", false // not under the expected prefix
	}
	if rel == ess.dstExe || rel == ess.dstLicense {
		return rel, true
	}
	return "", false
}

// checkNodeEntry validates an essential Node entry that we intend to extract:
// rejects traversal, absolute paths, and non-regular files (symlinks,
// hardlinks, devices, fifos). This mirrors the pibundle extractor's hardening
// so a tampered archive cannot smuggle an unsafe executable into the payload.
func checkNodeEntry(name string, fi os.FileInfo) error {
	if fi == nil {
		return fmt.Errorf("nil file info for %q", name)
	}
	if strings.HasPrefix(name, "/") || filepath.IsAbs(name) {
		return fmt.Errorf("absolute node entry: %q", name)
	}
	for _, part := range strings.Split(name, "/") {
		if part == ".." {
			return fmt.Errorf("traversal in node entry: %q", name)
		}
	}
	if !fi.Mode().IsRegular() {
		return fmt.Errorf("non-regular node entry: %q (%v)", name, fi.Mode())
	}
	return nil
}

// writeStagedNodeFile writes a single essential Node file using its declared
// uncompressed size. It rejects entries whose declared size exceeds
// maxNodeEntryBytes up front (no silent truncation), copies exactly that many
// bytes, and fails if the stream yields more or fewer bytes than declared —
// catching truncation or corruption.
func writeStagedNodeFile(nodeStagingDir, rel string, size int64, r io.Reader, ess nodeEssentials) error {
	if size > maxNodeEntryBytes {
		return fmt.Errorf("node entry %q declared size %d exceeds max %d", rel, size, maxNodeEntryBytes)
	}
	if size < 0 {
		return fmt.Errorf("node entry %q has negative declared size %d", rel, size)
	}
	dst := filepath.Join(nodeStagingDir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	mode := payloadMode
	if rel == ess.dstExe {
		mode = nodeMode
	}
	f, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	// Copy exactly `size` bytes. Detect both over-length (extra data) and
	// under-length (truncated/short read) by reading one byte past the end.
	written, copyErr := io.Copy(f, io.LimitReader(r, size))
	if copyErr != nil {
		f.Close()
		os.Remove(dst)
		return fmt.Errorf("write node entry %q: %w", rel, copyErr)
	}
	// Ensure the stream is fully consumed and not longer than declared.
	buf := make([]byte, 1)
	extra, _ := r.Read(buf)
	if extra != 0 || written != size {
		f.Close()
		os.Remove(dst)
		if extra != 0 {
			return fmt.Errorf("node entry %q has %d bytes beyond declared size %d", rel, extra, size)
		}
		return fmt.Errorf("node entry %q truncated: wrote %d of %d bytes", rel, written, size)
	}
	if err := f.Close(); err != nil {
		os.Remove(dst)
		return err
	}
	return os.Chmod(dst, os.FileMode(mode))
}

// hashReader computes a SHA-256 while counting bytes.
type hashReader struct {
	r io.Reader
	h hash.Hash
	n int64
}

func (h *hashReader) Read(p []byte) (int, error) {
	n, err := h.r.Read(p)
	if n > 0 {
		h.h.Write(p[:n])
		h.n += int64(n)
	}
	return n, err
}

// bounds for the builder, consistent with the pibundle extractor. The pinned
// Darwin Node 22.23.1 binary is ~107.7 MiB, so the per-entry bound must exceed
// that; maxNodeEntryBytes is set to 150 MiB to match the extractor's 200 MiB
// single-file limit with headroom.
const (
	maxNodeDownloadBytes = 200 << 20 // 200 MiB
	maxNodeEntryBytes    = 150 << 20 // 150 MiB per entry
)
