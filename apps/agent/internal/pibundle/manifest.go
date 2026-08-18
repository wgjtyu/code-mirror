package pibundle

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"strings"
)

const (
	// manifestVersion is the only accepted manifest schema version.
	manifestVersion = 1
	// expectedNodeVersion is the pinned upstream Node distribution version.
	expectedNodeVersion = "22.23.1"
	// expectedSDKVersion is the pinned Pi SDK version.
	expectedSDKVersion = "0.84.1"

	// manifestName is the required, top-level manifest entry in the archive.
	manifestName = "manifest.json"
	// markerName is the completion marker written last into an extraction dir.
	markerName = ".pibundle.complete"
)

// Bounds that limit archive size and reject zip bombs.
//
// maxFiles/maxArchiveEntries bound the real Pi runtime payload: the pinned
// Node 22.23.1 + pi-bridge 0.84.1 production tree contains ~19k files. The
// bound is set to 24k (with a +1 entry margin for the manifest) to give headroom
// for dependency growth while still rejecting pathological/zip-bomb archives.
const (
	// maxManifestBytes bounds the manifest JSON. With ~19k declared files the
	// manifest is ~4.3 MiB; 8 MiB gives headroom for longer paths/names.
	maxManifestBytes     = 8 << 20
	maxFiles             = 24000
	maxArchiveEntries    = maxFiles + 1
	maxSingleFileBytes   = 200 << 20 // 200 MiB per file
	maxTotalUncompressed = 1 << 30   // 1 GiB total
	maxEntryNameLen      = 256
)

// sha256HexRE matches a lowercase 64-hex-char SHA-256 digest.
var sha256HexRE = regexp.MustCompile(`^[0-9a-f]{64}$`)

// windowsReservedNames are device names reserved by Windows, with or without an
// extension (e.g. "con.txt"). Rejected on every platform so a payload that is
// built anywhere is safe to extract on a Windows target.
var windowsReservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {},
	"COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {},
	"LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

// Allowed file modes. To keep the extraction fail-closed and read-only, only
// two exact modes are permitted: non-Node payload files are pinned to 0444
// (owner-read only, no write, no special bits), and the Node executable is
// pinned to 0555 (owner-read + owner-execute). These are validated exactly
// against the declared manifest modes and re-verified on cache reuse.
const (
	nodeMode    = 0o555
	payloadMode = 0o444
)

// Manifest describes the payload contents for one release target. It is the
// single source of truth the extractor validates every file against.
type Manifest struct {
	Version     int         `json:"version"`
	Target      string      `json:"target"`
	NodeVersion string      `json:"nodeVersion"`
	SDKVersion  string      `json:"sdkVersion"`
	NodePath    string      `json:"nodePath"`
	BridgePath  string      `json:"bridgePath"`
	Files       []FileEntry `json:"files"`
}

// FileEntry declares one payload file: its normalized relative path, hex
// SHA-256 digest, uncompressed size, and Unix permission bits.
type FileEntry struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mode   uint32 `json:"mode"`
}

// validatePathChars enforces the printable-ASCII, control/colon/ADS-safe path
// rules that prevent filesystem alias collisions across supported targets.
func validatePathChars(name string) error {
	if name == "" {
		return fmt.Errorf("empty path")
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		// Restrict payload paths to printable ASCII. This rejects control
		// bytes, DEL, and non-ASCII (including UTF-8) so that distinct payload
		// paths can never collide via Unicode normalization on any target.
		if c < 0x20 || c > 0x7e {
			return fmt.Errorf("non-printable/non-ASCII byte in path: %q", name)
		}
		// Reject characters that are illegal in Windows filenames. Safe to
		// reject on every target (they are unused in POSIX paths) so a payload
		// built anywhere is safe on Windows. ':' also blocks Windows ADS
		// ("file:stream") and the legacy macOS ":" separator.
		switch c {
		case ':', '<', '>', '"', '|', '?', '*':
			return fmt.Errorf("forbidden path byte: %q", name)
		}
	}
	for _, comp := range strings.Split(name, "/") {
		if err := validatePathComponent(comp); err != nil {
			return err
		}
	}
	return nil
}

// validatePathComponent applies per-component rules that block Windows alias
// collisions (trailing dot/space, reserved device names) regardless of the
// current OS, so payloads built on any host are safe on Windows targets.
func validatePathComponent(comp string) error {
	if comp == "" {
		return fmt.Errorf("empty path component")
	}
	// Trailing spaces and dots are stripped by Windows, so "foo " and "foo."
	// collide with "foo".
	last := comp[len(comp)-1]
	if last == ' ' || last == '.' {
		return fmt.Errorf("path component ends with space or dot: %q", comp)
	}
	base := comp
	if idx := strings.IndexByte(comp, '.'); idx >= 0 {
		base = comp[:idx]
	}
	if _, ok := windowsReservedNames[strings.ToUpper(base)]; ok {
		return fmt.Errorf("path component is a Windows reserved device name: %q", comp)
	}
	return nil
}

// checkCtx returns ctx.Err() if ctx is canceled/expired, else nil.
func checkCtx(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	default:
		return nil
	}
}

// validateArchiveContext honors ctx: it opens the payload ZIP, validates the
// manifest and every entry against it, and returns the parsed manifest plus the
// archive's SHA-256 (used as the content-addressed cache key).
func validateArchiveContext(ctx context.Context, payload []byte, target string) (*Manifest, string, error) {
	if err := checkCtx(ctx); err != nil {
		return nil, "", errCat(ErrExtractDenied, "resolution canceled", err)
	}
	archiveHash, err := sha256ReaderContext(ctx, bytes.NewReader(payload))
	if err != nil {
		return nil, "", errCat(ErrExtractDenied, "resolution canceled while hashing payload", err)
	}

	r, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		return nil, archiveHash, errCat(ErrIntegrityMismatch, "open archive", err)
	}
	if len(r.File) > maxArchiveEntries {
		return nil, archiveHash, errCatf(ErrHardeningRejected, nil, "too many archive entries (%d)", len(r.File))
	}

	var manifestEntry *zip.File
	archivePaths := make(map[string]*zip.File, len(r.File))
	seenNames := make(map[string]struct{}, len(r.File))
	var totalUncompressed int64
	for _, f := range r.File {
		// Honor cancellation between entries.
		if err := checkCtx(ctx); err != nil {
			return nil, archiveHash, errCat(ErrExtractDenied, "archive validation canceled", err)
		}
		name := f.Name
		if err := checkEntryName(name, seenNames); err != nil {
			return nil, archiveHash, err
		}
		// Reject directory entries: the extractor creates directories itself.
		if strings.HasSuffix(name, "/") {
			return nil, archiveHash, errCatf(ErrHardeningRejected, nil, "directory entry in archive: %q", name)
		}
		mode := f.FileInfo().Mode()
		if mode&os.ModeType != 0 {
			return nil, archiveHash, errCatf(ErrHardeningRejected, nil, "non-regular entry in archive: %q", name)
		}
		size := int64(f.UncompressedSize64)
		if size < 0 || size > maxSingleFileBytes {
			return nil, archiveHash, errCatf(ErrHardeningRejected, nil, "entry too large: %q", name)
		}
		totalUncompressed += size
		if totalUncompressed > maxTotalUncompressed {
			return nil, archiveHash, errCat(ErrHardeningRejected, "archive uncompressed size exceeds limit", nil)
		}
		if name == manifestName {
			if manifestEntry != nil {
				return nil, archiveHash, errCat(ErrIntegrityMismatch, "duplicate manifest entry", nil)
			}
			manifestEntry = f
		}
		archivePaths[name] = f
	}
	if manifestEntry == nil {
		return nil, archiveHash, errCat(ErrIntegrityMismatch, "missing manifest entry", nil)
	}

	m, err := decodeManifest(manifestEntry)
	if err != nil {
		return nil, archiveHash, err
	}
	// Honor cancellation between manifest decode and validation.
	if err := checkCtx(ctx); err != nil {
		return nil, archiveHash, errCat(ErrExtractDenied, "archive validation canceled after manifest decode", err)
	}
	if err := validateManifestContext(ctx, m, target); err != nil {
		return nil, archiveHash, err
	}

	// Cross-check archive entries against declared files: bijection required.
	// Build the declared set once (not per-iteration) so validation is linear.
	declared := declaredPathLookupContext(ctx, m)
	// Honor cancellation after building the declared set, before cross-checks.
	if err := checkCtx(ctx); err != nil {
		return nil, archiveHash, errCat(ErrExtractDenied, "archive validation canceled during cross-check", err)
	}
	for name := range archivePaths {
		if err := checkCtx(ctx); err != nil {
			return nil, archiveHash, errCat(ErrExtractDenied, "archive validation canceled during cross-check", err)
		}
		if name == manifestName {
			continue
		}
		if _, ok := declared[name]; !ok {
			return nil, archiveHash, errCatf(ErrIntegrityMismatch, nil, "undeclared file in archive: %q", name)
		}
	}
	for _, fe := range m.Files {
		if err := checkCtx(ctx); err != nil {
			return nil, archiveHash, errCat(ErrExtractDenied, "archive validation canceled during cross-check", err)
		}
		if _, ok := archivePaths[fe.Path]; !ok {
			return nil, archiveHash, errCatf(ErrIntegrityMismatch, nil, "declared file missing from archive: %q", fe.Path)
		}
	}

	return m, archiveHash, nil
}

// checkEntryName rejects names that are unsafe to extract: too long, absolute,
// containing a volume, traversal, backslash ambiguity, or alias-collision
// characters. It also rejects duplicate non-manifest entry names.
func checkEntryName(name string, seen map[string]struct{}) error {
	if name == "" {
		return errCat(ErrHardeningRejected, "empty entry name", nil)
	}
	if len(name) > maxEntryNameLen {
		return errCatf(ErrHardeningRejected, nil, "entry name too long: %q", name)
	}
	if name == manifestName {
		// The manifest is validated separately; allow the exact top-level name.
		return nil
	}
	if path.IsAbs(name) || strings.HasPrefix(name, "/") {
		return errCatf(ErrHardeningRejected, nil, "absolute entry path: %q", name)
	}
	if vol := pathVolume(name); vol != "" {
		return errCatf(ErrHardeningRejected, nil, "entry path has volume: %q", name)
	}
	if strings.Contains(name, "\\") {
		return errCatf(ErrHardeningRejected, nil, "entry path contains backslash: %q", name)
	}
	cleaned := path.Clean(name)
	if cleaned != name {
		return errCatf(ErrHardeningRejected, nil, "entry path not normalized: %q", name)
	}
	if cleaned == ".." || strings.HasPrefix(cleaned, ".."+"/") {
		return errCatf(ErrHardeningRejected, nil, "entry path traverses parent: %q", name)
	}
	if err := validatePathChars(name); err != nil {
		return errCat(ErrHardeningRejected, "entry path chars", err)
	}
	if _, dup := seen[name]; dup {
		return errCatf(ErrIntegrityMismatch, nil, "duplicate archive entry: %q", name)
	}
	seen[name] = struct{}{}
	return nil
}

// pathVolume returns the leading volume of name, if any. It handles both
// "C:" style drive letters and "//server" UNC-ish prefixes without importing
// filepath (which would treat "/" as absolute on Unix).
func pathVolume(name string) string {
	if len(name) >= 2 && name[1] == ':' {
		return name[:2]
	}
	if strings.HasPrefix(name, "//") {
		return name
	}
	return ""
}

// decodeManifest reads and strictly decodes the manifest JSON from an entry.
func decodeManifest(f *zip.File) (*Manifest, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, errCat(ErrIntegrityMismatch, "open manifest", err)
	}
	defer rc.Close()
	lr := io.LimitReader(rc, maxManifestBytes+1)
	data, err := io.ReadAll(lr)
	if err != nil {
		return nil, errCat(ErrIntegrityMismatch, "read manifest", err)
	}
	if len(data) > maxManifestBytes {
		return nil, errCat(ErrIntegrityMismatch, "manifest exceeds size limit", nil)
	}
	var m Manifest
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return nil, errCat(ErrIntegrityMismatch, "decode manifest", err)
	}
	// Reject trailing data after the JSON value.
	if dec.More() {
		return nil, errCat(ErrIntegrityMismatch, "trailing data in manifest", nil)
	}
	return &m, nil
}

// validateManifestContext honors ctx, checking cancellation between entries so
// a large manifest can be aborted promptly.
func validateManifestContext(ctx context.Context, m *Manifest, target string) error {
	if m.Version != manifestVersion {
		return errCatf(ErrIntegrityMismatch, nil, "unsupported manifest version %d", m.Version)
	}
	if m.Target != target {
		return errCatf(ErrIntegrityMismatch, nil, "target mismatch: manifest %q != runtime %q", m.Target, target)
	}
	if m.NodeVersion != expectedNodeVersion {
		return errCatf(ErrIntegrityMismatch, nil, "node version mismatch: %q", m.NodeVersion)
	}
	if m.SDKVersion != expectedSDKVersion {
		return errCatf(ErrIntegrityMismatch, nil, "sdk version mismatch: %q", m.SDKVersion)
	}
	if err := validateRelPath(m.NodePath); err != nil {
		return errCat(ErrIntegrityMismatch, "invalid nodePath", err)
	}
	if err := validateRelPath(m.BridgePath); err != nil {
		return errCat(ErrIntegrityMismatch, "invalid bridgePath", err)
	}
	if len(m.Files) == 0 {
		return errCat(ErrIntegrityMismatch, "manifest declares no files", nil)
	}
	if len(m.Files) > maxFiles {
		return errCatf(ErrHardeningRejected, nil, "too many declared files (%d)", len(m.Files))
	}
	seen := make(map[string]struct{}, len(m.Files))
	prev := ""
	for i, fe := range m.Files {
		// Honor cancellation between declared-file checks.
		if err := checkCtx(ctx); err != nil {
			return errCat(ErrExtractDenied, "manifest validation canceled", err)
		}
		if err := validateRelPath(fe.Path); err != nil {
			return errCatf(ErrIntegrityMismatch, nil, "invalid file path %q", fe.Path)
		}
		if fe.Path == manifestName {
			return errCatf(ErrIntegrityMismatch, nil, "manifest must not be declared as a payload file: %q", fe.Path)
		}
		if !sha256HexRE.MatchString(fe.SHA256) {
			return errCatf(ErrIntegrityMismatch, nil, "invalid sha256 for %q", fe.Path)
		}
		if fe.Size < 0 {
			return errCatf(ErrIntegrityMismatch, nil, "negative size for %q", fe.Path)
		}
		if err := validateFileMode(fe.Mode, fe.Path == m.NodePath); err != nil {
			return errCatf(ErrIntegrityMismatch, nil, "invalid mode for %q: %v", fe.Path, err)
		}
		if i > 0 && fe.Path <= prev {
			return errCat(ErrIntegrityMismatch, "files not sorted by path (or duplicate)", nil)
		}
		prev = fe.Path
		if _, dup := seen[fe.Path]; dup {
			return errCatf(ErrIntegrityMismatch, nil, "duplicate file path: %q", fe.Path)
		}
		seen[fe.Path] = struct{}{}
	}
	if _, ok := seen[m.NodePath]; !ok {
		return errCatf(ErrIntegrityMismatch, nil, "nodePath %q not declared in files", m.NodePath)
	}
	if _, ok := seen[m.BridgePath]; !ok {
		return errCatf(ErrIntegrityMismatch, nil, "bridgePath %q not declared in files", m.BridgePath)
	}
	// Reject case-fold alias collisions: distinct declared paths must not map to
	// the same filesystem entry on case-insensitive targets (Windows and default
	// macOS). We compare upper-cased forms; payload paths are ASCII-only here.
	folded := make(map[string]string, len(m.Files))
	for _, fe := range m.Files {
		// Honor cancellation between case-fold checks.
		if err := checkCtx(ctx); err != nil {
			return errCat(ErrExtractDenied, "manifest validation canceled", err)
		}
		key := strings.ToUpper(fe.Path)
		if other, ok := folded[key]; ok {
			return errCatf(ErrIntegrityMismatch, nil, "case-insensitive path collision: %q and %q", fe.Path, other)
		}
		folded[key] = fe.Path
	}
	return nil
}

// validateFileMode enforces exact safe modes: the Node executable must be
// exactly 0555 and every other payload file exactly 0444. This pins the
// extraction to read-only (Node also executable) with no write or special
// bits, and makes cache-reuse mode verification exact.
func validateFileMode(mode uint32, isNode bool) error {
	if isNode {
		if mode != nodeMode {
			return fmt.Errorf("node executable mode 0%o not permitted; require 0%o", mode, nodeMode)
		}
		return nil
	}
	if mode != payloadMode {
		return fmt.Errorf("payload file mode 0%o not permitted; require 0%o", mode, payloadMode)
	}
	return nil
}

// declaredPathLookupContext honors ctx, checking cancellation while the set is
// built.
func declaredPathLookupContext(ctx context.Context, m *Manifest) map[string]struct{} {
	seen := make(map[string]struct{}, len(m.Files))
	for _, fe := range m.Files {
		// Honor cancellation while building the declared set.
		if err := checkCtx(ctx); err != nil {
			return seen
		}
		seen[fe.Path] = struct{}{}
	}
	return seen
}

// validateRelPath ensures p is a safe, normalized, relative, forward-slash path
// with alias-safe characters.
func validateRelPath(p string) error {
	if p == "" {
		return fmt.Errorf("empty path")
	}
	if path.IsAbs(p) || strings.HasPrefix(p, "/") {
		return fmt.Errorf("absolute path: %q", p)
	}
	if vol := pathVolume(p); vol != "" {
		return fmt.Errorf("path has volume: %q", p)
	}
	if strings.Contains(p, "\\") {
		return fmt.Errorf("path contains backslash: %q", p)
	}
	cleaned := path.Clean(p)
	if cleaned != p {
		return fmt.Errorf("path not normalized: %q", p)
	}
	if cleaned == ".." || strings.HasPrefix(cleaned, ".."+"/") {
		return fmt.Errorf("path traverses parent: %q", p)
	}
	if err := validatePathChars(p); err != nil {
		return err
	}
	return nil
}
