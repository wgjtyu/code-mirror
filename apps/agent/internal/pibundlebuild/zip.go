package pibundlebuild

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"
)

// fixedZIPTime is the normalized timestamp applied to every entry so archives
// built from identical inputs are byte-identical regardless of the wall clock.
// zip timestamps are 2-second granular DOS timestamps.
var fixedZIPTime = time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)

// zipEntry is one file to write into the deterministic archive.
type zipEntry struct {
	// Name is the forward-slash relative path inside the archive.
	Name string
	// Mode is the Unix permission bits stored in the external attributes.
	Mode uint32
	// Data is the exact file contents.
	Data []byte
}

// WriteDeterministicZIP writes a byte-deterministic ZIP archive to w from the
// given entries. Determinism guarantees: entries sorted by name, all share one
// fixed timestamp, Deflate compression, and external attributes derived from
// each entry's Unix mode. Running twice on the same entries produces identical
// bytes.
func WriteDeterministicZIP(w io.Writer, entries []zipEntry) error {
	zw := zip.NewWriter(w)
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
	for _, e := range entries {
		if err := sanitizeEntryName(e.Name); err != nil {
			return err
		}
		hdr := &zip.FileHeader{
			Name:   e.Name,
			Method: zip.Deflate,
		}
		hdr.SetModTime(fixedZIPTime)
		// CreatorVersion 0x03 = Unix so external attrs are interpreted as a
		// Unix file mode. SetMode also records the mode for non-Unix readers.
		hdr.CreatorVersion = (hdr.CreatorVersion & 0xffff) | 0x0300
		hdr.ExternalAttrs = uint32(e.Mode&0o7777) << 16
		hdr.SetMode(os.FileMode(e.Mode & 0o7777))
		f, err := zw.CreateHeader(hdr)
		if err != nil {
			return fmt.Errorf("zip create %s: %w", e.Name, err)
		}
		if _, err := f.Write(e.Data); err != nil {
			return fmt.Errorf("zip write %s: %w", e.Name, err)
		}
	}
	return zw.Close()
}

// sanitizeEntryName rejects names that would be unsafe to extract, using
// forward-slash archive semantics (independent of the host OS). Mirrors the
// pibundle validator so builder output is always accepted.
func sanitizeEntryName(name string) error {
	if name == "" {
		return fmt.Errorf("empty archive entry name")
	}
	if strings.HasPrefix(name, "/") {
		return fmt.Errorf("absolute entry path: %q", name)
	}
	// Normalize via forward-slash cleaning and require the name to already be
	// in canonical form (no //, no ./, no trailing /, no ..).
	cleaned := strings.TrimPrefix(name, "./")
	for strings.Contains(cleaned, "//") {
		cleaned = strings.ReplaceAll(cleaned, "//", "/")
	}
	for strings.Contains(cleaned, "/./") {
		cleaned = strings.ReplaceAll(cleaned, "/./", "/")
	}
	cleaned = strings.TrimPrefix(cleaned, "./")
	if cleaned != name {
		return fmt.Errorf("entry path not normalized: %q", name)
	}
	if strings.HasSuffix(name, "/") {
		return fmt.Errorf("entry path has trailing slash: %q", name)
	}
	for _, part := range strings.Split(name, "/") {
		if part == "." || part == ".." || part == "" {
			return fmt.Errorf("invalid entry path component in %q", name)
		}
	}
	return nil
}

// osFileMode converts Unix permission bits to the os.FileMode used in the zip
// header. Only permission bits are set; no symlink/special bits.
func osFileMode(mode uint32) uint32 {
	return mode & 0o7777
}
