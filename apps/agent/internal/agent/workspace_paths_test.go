package agent

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPiWorkspaceRootsValid(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	nested := filepath.Join(dir, "work")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	want, err := filepath.EvalSymlinks(nested)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{nested})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(roots) != 1 || roots[0] != want {
		t.Fatalf("roots = %v, want [%q]", roots, want)
	}
}

func TestPiWorkspaceRootsRejectsFile(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file.txt")
	if err := os.WriteFile(file, []byte("data"), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}
	if _, err := PiWorkspaceRoots([]string{file}); err == nil {
		t.Fatal("expected error for file root")
	}
}

func TestPiWorkspaceRootsRejectsMissing(t *testing.T) {
	if _, err := PiWorkspaceRoots([]string{"/nonexistent/path/that/does/not/exist"}); err == nil {
		t.Fatal("expected error for missing root")
	}
}

func TestPiWorkspaceRootsRejectsEmpty(t *testing.T) {
	if _, err := PiWorkspaceRoots([]string{""}); err == nil {
		t.Fatal("expected error for empty root")
	}
}

func TestPiWorkspaceRootsRejectsRelative(t *testing.T) {
	if _, err := PiWorkspaceRoots([]string{"relative/path"}); err == nil {
		t.Fatal("expected error for relative root")
	}
}

func TestPiWorkspaceRootsDedupes(t *testing.T) {
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{work, work})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(roots) != 1 {
		t.Fatalf("expected deduped roots, got %v", roots)
	}
}

func TestPiIsPathUnderRoots(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	project := filepath.Join(work, "project")
	nested := filepath.Join(project, "sub", "dir")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{work})
	if err != nil {
		t.Fatalf("roots: %v", err)
	}
	if !PiIsPathUnderRoots(project, roots) {
		t.Fatal("project should be under root")
	}
	if !PiIsPathUnderRoots(nested, roots) {
		t.Fatal("nested should be under root")
	}
	if !PiIsPathUnderRoots(work, roots) {
		t.Fatal("root itself should be under root")
	}
	outside := filepath.Join(dir, "other")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	if PiIsPathUnderRoots(outside, roots) {
		t.Fatal("outside must not be under root")
	}
}

func TestPiIsPathUnderRootsRejectsSymlinkEscape(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	outside := filepath.Join(dir, "outside")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir work: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	escapeLink := filepath.Join(work, "escape")
	if err := os.Symlink(outside, escapeLink); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{work})
	if err != nil {
		t.Fatalf("roots: %v", err)
	}
	if PiIsPathUnderRoots(escapeLink, roots) {
		t.Fatal("symlink escape must be rejected")
	}
}

func TestPiIsPathUnderRootsRejectsEmptyAndRelative(t *testing.T) {
	roots := []string{"/tmp"}
	if PiIsPathUnderRoots("", roots) {
		t.Fatal("empty candidate must be rejected")
	}
	if PiIsPathUnderRoots("relative/path", roots) {
		t.Fatal("relative candidate must be rejected")
	}
}

func TestPiIsPathUnderRootsEmptyRootsRejectsAll(t *testing.T) {
	if PiIsPathUnderRoots("/tmp", nil) {
		t.Fatal("nil roots must reject all")
	}
	if PiIsPathUnderRoots("/tmp", []string{}) {
		t.Fatal("empty roots must reject all")
	}
}

func TestPiWorkspaceRootsPreservesTrailingSlashLexical(t *testing.T) {
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	withSlash := work + string(os.PathSeparator)
	roots, err := PiWorkspaceRoots([]string{withSlash})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(roots) != 1 {
		t.Fatalf("roots = %v", roots)
	}
	// roots are canonicalized; compare against the resolved parent so the
	// HasPrefix assertion holds even when the temp dir resolves across a
	// symlink (e.g. /var -> /private/var on macOS).
	resolvedDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	if roots[0] != resolvedDir && !strings.HasPrefix(roots[0], resolvedDir+string(os.PathSeparator)) {
		t.Fatalf("roots[0] = %q should be under %q", roots[0], resolvedDir)
	}
}

func TestPiWorkspaceRootsRejectsWhitespaceOnly(t *testing.T) {
	if _, err := PiWorkspaceRoots([]string{"   "}); err == nil {
		t.Fatal("expected error for whitespace-only root")
	}
	if _, err := PiWorkspaceRoots([]string{"\t\n"}); err == nil {
		t.Fatal("expected error for tab/newline root")
	}
}

func TestPiWorkspaceRootsRejectsFilesystemRoot(t *testing.T) {
	if _, err := PiWorkspaceRoots([]string{"/"}); err == nil {
		t.Fatal("expected error for filesystem root")
	}
}

// TestPiWorkspaceRootsRejectsNativeRoots verifies item 7: configured workspace
// roots must reject native filesystem roots — the POSIX root, Windows drive
// roots, and UNC share roots — not only "/". protocol.IsNativeFilesystemRoot
// is host-appropriate; on non-Windows the drive/UNC branches never trigger, so
// those cases are exercised directly via the protocol helper in their own test.
func TestPiWorkspaceRootsRejectsNativeRoots(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("drive/UNC root shapes are rejected via protocol.IsNativeFilesystemRoot on windows")
	}
	// On non-Windows the POSIX root is the only native root that arises.
	if _, err := PiWorkspaceRoots([]string{"/"}); err == nil {
		t.Fatal("expected error for filesystem root")
	}
	// A normal absolute path is accepted.
	dir := t.TempDir()
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		dir = resolved
	}
	if _, err := PiWorkspaceRoots([]string{dir}); err != nil {
		t.Fatalf("unexpected error for valid root: %v", err)
	}
}

func TestPiWorkspaceRootsRejectsSiblingDotsFoo(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	// Create a sibling directory that starts with ..
	sibling := filepath.Join(dir, "..evil")
	if err := os.MkdirAll(sibling, 0o755); err != nil {
		t.Fatalf("mkdir sibling: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{work})
	if err != nil {
		t.Fatalf("roots: %v", err)
	}
	// ..evil should NOT be under work
	if PiIsPathUnderRoots(sibling, roots) {
		t.Fatal("sibling ..evil must not be under root")
	}
}

func TestPiIsPathUnderRootsRejectsNonDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	file := filepath.Join(work, "file.txt")
	if err := os.WriteFile(file, []byte("data"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{work})
	if err != nil {
		t.Fatalf("roots: %v", err)
	}
	if PiIsPathUnderRoots(file, roots) {
		t.Fatal("file (non-directory) must not be under root")
	}
}

func TestPiIsPathUnderRootsRejectsDotDot(t *testing.T) {
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{work})
	if err != nil {
		t.Fatalf("roots: %v", err)
	}
	if PiIsPathUnderRoots(filepath.Join(work, "..", "etc", "passwd"), roots) {
		t.Fatal(".. escape must be rejected")
	}
}

// TestPiWorkspaceRootsSymlinkRetargetCannotExpandAuthority verifies that once a
// configured root is canonicalized to its resolved target, retargeting the
// original symlink elsewhere cannot expand authority: the resolved target is
// what gets stored as the root, so the symlink's new target is irrelevant.
func TestPiWorkspaceRootsSymlinkRetargetCannotExpandAuthority(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	realRoot := filepath.Join(dir, "real")
	outside := filepath.Join(dir, "outside")
	if err := os.MkdirAll(realRoot, 0o755); err != nil {
		t.Fatalf("mkdir real: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	resolvedRoot, err := filepath.EvalSymlinks(realRoot)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(realRoot, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	roots, err := PiWorkspaceRoots([]string{link})
	if err != nil {
		t.Fatalf("roots: %v", err)
	}
	// The configured symlink must resolve to its real target.
	if len(roots) != 1 || roots[0] != resolvedRoot {
		t.Fatalf("roots = %v, want [%q]", roots, resolvedRoot)
	}
	// Retarget the symlink to an outside directory.
	if err := os.Remove(link); err != nil {
		t.Fatalf("remove link: %v", err)
	}
	if err := os.Symlink(outside, link); err != nil {
		t.Fatalf("retarget symlink: %v", err)
	}
	// The retargeted symlink must not expand authority: its new target is not
	// the canonical root that was stored.
	if PiIsPathUnderRoots(link, roots) {
		t.Fatal("retargeted symlink must not be under the canonical root")
	}
	// A path under the original (still canonical) root remains valid.
	nested := filepath.Join(resolvedRoot, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	if !PiIsPathUnderRoots(nested, roots) {
		t.Fatal("path under canonical root must remain valid")
	}
}

// TestCanonicalizeContainedResolvesCandidate verifies the helper returns the
// canonical candidate path only when it is contained in canonical roots.
func TestCanonicalizeContainedResolvesCandidate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	realRoot := filepath.Join(dir, "real")
	if err := os.MkdirAll(realRoot, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	resolvedRoot, err := filepath.EvalSymlinks(realRoot)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(realRoot, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	// Candidate is expressed via the symlink but containment is checked against
	// canonical roots, so it resolves to the real target.
	canonical, ok := canonicalizeContained(link, []string{resolvedRoot})
	if !ok || canonical != resolvedRoot {
		t.Fatalf("canonicalizeContained = (%q, %v), want (%q, true)", canonical, ok, resolvedRoot)
	}
}
