package pibundle

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// defaultCacheSubdir is the relative cache directory beneath the user cache
// root: <user-cache>/code-mirror-agent/runtime/pi/<archive-hash>/.
const defaultCacheSubdir = "code-mirror-agent/runtime/pi"

// AssetFilename returns the target-specific embedded asset filename for a
// release target (e.g. "darwin/arm64" -> "pi-runtime-darwin-arm64.zip"). The
// slash in the target is replaced with a hyphen so the result is a flat
// filename (no subdirectory). The builder writes to this name and the matching
// prod build embeds it.
func AssetFilename(target string) string {
	return "pi-runtime-" + strings.ReplaceAll(target, "/", "-") + ".zip"
}

// AssetPath returns the repository-relative path to the target-specific asset
// under the pibundle assets directory.
func AssetPath(target string) string {
	return filepath.Join("apps", "agent", "internal", "pibundle", "assets", AssetFilename(target))
}

// Available reports whether a runtime payload is available in this build. It
// returns false in non-prod builds and when the embedded payload is empty.
func Available() bool {
	_, err := embeddedPayload()
	return err == nil
}

// Resolve locates or extracts the bundled runtime for the current build target,
// returning the absolute paths to the extracted Node executable and bridge
// main.js. It uses the default user-cache root.
func Resolve() (nodePath, bridgePath string, err error) {
	return ResolveContext(context.Background(), runtime.GOOS+"/"+runtime.GOARCH, "")
}

// ResolveContext is like Resolve but honors ctx: a canceled or expired context
// aborts resolution/extraction promptly, cleans owned temp dirs, and returns
// ctx.Err() (mapped to extract_denied). The default cache root is used.
func ResolveContext(ctx context.Context, target, cacheRoot string) (nodePath, bridgePath string, err error) {
	payload, err := embeddedPayload()
	if err != nil {
		return "", "", err
	}
	if cacheRoot == "" {
		root, err := defaultCacheRoot()
		if err != nil {
			return "", "", errCat(ErrExtractDenied, "resolve cache root", err)
		}
		cacheRoot = root
	}
	return ResolvePayloadContext(ctx, payload, target, cacheRoot)
}

// ResolvePayload resolves an explicit payload for the given target and cache
// root, returning the absolute extracted Node and bridge paths. A nil or empty
// cacheRoot falls back to the default user-cache root.
//
// It is idempotent and safe for concurrent use: the content-addressed final
// directory is committed atomically via rename, and a concurrent winner is
// validated and reused. A corrupt completed directory is never deleted (another
// process may be using it); a diagnostic error is returned instead. A
// markerless/partial directory from a crashed process is left untouched
// (fail-closed); only owned temp dirs are cleaned.
func ResolvePayload(payload []byte, target, cacheRoot string) (nodePath, bridgePath string, err error) {
	return ResolvePayloadContext(context.Background(), payload, target, cacheRoot)
}

// ResolvePayloadContext is like ResolvePayload but honors ctx: a canceled or
// expired context aborts extraction promptly, cleans owned temp dirs, never
// commits a partial final directory, and returns ctx.Err() (mapped to
// extract_denied).
func ResolvePayloadContext(ctx context.Context, payload []byte, target, cacheRoot string) (nodePath, bridgePath string, err error) {
	if len(payload) == 0 {
		return "", "", errCat(ErrIntegrityMismatch, "empty payload", nil)
	}
	if cacheRoot == "" {
		root, err := defaultCacheRoot()
		if err != nil {
			return "", "", errCat(ErrExtractDenied, "resolve cache root", err)
		}
		cacheRoot = root
	}

	manifest, archiveHash, err := validateArchiveContext(ctx, payload, target)
	if err != nil {
		return "", "", err
	}

	finalDir := filepath.Join(cacheRoot, archiveHash)

	// Fast path: a complete, fully-valid cache is reused as-is. We revalidate
	// on every resolve (not just the marker) so tampering/corruption is
	// detected before launch. A canceled cache validation must never fall
	// through to extraction: map it to extract_denied and abort.
	np, bp, ok, cvErr := completedValidContext(ctx, finalDir, manifest)
	if cvErr != nil {
		return "", "", errCat(ErrExtractDenied, "cache validation canceled", cvErr)
	}
	if ok {
		return np, bp, nil
	}

	// Not complete (or corrupt). Extract atomically into a sibling temp dir,
	// then rename. If another process won the race, validate and reuse its dir.
	np, bp, err = extractAtomicContext(ctx, finalDir, manifest, payload)
	if err != nil {
		return "", "", err
	}
	return np, bp, nil
}

// defaultCacheRoot returns <user-cache>/code-mirror-agent/runtime/pi.
func defaultCacheRoot() (string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, defaultCacheSubdir), nil
}

// completedValidContext honors ctx and returns (node, bridge, ok, err): a
// missing marker or invalid cache yields ok=false
// with err nil; a canceled/deadline validation yields the ctx error with
// ok=false so the caller can map it to extract_denied.
func completedValidContext(ctx context.Context, finalDir string, manifest *Manifest) (nodePath, bridgePath string, ok bool, err error) {
	if !hasCompletionMarker(finalDir) {
		return "", "", false, nil
	}
	np, bp, verr := validateCompletedDirContext(ctx, finalDir, manifest)
	if verr != nil {
		// Distinguish a canceled validation from a genuinely invalid cache: a
		// canceled validation should not be treated as "corrupt and
		// re-extractable"; the caller maps it to extract_denied.
		if errors.Is(verr, context.Canceled) || errors.Is(verr, context.DeadlineExceeded) {
			return "", "", false, verr
		}
		return "", "", false, nil
	}
	return np, bp, true, nil
}

// hasCompletionMarker returns true only if the marker file exists.
func hasCompletionMarker(dir string) bool {
	info, err := os.Stat(filepath.Join(dir, markerName))
	if err != nil {
		return false
	}
	return !info.IsDir()
}

// dirPrefixes returns the set of directory prefixes required by the declared
// files, e.g. for "node/bin/node" it contains "node" and "node/bin". It uses
// archive/path semantics (forward slashes) so the result is host-independent:
// manifest paths are forward-slash relative (enforced by validateRelPath), and
// the walk rel is converted with filepath.ToSlash before comparison.
func dirPrefixes(manifest *Manifest) map[string]struct{} {
	prefixes := make(map[string]struct{}, len(manifest.Files))
	for _, fe := range manifest.Files {
		dir := path.Dir(fe.Path)
		for dir != "." && dir != "" {
			prefixes[dir] = struct{}{}
			dir = path.Dir(dir)
		}
	}
	return prefixes
}

// validateCompletedDirContext honors ctx, checking cancellation before each
// walk entry, while building the prefix/declared sets, and during each file
// hash read.
func validateCompletedDirContext(ctx context.Context, dir string, manifest *Manifest) (nodePath, bridgePath string, err error) {
	allowed := dirPrefixes(manifest)
	// Honor cancellation before/while building the declared set.
	if err := checkCtx(ctx); err != nil {
		return "", "", err
	}
	declared := make(map[string]*FileEntry, len(manifest.Files))
	for i := range manifest.Files {
		if err := checkCtx(ctx); err != nil {
			return "", "", err
		}
		declared[manifest.Files[i].Path] = &manifest.Files[i]
	}

	walkErr := filepath.Walk(dir, func(p string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		// Honor cancellation between entries.
		if cErr := checkCtx(ctx); cErr != nil {
			return &ctxError{err: cErr}
		}
		rel, relErr := filepath.Rel(dir, p)
		if relErr != nil {
			return relErr
		}
		rel = filepath.ToSlash(rel)
		if rel == "." {
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink in cache: %s", rel)
		}
		if rel == markerName {
			if info.IsDir() {
				return fmt.Errorf("marker %s is a directory", markerName)
			}
			return nil
		}
		if info.IsDir() {
			if _, ok := allowed[rel]; !ok {
				return fmt.Errorf("unexpected directory in cache: %s", rel)
			}
			return nil
		}
		exp, ok := declared[rel]
		if !ok {
			return fmt.Errorf("unexpected file in cache: %s", rel)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("non-regular cache entry: %s", rel)
		}
		if info.Size() != exp.Size {
			return fmt.Errorf("size mismatch for %s: %d != %d", rel, info.Size(), exp.Size)
		}
		if runtime.GOOS != "windows" {
			if info.Mode().Perm() != os.FileMode(exp.Mode).Perm() {
				return fmt.Errorf("mode mismatch for %s: %o != %o", rel, info.Mode().Perm(), os.FileMode(exp.Mode).Perm())
			}
		}
		hash, hErr := sha256FileContext(ctx, p)
		if hErr != nil {
			if cErr, ok := hErr.(*ctxError); ok {
				return cErr
			}
			return fmt.Errorf("hash %s: %w", rel, hErr)
		}
		if hash != exp.SHA256 {
			return fmt.Errorf("hash mismatch for %s", rel)
		}
		delete(declared, rel)
		return nil
	})
	if walkErr != nil {
		// Surface context errors distinctly so the caller can avoid treating a
		// canceled validation as a corrupt cache to re-extract.
		if cErr, ok := walkErr.(*ctxError); ok {
			return "", "", cErr.err
		}
		return "", "", errCat(ErrIntegrityMismatch, "completed cache invalid", walkErr)
	}
	if len(declared) > 0 {
		missing := make([]string, 0, len(declared))
		for p := range declared {
			missing = append(missing, p)
		}
		return "", "", errCatf(ErrIntegrityMismatch, nil, "completed cache missing files: %v", missing)
	}
	return filepath.Join(dir, filepath.FromSlash(manifest.NodePath)),
		filepath.Join(dir, filepath.FromSlash(manifest.BridgePath)), nil
}

// ctxError wraps a context error so callers can distinguish cancellation from
// a genuinely invalid cache.
type ctxError struct {
	err error
}

func (e *ctxError) Error() string { return e.err.Error() }

// extractAtomic extracts payload into finalDir atomically: it writes into a
// unique sibling temp directory, then renames it into place. finalDir is a
// content-addressed directory that is created ONLY by committing a complete
// temp dir (marker written last). It is never mutated or removed in place.
//
// On the commit rename:
//   - success: the committed dir is validated before returning.
//   - failure: if a concurrent extractor committed a valid winner, it is
//     reused (and our temp is cleaned). Otherwise we fail closed with
//     integrity_mismatch and never touch the existing finalDir — a
//     markerless or corrupt content-addressed dir is left for user/updater
//     recovery after Agent/child shutdown (ADR-0054).
//
// extractAtomicContext honors ctx.
func extractAtomicContext(ctx context.Context, finalDir string, manifest *Manifest, payload []byte) (nodePath, bridgePath string, err error) {
	boundary := filepath.Dir(finalDir)
	if err := mkdirSecure(boundary, boundary); err != nil {
		return "", "", err
	}

	tmp, err := mkdirTempSibling(finalDir, boundary)
	if err != nil {
		return "", "", err
	}
	// Our temp dir is always cleaned unless it is successfully committed into
	// finalDir (owned=false). A failed rename never transfers ownership.
	owned := true
	defer func() {
		if owned {
			_ = os.RemoveAll(tmp)
		}
	}()

	if err := extractToTempContext(ctx, tmp, boundary, manifest, payload); err != nil {
		return "", "", err
	}

	// Atomic commit.
	if err := checkCtx(ctx); err != nil {
		return "", "", errCat(ErrExtractDenied, "extraction canceled before commit", err)
	}
	if err := os.Rename(tmp, finalDir); err != nil {
		// finalDir already exists. A concurrent extractor may have committed a
		// valid winner; if so, reuse it (our temp stays owned and is cleaned).
		// A canceled winner validation must propagate as extract_denied, not
		// integrity_mismatch; only an invalid winner fails closed.
		np, bp, ok, cvErr := completedValidContext(ctx, finalDir, manifest)
		if cvErr != nil {
			return "", "", errCat(ErrExtractDenied, "concurrent winner validation canceled", cvErr)
		}
		if ok {
			return np, bp, nil
		}
		// No valid winner. Fail closed: never delete or replace an existing
		// content-addressed final dir (it may be in use). The loser temp is
		// cleaned by the defer.
		return "", "", errCatf(ErrIntegrityMismatch, err, "extraction target blocked: %s", finalDir)
	}
	// Committed our own extraction; validate before returning. A canceled
	// post-commit validation propagates as extract_denied; only a genuinely
	// invalid committed extraction fails closed as integrity_mismatch.
	np, bp, ok, cvErr := completedValidContext(ctx, finalDir, manifest)
	if cvErr != nil {
		return "", "", errCat(ErrExtractDenied, "post-commit validation canceled", cvErr)
	}
	if !ok {
		return "", "", errCat(ErrIntegrityMismatch, "committed extraction invalid", nil)
	}
	owned = false
	return np, bp, nil
}

// extractToTempContext honors ctx, checking per entry.
func extractToTempContext(ctx context.Context, tmp, boundary string, manifest *Manifest, payload []byte) error {
	r, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		return errCat(ErrIntegrityMismatch, "open archive for extraction", err)
	}
	byName := make(map[string]*zip.File, len(r.File))
	for i := range r.File {
		byName[r.File[i].Name] = r.File[i]
	}

	for _, fe := range manifest.Files {
		// Honor cancellation between entries so a large payload can be aborted
		// promptly without committing a partial extraction.
		if err := checkCtx(ctx); err != nil {
			return errCat(ErrExtractDenied, "extraction canceled", err)
		}
		zf, ok := byName[fe.Path]
		if !ok {
			return errCatf(ErrIntegrityMismatch, nil, "archive missing declared file %q", fe.Path)
		}
		if err := writeFileFromZipContext(ctx, tmp, boundary, manifest.NodePath, &fe, zf); err != nil {
			return err
		}
	}

	// Marker last so an observable finalDir is never partially populated.
	markerPath := filepath.Join(tmp, markerName)
	if err := os.WriteFile(markerPath, []byte(manifest.Target+"\n"), 0o400); err != nil {
		return errCat(ErrExtractDenied, "write completion marker", err)
	}
	return nil
}

// writeFileFromZipContext honors ctx, checking periodically during the
// streaming copy.
func writeFileFromZipContext(ctx context.Context, root, boundary, nodePath string, fe *FileEntry, zf *zip.File) error {
	target := filepath.Join(root, filepath.FromSlash(fe.Path))
	parent := filepath.Dir(target)
	if err := mkdirSecure(parent, boundary); err != nil {
		return err
	}

	// Write into a temp file in the same dir, then atomically rename into
	// place so a partial write is never observable as the final name.
	ftmp, err := os.CreateTemp(filepath.Dir(target), ".pibundle-*")
	if err != nil {
		return errCat(ErrExtractDenied, "create temp file for "+fe.Path, err)
	}
	tmpName := ftmp.Name()

	rc, err := zf.Open()
	if err != nil {
		ftmp.Close()
		os.Remove(tmpName)
		return errCat(ErrIntegrityMismatch, "open archive entry "+fe.Path, err)
	}

	// Stream the archive entry manually so source failures (decompression,
	// CRC, declared-size overrun) map to integrity_mismatch while destination
	// failures (write to disk) map to extract_denied. A zip entry is bounded by
	// its declared size, so a fixed buffer suffices. ctx is checked before each
	// read so cancellation is observed within one buffer of latency.
	h := sha256.New()
	buf := make([]byte, 32*1024)
	var written int64
	for {
		if err := checkCtx(ctx); err != nil {
			ftmp.Close()
			rc.Close()
			os.Remove(tmpName)
			return errCat(ErrExtractDenied, "extraction canceled while writing "+fe.Path, err)
		}
		n, rerr := rc.Read(buf)
		if n > 0 {
			h.Write(buf[:n])
			written += int64(n)
			if written > fe.Size {
				os.Remove(tmpName)
				return errCatf(ErrIntegrityMismatch, nil, "archive exceeds declared size for %s", fe.Path)
			}
			if _, werr := ftmp.Write(buf[:n]); werr != nil {
				ftmp.Close()
				rc.Close()
				os.Remove(tmpName)
				return errCat(ErrExtractDenied, "write "+fe.Path, werr)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			ftmp.Close()
			rc.Close()
			os.Remove(tmpName)
			return errCat(ErrIntegrityMismatch, "read archive entry "+fe.Path, rerr)
		}
	}
	if err := ftmp.Close(); err != nil {
		rc.Close()
		os.Remove(tmpName)
		return errCat(ErrExtractDenied, "close "+fe.Path, err)
	}
	rc.Close()
	if written != fe.Size {
		os.Remove(tmpName)
		return errCatf(ErrIntegrityMismatch, nil, "size mismatch for %s: %d != %d", fe.Path, written, fe.Size)
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != fe.SHA256 {
		os.Remove(tmpName)
		return errCatf(ErrIntegrityMismatch, nil, "hash mismatch for %s", fe.Path)
	}

	// Apply the declared read-only permission bits. The Node binary's execute
	// bit comes from the manifest. chmod failure on the Node executable is
	// mapped to a distinct category.
	perm := os.FileMode(fe.Mode & 0o7777)
	if err := os.Chmod(tmpName, perm); err != nil {
		os.Remove(tmpName)
		if fe.Path == nodePath {
			return errCat(ErrNodeExecutableDenied, "set mode for "+fe.Path, err)
		}
		return errCat(ErrExtractDenied, "set mode for "+fe.Path, err)
	}

	// Re-check the parent chain immediately before committing the file, so a
	// symlink planted after directory creation is detected (TOCTOU).
	if err := verifyParentChain(boundary, parent); err != nil {
		os.Remove(tmpName)
		return err
	}

	if err := os.Rename(tmpName, target); err != nil {
		os.Remove(tmpName)
		return errCat(ErrExtractDenied, "commit file "+fe.Path, err)
	}
	return nil
}
