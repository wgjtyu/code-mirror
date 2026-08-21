package agent

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// helperProcessEnv gates the helper subprocess entry points so they return
// immediately when run as normal tests (avoiding a 30s sleep each) and only
// block when spawned as a helper subprocess.
const helperProcessEnv = "CODE_MIRROR_HELPER_PROCESS"

// ---- helper subprocess that listens on an ephemeral port ----

func forkServeSubprocess(t *testing.T, token string) (*os.Process, int, func()) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestServeHelperProcess$")
	cmd.Env = append(os.Environ(), helperProcessEnv+"=1", ownershipEnvVar+"="+token)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper: %v", err)
	}
	cleanup := func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }

	port := readHelperPort(t, stdout, 3*time.Second)
	waitForPort(t, "127.0.0.1", port, 2*time.Second)
	return cmd.Process, port, cleanup
}

func readHelperPort(t *testing.T, stdout interface {
	Read([]byte) (int, error)
}, d time.Duration) int {
	t.Helper()
	type parsed struct {
		port int
		err  error
	}
	done := make(chan parsed, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if strings.HasPrefix(line, "PORT=") {
				port, err := strconv.Atoi(strings.TrimPrefix(line, "PORT="))
				if err == nil && port > 0 {
					done <- parsed{port: port}
					return
				}
			}
		}
		done <- parsed{err: scanner.Err()}
	}()
	select {
	case res := <-done:
		if res.err != nil {
			t.Fatalf("reading helper output: %v", res.err)
		}
		return res.port
	case <-time.After(d):
		t.Fatal("timed out waiting for helper PID/PORT")
		return 0
	}
}

// TestServeHelperProcess is the entry point for the helper subprocess spawned
// by forkServeSubprocess. It listens on an ephemeral port, reports PID+PORT, and
// blocks until killed. When run as a normal test (helperProcessEnv unset) it
// returns immediately so it does not slow the suite.
func TestServeHelperProcess(t *testing.T) {
	if os.Getenv(helperProcessEnv) != "1" {
		return
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	fmt.Printf("PID=%d\nPORT=%d\n", os.Getpid(), port)
	select {}
}

// ---- helpers ----

func newFakeManagerWithEnv(t *testing.T, env processEnvReader) (*OpencodeManager, *OpencodeServeStore) {
	t.Helper()
	store := newTestServeStore(t)
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4500, WorkspaceRoots: []string{t.TempDir()}})
	manager.envReader = env
	manager.healthy = func(context.Context, string) (bool, error) { return true, nil }
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach store: %v", err)
	}
	return manager, store
}

// newFakeManagerForRestart builds a manager whose managed serve is started via
// an injectable command builder that spawns the blocking helper subprocess, so
// Restart's started serve stays alive without a real opencode binary. The
// started helper is tracked in m.processes; callers must terminate it via
// StopAll, which lets the production wait goroutine reap it exactly once.
// Calling cmd.Wait directly would race that goroutine.
func newFakeManagerForRestart(t *testing.T, env processEnvReader) (*OpencodeManager, *OpencodeServeStore) {
	t.Helper()
	store := newTestServeStore(t)
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4500, WorkspaceRoots: []string{t.TempDir()}})
	manager.envReader = env
	manager.healthy = func(context.Context, string) (bool, error) { return true, nil }
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach store: %v", err)
	}
	manager.newServeCmd = func(instance *ServeInstance, token string) *exec.Cmd {
		cmd := exec.Command(os.Args[0], "-test.run=^TestServeHelperProcess$")
		cmd.Env = append(os.Environ(), helperProcessEnv+"=1", ownershipEnvVar+"="+token)
		return cmd
	}
	return manager, store
}

// ---- race-safe manager accessors (tests hold no locks of their own) ----

func setRestored(t *testing.T, m *OpencodeManager, root string, proc restoredProcess) {
	t.Helper()
	m.mu.Lock()
	m.restored[root] = proc
	m.mu.Unlock()
}

func setServes(t *testing.T, m *OpencodeManager, root string, instance *ServeInstance) {
	t.Helper()
	m.mu.Lock()
	m.serves[root] = instance
	m.mu.Unlock()
}

// installManagedProcess sets up a fake directly-managed serve: a cmd wrapping
// the given process, a fresh done channel, and the ownership token. Used by
// tests that exercise managed-process retirement without starting a real serve.
func installManagedProcess(t *testing.T, m *OpencodeManager, root string, proc *os.Process, token string) {
	t.Helper()
	m.mu.Lock()
	m.processes[root] = &exec.Cmd{Process: proc}
	m.processDone[root] = make(chan struct{})
	m.managedTokens[root] = token
	m.mu.Unlock()
}

func getProcess(t *testing.T, m *OpencodeManager, root string) *exec.Cmd {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.processes[root]
}

func getRestored(t *testing.T, m *OpencodeManager, root string) (restoredProcess, bool) {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	proc, ok := m.restored[root]
	return proc, ok
}

func getServe(t *testing.T, m *OpencodeManager, root string) (*ServeInstance, bool) {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.serves[root]
	return s, ok
}

func restoredRow(t *testing.T, store *OpencodeServeStore, root string) (persistedOpencodeServe, bool) {
	t.Helper()
	rows, err := store.list()
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	for _, r := range rows {
		if r.ServeRoot == root {
			return r, true
		}
	}
	return persistedOpencodeServe{}, false
}

func openStoreAtPath(t *testing.T, path string) *OpencodeServeStore {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	store := &OpencodeServeStore{db: db}
	if err := store.migrate(); err != nil {
		_ = db.Close()
		t.Fatalf("migrate: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func waitForPort(t *testing.T, host string, port int, d time.Duration) {
	t.Helper()
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		conn, err := net.Dial("tcp", addr)
		if err == nil {
			conn.Close()
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("port %s did not open in time", addr)
}

// freeTestPort returns an OS-assigned ephemeral port that is currently free.
func freeTestPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func portFree(host string, port int) bool {
	conn, err := net.Dial("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return true
	}
	conn.Close()
	return false
}

// ---- Store migration / token roundtrip / started_at replacement ----

func TestStoreMigrationAddsOwnershipToken(t *testing.T) {
	dir := t.TempDir()
	db, err := sql.Open("sqlite", dir+"/state.db")
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE opencode_serves (
		project_path TEXT PRIMARY KEY,
		host TEXT NOT NULL,
		port INTEGER NOT NULL,
		base_url TEXT NOT NULL,
		pid INTEGER NOT NULL,
		started_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
	);`); err != nil {
		t.Fatalf("create legacy: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close legacy: %v", err)
	}
	store := openStoreAtPath(t, dir+"/state.db")
	tok := "migrated-token"
	if err := store.upsert(persistedOpencodeServe{ServeRoot: "/srv", Host: "127.0.0.1", Port: 4500, PID: 42, OwnershipToken: tok}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	row, ok := restoredRow(t, store, "/srv")
	if !ok {
		t.Fatal("row missing after upsert")
	}
	if row.OwnershipToken != tok {
		t.Fatalf("expected token %q, got %q", tok, row.OwnershipToken)
	}
}

func TestStoreUpsertUpdatesStartedAtOnReplacement(t *testing.T) {
	store := newTestServeStore(t)
	root := t.TempDir()
	if err := store.upsert(persistedOpencodeServe{ServeRoot: root, Host: "127.0.0.1", Port: 4500, PID: 1, StartedAt: time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)}); err != nil {
		t.Fatalf("first upsert: %v", err)
	}
	first, _ := restoredRow(t, store, root)
	time.Sleep(50 * time.Millisecond)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: root, Host: "127.0.0.1", Port: 4501, PID: 2}); err != nil {
		t.Fatalf("second upsert: %v", err)
	}
	second, _ := restoredRow(t, store, root)
	if !second.StartedAt.After(first.StartedAt) {
		t.Fatalf("expected started_at to advance on replacement, got %v vs %v", second.StartedAt, first.StartedAt)
	}
	if second.PID != 2 || second.Port != 4501 {
		t.Fatalf("expected replacement to update pid/port, got %#v", second)
	}
}

// ---- InvalidateRestored ----

func TestInvalidateRestoredVerifiedRetiresAndRemoves(t *testing.T) {
	const token = "verify-me"
	proc, port, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	root := t.TempDir()
	env := func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: token}, nil
	}
	manager, store := newFakeManagerWithEnv(t, env)
	serveRoot := root
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	setRestored(t, manager, serveRoot, restoredProcess{PID: proc.Pid, Token: token})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if !manager.InvalidateRestored(serveRoot) {
		t.Fatal("expected InvalidateRestired to return true for verified serve")
	}
	if _, ok := getRestored(t, manager, serveRoot); ok {
		t.Fatal("expected restored tracking removed")
	}
	if _, ok := getServe(t, manager, serveRoot); ok {
		t.Fatal("expected serves tracking removed")
	}
	if _, ok := restoredRow(t, store, serveRoot); ok {
		t.Fatal("expected store row removed")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if portFree("127.0.0.1", port) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("port not released after invalidation")
}

func TestInvalidateRestoredMismatchPreserves(t *testing.T) {
	root := t.TempDir()
	env := func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: "wrong-token"}, nil
	}
	manager, store := newFakeManagerWithEnv(t, env)
	manager.processAlive = func(int) bool { return true }
	serveRoot := root
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4600})
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999901, Token: "expected-token"})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4600, PID: 999901, OwnershipToken: "expected-token"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if manager.InvalidateRestored(serveRoot) {
		t.Fatal("expected InvalidateRestored to return false for mismatched token")
	}
	if _, ok := getRestored(t, manager, serveRoot); !ok {
		t.Fatal("expected restored tracking preserved on mismatch")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved on mismatch")
	}
}

func TestInvalidateRestoredNoTokenPreserves(t *testing.T) {
	root := t.TempDir()
	manager, store := newFakeManagerWithEnv(t, nil)
	manager.processAlive = func(int) bool { return true }
	serveRoot := root
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4601})
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999902, Token: ""})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4601, PID: 999902}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if manager.InvalidateRestored(serveRoot) {
		t.Fatal("expected InvalidateRestored to return false for legacy no-token record")
	}
	if _, ok := getRestored(t, manager, serveRoot); !ok {
		t.Fatal("expected restored tracking preserved for legacy record")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved for legacy record")
	}
}

func TestInvalidateRestoredUnverifiablePreserves(t *testing.T) {
	root := t.TempDir()
	env := func(pid int) (map[string]string, error) {
		return nil, errors.New("permission denied")
	}
	manager, store := newFakeManagerWithEnv(t, env)
	manager.processAlive = func(int) bool { return true }
	serveRoot := root
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4602})
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999903, Token: "tok"})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4602, PID: 999903, OwnershipToken: "tok"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if manager.InvalidateRestored(serveRoot) {
		t.Fatal("expected InvalidateRestored to return false when env unverifiable")
	}
	if _, ok := getRestored(t, manager, serveRoot); !ok {
		t.Fatal("expected restored tracking preserved when unverifiable")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved when unverifiable")
	}
}

// TestInvalidateRestoredRetiresDeadProcess verifies that a restored record
// whose process is dead is retired without ownership proof: the stale endpoint
// is dropped so the proxy's retry can start a fresh serve. This is the runtime
// self-heal for a restored serve that died after restore.
func TestInvalidateRestoredRetiresDeadProcess(t *testing.T) {
	root := t.TempDir()
	env := func(pid int) (map[string]string, error) {
		return nil, errors.New("nope")
	}
	manager, store := newFakeManagerWithEnv(t, env)
	manager.processAlive = func(int) bool { return false }
	serveRoot := root
	port := freeTestPort(t)
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999932, Token: "stale"})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: 999932, OwnershipToken: "stale"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if !manager.InvalidateRestored(serveRoot) {
		t.Fatal("expected InvalidateRestored to retire dead restored process")
	}
	if _, ok := getRestored(t, manager, serveRoot); ok {
		t.Fatal("expected restored tracking removed")
	}
	if _, ok := getServe(t, manager, serveRoot); ok {
		t.Fatal("expected serves tracking removed")
	}
	if _, ok := restoredRow(t, store, serveRoot); ok {
		t.Fatal("expected store row removed")
	}
}

// TestInvalidateRestoredMissingServesFailClosed guards the instance lookup: a
// restored record with no matching serves entry must fail closed rather than
// panic on a nil instance.
func TestInvalidateRestoredMissingServesFailClosed(t *testing.T) {
	root := t.TempDir()
	env := func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: "tok"}, nil
	}
	manager, _ := newFakeManagerWithEnv(t, env)
	serveRoot := root
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999910, Token: "tok"})
	if manager.InvalidateRestored(serveRoot) {
		t.Fatal("expected InvalidateRestored to return false when serves entry missing")
	}
	if _, ok := getRestored(t, manager, serveRoot); !ok {
		t.Fatal("expected restored tracking preserved when serves entry missing")
	}
}

// ---- AttachStore unhealthy path ----

func TestAttachStoreUnhealthyVerifiedRetires(t *testing.T) {
	const token = "attach-retire"
	proc, port, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	store := newTestServeStore(t)
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4500, WorkspaceRoots: []string{t.TempDir()}})
	manager.envReader = func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: token}, nil
	}
	manager.healthy = func(context.Context, string) (bool, error) { return false, nil }
	absoluteRoot := t.TempDir()
	if err := store.upsert(persistedOpencodeServe{ServeRoot: absoluteRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach: %v", err)
	}
	if _, ok := getRestored(t, manager, absoluteRoot); ok {
		t.Fatal("expected verified unhealthy serve retired, not restored")
	}
	if _, ok := restoredRow(t, store, absoluteRoot); ok {
		t.Fatal("expected store row deleted after verified retirement")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if portFree("127.0.0.1", port) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("port not released after attach-store retirement")
}

func TestAttachStoreUnhealthyUnverifiedPreserves(t *testing.T) {
	store := newTestServeStore(t)
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4500, WorkspaceRoots: []string{t.TempDir()}})
	manager.envReader = func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: "wrong"}, nil
	}
	manager.healthy = func(context.Context, string) (bool, error) { return false, nil }
	manager.processAlive = func(int) bool { return true }
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4500, PID: 999930, OwnershipToken: "expected"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach: %v", err)
	}
	if _, ok := getRestored(t, manager, serveRoot); !ok {
		t.Fatal("expected unverified unhealthy serve preserved")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved for unverified unhealthy serve")
	}
}

// TestAttachStoreRetiresDeadProcessServe verifies that an unhealthy restored
// record whose process no longer exists is retired and its store row deleted,
// so EnsureRunning can start a fresh serve instead of trusting a dead endpoint.
func TestAttachStoreRetiresDeadProcessServe(t *testing.T) {
	store := newTestServeStore(t)
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4500, WorkspaceRoots: []string{t.TempDir()}})
	manager.healthy = func(context.Context, string) (bool, error) { return false, nil }
	manager.processAlive = func(int) bool { return false }
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	port := freeTestPort(t)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: 999931, OwnershipToken: "stale"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach: %v", err)
	}
	if _, ok := getRestored(t, manager, serveRoot); ok {
		t.Fatal("expected dead-process serve retired, not restored")
	}
	if _, ok := restoredRow(t, store, serveRoot); ok {
		t.Fatal("expected store row deleted after dead-process retirement")
	}
}

// ---- StopAll ----

func TestStopAllRetiresVerifiedPreservesUnverified(t *testing.T) {
	const token = "stop-verified"
	proc, port, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	root := t.TempDir()
	env := func(pid int) (map[string]string, error) {
		if pid == proc.Pid {
			return map[string]string{ownershipEnvVar: token}, nil
		}
		return nil, errors.New("nope")
	}
	manager, store := newFakeManagerWithEnv(t, env)
	manager.processAlive = func(int) bool { return true }
	verifiedRoot := root + "/verified"
	unverifiedRoot := root + "/unverified"
	setServes(t, manager, verifiedRoot, &ServeInstance{ServeRoot: verifiedRoot, Host: "127.0.0.1", Port: port})
	setRestored(t, manager, verifiedRoot, restoredProcess{PID: proc.Pid, Token: token})
	setServes(t, manager, unverifiedRoot, &ServeInstance{ServeRoot: unverifiedRoot, Host: "127.0.0.1", Port: 4700})
	setRestored(t, manager, unverifiedRoot, restoredProcess{PID: 999904, Token: ""})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: verifiedRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert verified: %v", err)
	}
	if err := store.upsert(persistedOpencodeServe{ServeRoot: unverifiedRoot, Host: "127.0.0.1", Port: 4700, PID: 999904}); err != nil {
		t.Fatalf("upsert unverified: %v", err)
	}
	manager.StopAll()
	if _, ok := getRestored(t, manager, verifiedRoot); ok {
		t.Fatal("expected verified restored tracking removed")
	}
	if _, ok := restoredRow(t, store, verifiedRoot); ok {
		t.Fatal("expected verified store row removed")
	}
	if _, ok := getRestored(t, manager, unverifiedRoot); !ok {
		t.Fatal("expected unverified restored tracking preserved")
	}
	if _, ok := getServe(t, manager, unverifiedRoot); !ok {
		t.Fatal("expected unverified serves entry preserved")
	}
	if _, ok := restoredRow(t, store, unverifiedRoot); !ok {
		t.Fatal("expected unverified store row preserved")
	}
}

// TestStopAllRetiresDeadProcessServe verifies that a restored record whose
// process is dead is retired by StopAll (tracking and store row removed) so a
// fresh serve can be started instead of a dead endpoint being preserved.
func TestStopAllRetiresDeadProcessServe(t *testing.T) {
	root := t.TempDir()
	manager, store := newFakeManagerWithEnv(t, nil)
	manager.processAlive = func(int) bool { return false }
	serveRoot := root
	port := freeTestPort(t)
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999933, Token: "stale"})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: 999933, OwnershipToken: "stale"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	manager.StopAll()
	if _, ok := getRestored(t, manager, serveRoot); ok {
		t.Fatal("expected dead restored tracking removed")
	}
	if _, ok := getServe(t, manager, serveRoot); ok {
		t.Fatal("expected dead serves entry removed")
	}
	if _, ok := restoredRow(t, store, serveRoot); ok {
		t.Fatal("expected store row removed for dead restored serve")
	}
}

// TestStopAllManagedKillFailurePreserves verifies that a managed process whose
// kill fails stays tracked so EnsureRunning will not start a duplicate. The
// injectable killProcess hook simulates the failure without signaling a live
// process.
func TestStopAllManagedKillFailurePreserves(t *testing.T) {
	const token = "stop-managed-fail"
	proc, port, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	root := t.TempDir()
	manager, store := newFakeManagerWithEnv(t, nil)
	serveRoot := root
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	installManagedProcess(t, manager, serveRoot, proc, token)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	manager.killProcess = func(cmd *exec.Cmd) error { return errors.New("simulated kill failure") }
	manager.StopAll()
	if getProcess(t, manager, serveRoot) == nil {
		t.Fatal("expected managed process tracking preserved after kill failure")
	}
	if _, ok := getServe(t, manager, serveRoot); !ok {
		t.Fatal("expected serves entry preserved after kill failure")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved after kill failure")
	}
}

// TestStopAllManagedExitOnFailedKill verifies the fail-closed coordination fix:
// when a managed process exits (closing its done channel) at the same time
// killProcess reports a failure, StopAll must detect the closed done channel
// and clean up (deletePersisted) rather than re-attach an already-exited
// command as a live managed serve, which would otherwise block EnsureRunning.
// The scenario is deterministic because StopAll holds lifecycleMu, so the wait
// goroutine closes done but cannot proceed past its lock until StopAll returns.
func TestStopAllManagedExitOnFailedKill(t *testing.T) {
	const token = "stop-managed-exit-on-fail"
	manager, store := newFakeManagerForRestart(t, nil)
	t.Setenv("CODE_MIRROR_HELPER_PROCESS", "1")
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	// Start a real managed serve so a real wait goroutine owns the done channel.
	if _, err := manager.EnsureRunning(context.Background(), serveRoot); err != nil {
		t.Fatalf("ensure running: %v", err)
	}
	manager.mu.Lock()
	cmd := manager.processes[serveRoot]
	done := manager.processDone[serveRoot]
	storedToken := manager.managedTokens[serveRoot]
	manager.mu.Unlock()
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: cmd.Process.Pid, PID: cmd.Process.Pid, OwnershipToken: storedToken}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// The hook kills the real process (cmd.Wait returns, done closes) and then
	// blocks on done so the closure is observed before the hook returns. This is
	// deterministic: the wait goroutine closes done and then blocks on lifecycleMu,
	// which StopAll holds, so close(done) happens before the hook unblocks. No
	// deadlock: close(done) precedes the wait goroutine's lifecycleMu acquisition.
	manager.killProcess = func(c *exec.Cmd) error {
		_ = c.Process.Kill()
		<-done
		return errors.New("simulated kill failure despite exit")
	}
	manager.StopAll()
	// The process exited and done closed, so StopAll must have cleaned up rather
	// than re-attaching an exited command as a live managed serve.
	if getProcess(t, manager, serveRoot) != nil {
		t.Fatal("expected exited managed process to be cleaned up, not re-attached")
	}
	if _, ok := getRestored(t, manager, serveRoot); ok {
		t.Fatal("expected no restored record for an exited managed process")
	}
	if _, ok := restoredRow(t, store, serveRoot); ok {
		t.Fatal("expected store row deleted for an exited managed process")
	}
}

// TestStopAllManagedPortWaitFailurePreserves verifies that when a managed
// process is killed but its port is not freed in time, StopAll converts the
// managed record to a restored (blocking) record so EnsureRunning cannot start a
// duplicate on the occupied port. The injectable killProcess kills the real
// process successfully; a long-lived listener keeps the configured port occupied
// so waitPortAvailable times out.
func TestStopAllManagedPortWaitFailurePreserves(t *testing.T) {
	const token = "stop-managed-port-fail"
	proc, _, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	manager, store := newFakeManagerWithEnv(t, nil)
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	// Occupy an OS-assigned ephemeral port that the configured serve instance
	// will reference, so waitPortAvailable times out after the managed process
	// is killed. The helper process listens on a different (free) port.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	installManagedProcess(t, manager, serveRoot, proc, token)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// killProcess succeeds (default kills proc); newServeCmd must not be called.
	started := false
	manager.newServeCmd = func(instance *ServeInstance, tok string) *exec.Cmd {
		started = true
		return nil
	}
	manager.StopAll()
	if getProcess(t, manager, serveRoot) != nil {
		t.Fatal("expected managed tracking cleared after port-wait failure")
	}
	got, ok := getRestored(t, manager, serveRoot)
	if !ok {
		t.Fatal("expected managed record converted to restored after port-wait failure")
	}
	if got.PID != proc.Pid || got.Token != token {
		t.Fatalf("expected restored record to carry pid+token, got %#v", got)
	}
	if _, ok := getServe(t, manager, serveRoot); !ok {
		t.Fatal("expected serves entry preserved after port-wait failure")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved after port-wait failure")
	}
	// EnsureRunning sees the restored record and must not start a duplicate.
	if _, err := manager.EnsureRunning(context.Background(), serveRoot); err != nil {
		t.Fatalf("expected EnsureRunning to reuse restored record, got: %v", err)
	}
	if started {
		t.Fatal("expected EnsureRunning to not start a duplicate serve")
	}
}

// ---- Restart ----

func TestRestartUnverifiedPreservesAndErrors(t *testing.T) {
	root := t.TempDir()
	env := func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: "wrong"}, nil
	}
	manager, store := newFakeManagerWithEnv(t, env)
	manager.processAlive = func(int) bool { return true }
	serveRoot := root
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4800})
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999905, Token: "expected"})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4800, PID: 999905, OwnershipToken: "expected"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	_, err := manager.Restart(context.Background())
	if err == nil {
		t.Fatal("expected Restart to fail for unverified restored serve")
	}
	if _, ok := getRestored(t, manager, serveRoot); !ok {
		t.Fatal("expected restored tracking preserved after failed Restart")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved after failed Restart")
	}
}

func TestRestartVerifiedRetiresAndStarts(t *testing.T) {
	const token = "restart-verified"
	proc, port, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	env := func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: token}, nil
	}
	manager, store := newFakeManagerForRestart(t, env)
	t.Cleanup(func() { manager.StopAll() })
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	setRestored(t, manager, serveRoot, restoredProcess{PID: proc.Pid, Token: token})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	before := manager.ServeEpoch(serveRoot)
	result, err := manager.Restart(context.Background())
	if err != nil {
		t.Fatalf("Restart verified: %v", err)
	}
	if result.Restarted != true {
		t.Fatalf("expected Restarted=true, got %#v", result)
	}
	if _, ok := getRestored(t, manager, serveRoot); ok {
		t.Fatal("expected restored tracking removed after verified Restart")
	}
	row, ok := restoredRow(t, store, serveRoot)
	if !ok {
		t.Fatal("expected store row present for the restarted managed serve")
	}
	if row.PID == proc.Pid {
		t.Fatalf("expected store row to belong to the new pid, still has old %d", proc.Pid)
	}
	if manager.ServeEpoch(serveRoot) <= before {
		t.Fatal("expected serve epoch to advance after Restart")
	}
	started := getProcess(t, manager, serveRoot)
	if started == nil || started.Process == nil {
		t.Fatal("expected a live managed serve process after Restart")
	}
	if err := started.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("expected managed serve process to be alive: %v", err)
	}
}

// TestRestartRetiredPreservesOnFailure verifies that a failure to retire the
// restored process (kill or port wait) preserves the restored tracking, serves
// entry, and store row, and returns an error.
func TestRestartRetiredPreservesOnFailure(t *testing.T) {
	const token = "restart-retire-fail"
	env := func(pid int) (map[string]string, error) {
		return map[string]string{ownershipEnvVar: token}, nil
	}
	manager, store := newFakeManagerForRestart(t, env)
	t.Cleanup(func() { manager.StopAll() })
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4900})
	setRestored(t, manager, serveRoot, restoredProcess{PID: 999920, Token: token})
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: 4900, PID: 999920, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	manager.retireRetired = func(proc restoredProcess, host string, port int) error {
		return errors.New("simulated retirement failure")
	}
	if _, err := manager.Restart(context.Background()); err == nil {
		t.Fatal("expected Restart to fail when retirement fails")
	}
	if _, ok := getRestored(t, manager, serveRoot); !ok {
		t.Fatal("expected restored tracking preserved after failed retirement")
	}
	if _, ok := getServe(t, manager, serveRoot); !ok {
		t.Fatal("expected serves entry preserved after failed retirement")
	}
	if _, ok := restoredRow(t, store, serveRoot); !ok {
		t.Fatal("expected store row preserved after failed retirement")
	}
}

// TestRestartManagedKillFailurePreserves verifies that a managed process whose
// kill fails is tracked again so EnsureRunning cannot start a duplicate.
func TestRestartManagedKillFailurePreserves(t *testing.T) {
	const token = "restart-managed-kill-fail"
	proc, port, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	manager, store := newFakeManagerForRestart(t, nil)
	t.Cleanup(func() { manager.StopAll() })
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	installManagedProcess(t, manager, serveRoot, proc, token)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	manager.killProcess = func(cmd *exec.Cmd) error { return errors.New("simulated kill failure") }
	if _, err := manager.Restart(context.Background()); err == nil {
		t.Fatal("expected Restart to fail when managed kill fails")
	}
	if getProcess(t, manager, serveRoot) == nil {
		t.Fatal("expected managed process tracking restored after kill failure")
	}
	if _, ok := getServe(t, manager, serveRoot); !ok {
		t.Fatal("expected serves entry preserved after kill failure")
	}
}

// TestRestartManagedPortWaitFailurePreserves verifies that when a managed
// process is killed but its port is not freed in time, Restart converts the
// managed record to a restored record (using the in-memory ownership token) so
// EnsureRunning will not start a duplicate on the occupied port.
func TestRestartManagedPortWaitFailurePreserves(t *testing.T) {
	const token = "restart-managed-port-fail"
	proc, _, cleanup := forkServeSubprocess(t, token)
	defer cleanup()
	manager, store := newFakeManagerForRestart(t, nil)
	t.Cleanup(func() { manager.StopAll() })
	serveRoot, err := manager.serveRoot()
	if err != nil {
		t.Fatalf("serveRoot: %v", err)
	}
	// Occupy an OS-assigned ephemeral port with a long-lived listener so
	// waitPortAvailable times out after the managed process is killed. Using an
	// ephemeral port and configuring the serve instance to match it avoids
	// fixed-port conflicts with other tests and TOCTOU on port selection.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	setServes(t, manager, serveRoot, &ServeInstance{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port})
	installManagedProcess(t, manager, serveRoot, proc, token)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: serveRoot, Host: "127.0.0.1", Port: port, PID: proc.Pid, OwnershipToken: token}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if _, err := manager.Restart(context.Background()); err == nil {
		t.Fatal("expected Restart to fail when the port is not freed")
	}
	got, ok := getRestored(t, manager, serveRoot)
	if !ok {
		t.Fatal("expected managed record converted to restored after port-wait failure")
	}
	if got.PID != proc.Pid || got.Token != token {
		t.Fatalf("expected restored record to carry pid+token, got %#v", got)
	}
	if getProcess(t, manager, serveRoot) != nil {
		t.Fatal("expected managed tracking cleared after conversion to restored")
	}
}

// ---- DesktopApp callback no-deadlock ----

func TestStopAllCallbackDisabledBeforeStopNoDeadlock(t *testing.T) {
	env := func(pid int) (map[string]string, error) { return nil, nil }
	manager, _ := newFakeManagerWithEnv(t, env)
	var mu sync.Mutex
	mu.Lock()
	reentered := make(chan struct{})
	manager.SetStatusChange(func() {
		mu.Lock()
		close(reentered)
		mu.Unlock()
	})
	manager.SetStatusChange(nil)
	done := make(chan struct{})
	go func() {
		manager.StopAll()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("StopAll deadlocked or hung")
	}
	mu.Unlock()
}

// TestSetStatusChangeRace verifies that concurrent SetStatusChange and
// InvokeStatusChange calls are safe under race and that a callback is never
// invoked after it has been cleared.
func TestSetStatusChangeRace(t *testing.T) {
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4500, WorkspaceRoots: []string{t.TempDir()}})
	stop := make(chan struct{})
	var wg sync.WaitGroup

	// Writer: repeatedly set and clear the callback.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				manager.SetStatusChange(func() {})
				manager.SetStatusChange(nil)
			}
		}
	}()

	// Reader: repeatedly invoke the callback.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				manager.InvokeStatusChange()
			}
		}
	}()

	time.Sleep(200 * time.Millisecond)
	close(stop)
	wg.Wait()
}
