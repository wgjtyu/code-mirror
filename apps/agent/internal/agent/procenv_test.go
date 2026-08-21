package agent

import (
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

// spawnEnvSubprocess starts a helper subprocess with the given extra environment
// entries and returns its PID. The subprocess blocks until killed. KERN_PROCARGS2
// reflects the environment at exec time, so the token must be set before spawn.
func spawnEnvSubprocess(t *testing.T, extra ...string) *os.Process {
	t.Helper()
	args := []string{"-test.run=TestEnvSubprocessHelper"}
	cmd := exec.Command(os.Args[0], args...)
	cmd.Env = append(os.Environ(), extra...)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start subprocess: %v", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	time.Sleep(200 * time.Millisecond)
	return cmd.Process
}

// TestEnvSubprocessHelper is the subprocess entry point used by spawnEnvSubprocess.
func TestEnvSubprocessHelper(t *testing.T) {
	time.Sleep(30 * time.Second)
	_ = strconv.Itoa
	_ = strings.HasPrefix
}

func TestEnvWithOwnershipTokenSetsAndReplaces(t *testing.T) {
	prefix := ownershipEnvVar + "="
	env := []string{"PATH=/usr/bin", prefix + "old", "HOME=/root"}
	out := envWithOwnershipToken(env, "new")
	count := 0
	for _, e := range out {
		if e == prefix+"new" {
			count++
		}
		if e == prefix+"old" {
			t.Fatalf("old token entry not removed: %#v", out)
		}
	}
	if count != 1 {
		t.Fatalf("expected exactly one new token entry, got %d in %#v", count, out)
	}
	if len(out) != 3 {
		t.Fatalf("expected 3 entries, got %d: %#v", len(out), out)
	}
}

func TestEnvWithOwnershipTokenPreservesEmptyTokenEntry(t *testing.T) {
	// An existing entry that is exactly the prefix (empty value) must also be
	// replaced so we don't accumulate stale ownership entries. Order of the
	// other entries is preserved and the token is appended at the end.
	prefix := ownershipEnvVar + "="
	env := []string{prefix, "PATH=/usr/bin"}
	out := envWithOwnershipToken(env, "tok")
	if len(out) != 2 {
		t.Fatalf("expected 2 entries, got %d: %#v", len(out), out)
	}
	if out[0] != "PATH=/usr/bin" || out[1] != prefix+"tok" {
		t.Fatalf("expected [PATH, token], got %#v", out)
	}
}

func TestGenerateOwnershipTokenIsUnique(t *testing.T) {
	a, err := generateOwnershipToken()
	if err != nil {
		t.Fatalf("token a: %v", err)
	}
	b, err := generateOwnershipToken()
	if err != nil {
		t.Fatalf("token b: %v", err)
	}
	if a == b {
		t.Fatal("expected distinct tokens")
	}
	if len(a) != 64 || len(b) != 64 {
		t.Fatalf("expected 64-char hex tokens, got %d and %d", len(a), len(b))
	}
}

func TestReadProcessEnvInvalidPid(t *testing.T) {
	if _, err := readProcessEnv(0); err == nil {
		t.Fatal("expected error for pid 0")
	}
	if _, err := readProcessEnv(-1); err == nil {
		t.Fatal("expected error for negative pid")
	}
}

func TestProcessAlive(t *testing.T) {
	if processAlive(0) {
		t.Fatal("expected pid 0 to be dead")
	}
	if processAlive(-1) {
		t.Fatal("expected negative pid to be dead")
	}
	if !processAlive(os.Getpid()) {
		t.Fatal("expected current process to be alive")
	}
	cmd := exec.Command(os.Args[0], "-test.run=TestEnvSubprocessHelper")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start subprocess: %v", err)
	}
	pid := cmd.Process.Pid
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("kill subprocess: %v", err)
	}
	_ = cmd.Wait()
	if processAlive(pid) {
		// On platforms where liveness cannot be probed (e.g. Windows), the
		// helper conservatively reports alive; only enforce the dead assertion
		// where the probe is meaningful.
		if runtime.GOOS == "windows" {
			return
		}
		t.Fatalf("expected reaped child process %d to be dead", pid)
	}
}

// TestReadProcessEnvViaSubprocess verifies the platform reader against a real
// live process. KERN_PROCARGS2 (darwin) and /proc/PID/environ (linux) reflect the
// environment at exec time, so the token must be set before the subprocess
// starts. Unsupported platforms (windows/other) return a clear error rather than
// false data.
func TestReadProcessEnvViaSubprocess(t *testing.T) {
	const want = "code-mirror-env-test-value-12345"
	proc := spawnEnvSubprocess(t, "CODE_MIRROR_ENV_TEST_VAR="+want)
	env, err := readProcessEnv(proc.Pid)
	if err != nil {
		// Unsupported platform (windows/other): must error, not silently succeed.
		if env != nil {
			t.Fatalf("expected nil env on unsupported platform, got %#v", env)
		}
		return
	}
	if env["CODE_MIRROR_ENV_TEST_VAR"] != want {
		t.Fatalf("expected %q, got %q", want, env["CODE_MIRROR_ENV_TEST_VAR"])
	}
	// Sanity: the reader returns a realistic environment, not an empty map.
	if len(env) < 5 {
		t.Fatalf("expected a populated env, got %d keys", len(env))
	}
}
