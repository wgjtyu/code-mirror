package agent

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"code-mirror/packages/protocol"
)

// PiWorkspaceRoots validates configured workspace roots and returns their
// symlink-resolved canonical absolute directory paths. Returning the resolved
// path (not the lexical alias) means a configured symlink cannot later expand
// authority by being retargeted: authority is bound to the resolved target.
func PiWorkspaceRoots(roots []string) ([]string, error) {
	seen := make(map[string]struct{})
	result := make([]string, 0, len(roots))
	for _, raw := range roots {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return nil, fmt.Errorf("pi workspace root is empty")
		}
		clean := filepath.Clean(trimmed)
		if !filepath.IsAbs(clean) {
			return nil, fmt.Errorf("pi workspace root must be absolute: %q", raw)
		}
		if clean == "/" {
			return nil, fmt.Errorf("pi workspace root cannot be filesystem root")
		}
		// Reject native filesystem roots (Windows drive roots, UNC share roots)
		// in addition to the POSIX root. protocol.IsNativeFilesystemRoot is
		// host-appropriate: drive/UNC roots only arise on Windows, the POSIX
		// root is universal (item 7).
		if protocol.IsNativeFilesystemRoot(clean) {
			return nil, fmt.Errorf("pi workspace root cannot be a native filesystem root: %q", raw)
		}
		resolved, err := filepath.EvalSymlinks(clean)
		if err != nil {
			return nil, fmt.Errorf("pi workspace root does not exist: %q: %w", raw, err)
		}
		info, err := os.Stat(resolved)
		if err != nil {
			return nil, fmt.Errorf("pi workspace root not accessible: %q: %w", raw, err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("pi workspace root is not a directory: %q", raw)
		}
		resolved = filepath.Clean(resolved)
		if _, dup := seen[resolved]; dup {
			continue
		}
		seen[resolved] = struct{}{}
		result = append(result, resolved)
	}
	return result, nil
}

// canonicalizeContained resolves candidate to its canonical path and reports
// whether it is contained in one of the already-canonical roots. The returned
// path is the resolved candidate when contained, and "" otherwise. Containment
// requires the resolved candidate to be an existing directory equal to or nested
// under a canonical root; symlink escapes are rejected because both sides are
// resolved before comparison.
func canonicalizeContained(candidate string, canonicalRoots []string) (string, bool) {
	if candidate == "" || !filepath.IsAbs(candidate) {
		return "", false
	}
	clean := filepath.Clean(candidate)
	resolved, err := filepath.EvalSymlinks(clean)
	if err != nil {
		return "", false
	}
	resolved = filepath.Clean(resolved)
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return "", false
	}
	for _, root := range canonicalRoots {
		if resolved == root {
			return resolved, true
		}
		rel, err := filepath.Rel(root, resolved)
		if err != nil {
			continue
		}
		if rel == "." {
			return resolved, true
		}
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || strings.HasPrefix(rel, "..") {
			continue
		}
		return resolved, true
	}
	return "", false
}

// PiIsPathUnderRoots reports whether candidate is contained in roots. Both the
// candidate and the roots are resolved to canonical paths before containment is
// checked, so a candidate that escapes its root via a symlink is rejected.
func PiIsPathUnderRoots(candidate string, roots []string) bool {
	canonicalRoots, err := PiWorkspaceRoots(roots)
	if err != nil {
		return false
	}
	_, ok := canonicalizeContained(candidate, canonicalRoots)
	return ok
}
