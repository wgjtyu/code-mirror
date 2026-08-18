package pibundle

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// mkdirSecure creates dir (and its parents) with restrictive permissions, but
// does not fail if the directory already exists. Every existing ancestor from
// dir down to boundary is Lstat-validated to be a real directory: a symlink or
// non-directory component is rejected as a hardening failure, preventing
// traversal into an attacker-controlled location beneath boundary.
//
// boundary is the trusted root of the extraction/cache tree (the cache root).
// Ancestors at and above boundary are the user's cache hierarchy, which we do
// not control and therefore create plainly without symlink validation. Only the
// subtree at and below boundary is validated, because that subtree is created by
// us and must remain free of attacker-planted symlinks.
func mkdirSecure(dir, boundary string) error {
	if dir == "" {
		return errCat(ErrExtractDenied, "empty directory path", nil)
	}
	info, err := os.Lstat(dir)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return errCatf(ErrHardeningRejected, nil, "symlink in path: %s", dir)
		}
		if !info.IsDir() {
			return errCatf(ErrExtractDenied, nil, "path exists and is not a directory: %s", dir)
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return errCat(ErrExtractDenied, "stat "+dir, err)
	}
	// Absent: create the parent first. Below the boundary we recurse (which
	// validates each ancestor); at/above the boundary we create the remaining
	// user-cache ancestry plainly.
	if dir != boundary {
		if err := mkdirSecure(filepath.Dir(dir), boundary); err != nil {
			return err
		}
	} else if parent := filepath.Dir(dir); parent != dir {
		if err := os.MkdirAll(parent, 0o700); err != nil {
			return errCat(ErrExtractDenied, "create cache ancestry "+parent, err)
		}
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		if isExistError(err) {
			// Re-check under lock-free conditions: a concurrent creator may have
			// won; verify it is a real directory.
			if info, statErr := os.Lstat(dir); statErr == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
				return nil
			}
		}
		return errCat(ErrExtractDenied, "create directory "+dir, err)
	}
	return nil
}

// mkdirTempSibling creates a new, uniquely named temporary directory as a
// sibling of target (same parent) so that a later os.Rename is atomic on the
// same filesystem. The returned directory has mode 0700. boundary is passed to
// mkdirSecure for ancestor validation.
func mkdirTempSibling(target, boundary string) (string, error) {
	parent := filepath.Dir(target)
	if err := mkdirSecure(parent, boundary); err != nil {
		return "", err
	}
	for i := 0; i < 64; i++ {
		name := ".pibundle-" + randHex(8)
		tmp := filepath.Join(parent, name)
		if err := os.Mkdir(tmp, 0o700); err != nil {
			if isExistError(err) {
				continue
			}
			return "", errCat(ErrExtractDenied, "create temp dir", err)
		}
		return tmp, nil
	}
	return "", errCat(ErrExtractDenied, "failed to allocate unique temp dir", nil)
}

// parentIsRealDir verifies that dir is a real directory and not a symlink. It
// is used immediately before the final file rename to close the window between
// directory creation and file commitment (TOCTOU mitigation).
func parentIsRealDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return errCat(ErrExtractDenied, "stat parent "+dir, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errCatf(ErrHardeningRejected, nil, "symlink in extract path: %s", dir)
	}
	if !info.IsDir() {
		return errCatf(ErrHardeningRejected, nil, "non-directory in extract path: %s", dir)
	}
	return nil
}

// verifyParentChain confirms that dir is contained within boundary and that
// every path component between them is a real directory (no symlink traversal).
func verifyParentChain(boundary, dir string) error {
	absRoot, err := filepath.Abs(boundary)
	if err != nil {
		return errCat(ErrExtractDenied, "resolve boundary", err)
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return errCat(ErrExtractDenied, "resolve dir", err)
	}
	if absDir != absRoot && !strings.HasPrefix(absDir, absRoot+string(filepath.Separator)) {
		return errCatf(ErrHardeningRejected, nil, "path escapes extract root: %s", dir)
	}
	rel, err := filepath.Rel(absRoot, absDir)
	if err != nil {
		return errCat(ErrExtractDenied, "rel path", err)
	}
	cur := absRoot
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		if err := parentIsRealDir(cur); err != nil {
			return err
		}
	}
	return nil
}

// sha256ReaderContext returns the hex SHA-256 of the data read from r, checking
// ctx before each fixed-size chunk read so cancellation is observed within one
// buffer of latency. The hash is byte-identical to sha256.Sum256 over the same
// bytes; context errors are returned directly so errors.Is matches.
func sha256ReaderContext(ctx context.Context, r io.Reader) (string, error) {
	h := sha256.New()
	buf := make([]byte, 32*1024)
	for {
		if err := checkCtx(ctx); err != nil {
			return "", err
		}
		n, rerr := r.Read(buf)
		if n > 0 {
			h.Write(buf[:n])
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return "", rerr
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// sha256FileContext honors ctx, checking between chunks so cancellation during
// a large file hash is observed promptly.
func sha256FileContext(ctx context.Context, path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return sha256ReaderContext(ctx, f)
}

// randHex returns n random bytes as a hex string.
func randHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		// Fall back to a weak but unique-enough value rather than panicking.
		copy(b, []byte(fmt.Sprintf("%d", os.Getpid())))
	}
	return hex.EncodeToString(b)
}
