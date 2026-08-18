package updater

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// TestStartReplacementSpawnsAndDoesNotExit verifies StartReplacement spawns the
// updater (via the injectable spawnUpdater seam) and returns without calling
// os.Exit. A real os.Exit would terminate the test binary, so the test passing
// is itself the proof.
func TestStartReplacementSpawnsAndDoesNotExit(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatalf("executable: %v", err)
	}
	// newPath must exist for the migration flow; use self as a stand-in.
	newPath := self

	called := false
	var gotUpdaterPath, gotSelf, gotNewPath string
	var gotPid int
	spawnUpdater = func(updaterPath, self, newPath string, pid int) error {
		called = true
		gotUpdaterPath = updaterPath
		gotSelf = self
		gotNewPath = newPath
		gotPid = pid
		return nil
	}
	defer func() { spawnUpdater = nil }()

	if err := StartReplacement(newPath); err != nil {
		t.Fatalf("StartReplacement: %v", err)
	}
	if !called {
		t.Fatal("spawnUpdater was not called")
	}
	if gotSelf != self || gotNewPath != newPath {
		t.Fatalf("spawnUpdater args wrong: self=%q newPath=%q", gotSelf, gotNewPath)
	}
	if gotPid != os.Getpid() {
		t.Fatalf("spawnUpdater pid = %d, want %d", gotPid, os.Getpid())
	}
	if filepath.Base(gotUpdaterPath) != updaterName() {
		t.Fatalf("updater path base = %q, want %q", filepath.Base(gotUpdaterPath), updaterName())
	}
}

// TestStartReplacementReturnsSpawnError verifies a spawn failure is returned to
// the caller (and never hidden by an exit).
func TestStartReplacementReturnsSpawnError(t *testing.T) {
	spawnUpdater = func(updaterPath, self, newPath string, pid int) error {
		return os.ErrPermission
	}
	defer func() { spawnUpdater = nil }()

	err := StartReplacement(os.Args[0])
	if err == nil {
		t.Fatal("expected spawn error to be returned")
	}
}

// TestStartReplacementContract verifies the core return contract: when
// spawnUpdater succeeds, StartReplacement returns nil (spawning the updater and
// returning control to the caller for graceful shutdown); when spawnUpdater
// fails, the error is returned and no exit occurs.
func TestStartReplacementContract(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatalf("executable: %v", err)
	}

	// Success path: returns nil, does not exit.
	spawnUpdater = func(updaterPath, s, newPath string, pid int) error {
		return nil
	}
	defer func() { spawnUpdater = nil }()
	if err := StartReplacement(self); err != nil {
		t.Fatalf("expected nil on successful spawn, got %v", err)
	}

	// Failure path: returns the error.
	spawnUpdater = func(updaterPath, s, newPath string, pid int) error {
		return os.ErrNotExist
	}
	if err := StartReplacement(self); err == nil {
		t.Fatal("expected error when spawn fails")
	}
}

func TestUpdaterName(t *testing.T) {
	if runtime.GOOS == "windows" {
		if updaterName() != "code-mirror-agent-updater.exe" {
			t.Fatalf("windows updater name = %q", updaterName())
		}
	} else if updaterName() != "code-mirror-agent-updater" {
		t.Fatalf("updater name = %q", updaterName())
	}
}

// TestProcessExistsBoundaries verifies the boundary decisions that do not
// depend on a real OS process: non-positive pids are always reported as not
// existing, and the current process is reported as existing.
func TestProcessExistsBoundaries(t *testing.T) {
	if processExists(0) {
		t.Fatal("pid 0 must report not existing")
	}
	if processExists(-1) {
		t.Fatal("negative pid must report not existing")
	}
	// The test process itself must be observed as existing.
	if !processExists(os.Getpid()) {
		t.Fatal("current process must report as existing")
	}
}
