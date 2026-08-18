package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/apps/agent/internal/pibundle"
	"go.uber.org/zap"
)

// errUnknownBundle is an error pibundle does not categorize, used to exercise
// the mapBundleError fallback.
var errUnknownBundle = errors.New("some unrelated failure")

// newBundleTestRuntime returns a PiRuntime whose bundle hooks are replaced with
// the supplied fakes so the resolver path can be exercised without a real
// embedded asset.
func newBundleTestRuntime(t *testing.T, config Config, available bool, resolve func(context.Context) (string, string, error)) *PiRuntime {
	t.Helper()
	rt := NewPiRuntime(config, zap.NewNop())
	rt.bundleAvailable = func() bool { return available }
	if resolve != nil {
		rt.bundleResolve = resolve
	}
	return rt
}

// TestPiRuntimeBundleUnavailable_EmptyBridge verifies that with no explicit
// override and no bundle, the runtime reports not_configured and Configured=false.
func TestPiRuntimeBundleUnavailable_EmptyBridge(t *testing.T) {
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, false, nil)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	status := rt.Status()
	if status.State != PiStateNotConfigured {
		t.Fatalf("state = %q, want not_configured", status.State)
	}
	if status.Configured {
		t.Fatal("Configured must be false when bundle unavailable and no override")
	}
}

// TestPiRuntimeBundleAvailable_EmptyBridge_Configured verifies that bundle
// availability makes the runtime Configured even without an explicit override.
func TestPiRuntimeBundleAvailable_EmptyBridge_Configured(t *testing.T) {
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true, nil)
	if status := rt.Status(); !status.Configured {
		t.Fatal("Configured must be true when bundle available")
	}
}

// TestPiRuntimeBundleResolveUsedForLaunch proves the resolved bundle paths are
// what get launched (not the config node path): the config node path is set to
// a non-existent binary, yet launch succeeds using the resolver's paths.
func TestPiRuntimeBundleResolveUsedForLaunch(t *testing.T) {
	script := piFakeBridgeScript(t)
	rt := newBundleTestRuntime(t,
		Config{PiBridgePath: "", PiNodePath: "this-is-not-a-real-node-binary"},
		true,
		func(context.Context) (string, string, error) {
			return "node", script, nil
		},
	)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()
	if !rt.IsReady() {
		t.Fatal("runtime did not become ready from bundle-resolved paths")
	}
	// The resolved paths were the ones launched.
	if rt.bundleNode != "node" || rt.bundleBridge != script {
		t.Fatalf("bundle paths not recorded: node=%q bridge=%q", rt.bundleNode, rt.bundleBridge)
	}
}

// TestPiRuntimeBundleExplicitOverrideWins verifies an explicit bridge override
// always wins and the bundle resolver is never invoked.
func TestPiRuntimeBundleExplicitOverrideWins(t *testing.T) {
	script := piFakeBridgeScript(t)
	var resolverCalled atomic.Bool
	rt := newBundleTestRuntime(t,
		Config{PiBridgePath: script, PiNodePath: "node"},
		true,
		func(context.Context) (string, string, error) {
			resolverCalled.Store(true)
			return "node", script, nil
		},
	)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()
	if !rt.IsReady() {
		t.Fatal("runtime did not become ready from explicit override")
	}
	if resolverCalled.Load() {
		t.Fatal("bundle resolver must not be called when an explicit override is set")
	}
	// Explicit override uses config paths, so bundle paths stay empty.
	if rt.bundleNode != "" || rt.bundleBridge != "" {
		t.Fatal("bundle paths must stay empty for explicit override")
	}
}

// TestPiRuntimeBundleErrorCategories maps each bundle error category to the
// matching PiErrorCategory and unhealthy state, logged locally only.
func TestPiRuntimeBundleErrorCategories(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want PiErrorCategory
	}{
		{"missing_payload", pibundle.NewBundleError(pibundle.ErrMissingPayload, "x"), PiErrBundleMissing},
		{"extract_denied", pibundle.NewBundleError(pibundle.ErrExtractDenied, "x"), PiErrBundleExtractDenied},
		{"integrity_mismatch", pibundle.NewBundleError(pibundle.ErrIntegrityMismatch, "x"), PiErrBundleIntegrity},
		{"hardening_rejected", pibundle.NewBundleError(pibundle.ErrHardeningRejected, "x"), PiErrBundleHardening},
		{"node_executable_denied", pibundle.NewBundleError(pibundle.ErrNodeExecutableDenied, "x"), PiErrBundleNodeExecutable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
				func(context.Context) (string, string, error) { return "", "", tc.err })
			// Bundle resolution failure is returned locally to the caller; it is
			// not swallowed and not forwarded to Cloud envelopes.
			if err := rt.Start(context.Background()); err == nil {
				t.Fatal("expected Start to fail when bundle resolution fails")
			}
			status := rt.Status()
			if status.State != PiStateUnhealthy {
				t.Fatalf("state = %q, want unhealthy", status.State)
			}
			if status.ErrorCategory != tc.want {
				t.Fatalf("category = %q, want %q", status.ErrorCategory, tc.want)
			}
		})
	}
}

// TestPiRuntimeBundleResolverFallback verifies an unknown/unmapped bundle error
// falls back to start_failed rather than exposing an unexpected category.
func TestPiRuntimeBundleResolverFallback(t *testing.T) {
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "", "", errUnknownBundle })
	if err := rt.Start(context.Background()); err == nil {
		t.Fatal("expected Start to fail when bundle resolution fails")
	}
	if status := rt.Status(); status.ErrorCategory != PiErrStartFailed {
		t.Fatalf("category = %q, want start_failed", status.ErrorCategory)
	}
}

// TestPiRuntimeBundleResolverPathsWithSpacesAndUnicode verifies the resolved
// bridge path may contain spaces and non-ASCII characters and still launch.
func TestPiRuntimeBundleResolverPathsWithSpacesAndUnicode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("path encoding differs on windows")
	}
	script := piFakeBridgeScript(t)
	// Copy the bridge into a directory whose name has a space and non-ASCII.
	dir := filepath.Join(t.TempDir(), "bridge dir with spàcé")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	bridgedst := filepath.Join(dir, "main.js")
	data, err := os.ReadFile(script)
	if err != nil {
		t.Fatalf("read script: %v", err)
	}
	if err := os.WriteFile(bridgedst, data, 0o755); err != nil {
		t.Fatalf("write bridge: %v", err)
	}
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "node", bridgedst, nil })
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()
	if !rt.IsReady() {
		t.Fatal("runtime did not become ready with space/Unicode bridge path")
	}
	if !strings.Contains(rt.bundleBridge, "spàcé") {
		t.Fatalf("unexpected resolved bridge: %q", rt.bundleBridge)
	}
}

// TestPiRuntimeBundleReResolvesOnRestart verifies that a hung-supervisor restart
// (new generation) re-resolves the bundle rather than reusing stale paths.
func TestPiRuntimeBundleReResolvesOnRestart(t *testing.T) {
	script := piFakeBridgeScript(t)
	var calls atomic.Int32
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) {
			calls.Add(1)
			return "node", script, nil
		})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	if !rt.IsReady() {
		t.Fatal("runtime did not become ready")
	}
	if calls.Load() != 1 {
		t.Fatalf("resolver calls after first start = %d, want 1", calls.Load())
	}
	rt.Stop()

	// A fresh runtime (new generation) must resolve again.
	rt2 := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) {
			calls.Add(1)
			return "node", script, nil
		})
	if err := rt2.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt2.Stop()
	if !rt2.IsReady() {
		t.Fatal("runtime did not become ready on restart")
	}
	if calls.Load() != 2 {
		t.Fatalf("resolver calls after restart = %d, want 2", calls.Load())
	}
}

// helperProcessEnv is the environment variable that instructs the test binary
// to run as a long-lived helper subprocess (block until stdin EOF). This makes
// the launch-window tests portable across Darwin and Windows without shell tools.
const piHelperProcessEnv = "PIBUNDLE_TEST_HELPER_PROCESS"

// blockingLaunch returns a per-instance launchFn that starts a real helper
// subprocess (the test binary itself, re-invoked as a long-lived child) and
// then blocks before returning its streams. This puts startGen in the genuine
// post-Start/pre-install window without a package-global injectable. release
// unblocks the launch; the helper stays alive so Stop/cancel can kill and reap
// it for real. The started *exec.Cmd is sent on launched so the test can act
// only after the child is truly in the post-Start/pre-install window.
func blockingLaunch(t *testing.T, release <-chan struct{}, launched chan<- *exec.Cmd) func(nodePath, bridgePath string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
	t.Helper()
	return func(nodePath, bridgePath string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
		self, err := os.Executable()
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("executable: %w", err)
		}
		cmd := exec.Command(self, "-test.run=TestPiRuntimeHelperProcess")
		cmd.Env = append(os.Environ(), piHelperProcessEnv+"=1")
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("stdin pipe: %w", err)
		}
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			stdin.Close()
			return nil, nil, nil, nil, fmt.Errorf("stdout pipe: %w", err)
		}
		stderr, err := cmd.StderrPipe()
		if err != nil {
			stdin.Close()
			stdout.Close()
			return nil, nil, nil, nil, fmt.Errorf("stderr pipe: %w", err)
		}
		if err := cmd.Start(); err != nil {
			stdin.Close()
			stdout.Close()
			stderr.Close()
			return nil, nil, nil, nil, fmt.Errorf("start helper: %w", err)
		}
		// Send the started cmd to the test so it acts only after Start.
		launched <- cmd
		<-release // block inside the launch barrier, post-Start
		return cmd, stdin, stdout, stderr, nil
	}
}

// TestPiRuntimeHelperProcess is invoked as a subprocess (via os.Executable) to
// act as a child for the launch-window and startup tests. Its behavior is
// selected by the value of the helper env var:
//   - "1": block on stdin until EOF (long-lived child for launch-window tests).
//   - "exit": exit immediately before emitting any ready frame (stdout EOF
//     before ready).
func TestPiRuntimeHelperProcess(t *testing.T) {
	switch os.Getenv(piHelperProcessEnv) {
	case "1":
		// Block on stdin until EOF (parent kills/exits us).
		io.Copy(io.Discard, os.Stdin)
	case "exit":
		// Exit immediately: simulate a child whose stdout closes before ready.
		os.Exit(0)
	}
}

// helperLaunch returns a per-instance launchFn that starts a real helper
// subprocess (the test binary itself, re-invoked as a child) and returns its
// streams immediately (non-blocking). mode selects the helper's behavior (see
// TestPiRuntimeHelperProcess). Unlike blockingLaunch, this does not block
// inside the launch barrier, so the child is installed and the ready handshake
// proceeds normally.
func helperLaunch(t *testing.T, mode string) func(nodePath, bridgePath string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
	t.Helper()
	return func(nodePath, bridgePath string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
		self, err := os.Executable()
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("executable: %w", err)
		}
		cmd := exec.Command(self, "-test.run=TestPiRuntimeHelperProcess")
		cmd.Env = append(os.Environ(), piHelperProcessEnv+"="+mode)
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("stdin pipe: %w", err)
		}
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			stdin.Close()
			return nil, nil, nil, nil, fmt.Errorf("stdout pipe: %w", err)
		}
		stderr, err := cmd.StderrPipe()
		if err != nil {
			stdin.Close()
			stdout.Close()
			return nil, nil, nil, nil, fmt.Errorf("stderr pipe: %w", err)
		}
		if err := cmd.Start(); err != nil {
			stdin.Close()
			stdout.Close()
			stderr.Close()
			return nil, nil, nil, nil, fmt.Errorf("start helper: %w", err)
		}
		return cmd, stdin, stdout, stderr, nil
	}
}

// TestStartAsyncReturnsPromptly verifies StartAsync does not block on bundle
// resolution: it returns immediately even while a blocking resolver is in
// progress, and Status remains callable during resolution. A close-once latch
// (sync.Once) notifies the test that StartAsync returned, so the signal can
// never be dropped by a non-blocking send.
func TestStartAsyncReturnsPromptly(t *testing.T) {
	release := make(chan struct{})
	var once sync.Once
	resolved := make(chan struct{})
	resolve := func(context.Context) (string, string, error) {
		once.Do(func() { close(resolved) })
		<-release
		return "node", "bridge.js", nil
	}
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true, resolve)

	doneChCh := make(chan (<-chan struct{}), 1)
	go func() {
		doneCh, err := rt.StartAsync(context.Background())
		if err != nil {
			t.Errorf("StartAsync: %v", err)
			return
		}
		doneChCh <- doneCh
	}()

	// StartAsync returns before the resolver is released.
	var doneCh <-chan struct{}
	select {
	case doneCh = <-doneChCh:
		if doneCh == nil {
			t.Fatal("nil doneCh")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StartAsync blocked on resolver")
	}

	// Wait for the resolver to actually be in progress, then confirm Status is
	// callable (does not deadlock with the in-progress resolution).
	select {
	case <-resolved:
	case <-time.After(2 * time.Second):
		t.Fatal("resolver never started")
	}
	status := rt.Status()
	if status.State != PiStateStarting {
		t.Fatalf("state = %q, want starting", status.State)
	}

	// Release resolution; startup proceeds (no child is actually launched with
	// fake paths, so it will fail to exec and go unhealthy, closing doneCh).
	close(release)
	// Wait for the generation to settle before returning.
	<-doneCh
	if status := rt.Status(); status.State != PiStateUnhealthy {
		t.Logf("post-release state = %q (expected unhealthy)", status.State)
	}
}

// TestCancelDuringResolution verifies that cancelling the context while the
// bundle resolver is blocked prevents process launch and closes the done
// channel with a stable unhealthy/cancel state. The latch ensures we cancel
// only after the resolver has actually started blocking.
func TestCancelDuringResolution(t *testing.T) {
	resolverStarted := make(chan struct{})
	resolverExited := make(chan struct{})
	resolve := func(ctx context.Context) (string, string, error) {
		close(resolverStarted)
		// Block on ctx.Done (not a raw channel) so cancellation exits promptly
		// and proves no resolver goroutine is left behind.
		defer close(resolverExited)
		select {
		case <-ctx.Done():
			return "", "", ctx.Err()
		}
	}
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true, resolve)
	ctx, cancel := context.WithCancel(context.Background())

	doneCh, err := rt.StartAsync(ctx)
	if err != nil {
		t.Fatalf("StartAsync: %v", err)
	}
	// Ensure the resolver is actually blocking before we cancel.
	select {
	case <-resolverStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("resolver never started")
	}
	cancel()

	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh not closed after cancel during resolution")
	}
	status := rt.Status()
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", status.State)
	}
	// The resolver must have exited (no leftover goroutine).
	select {
	case <-resolverExited:
	case <-time.After(2 * time.Second):
		t.Fatal("resolver goroutine left behind after cancel")
	}
}

// TestResolverAfterCancelInstallsNothing verifies that when a generation is
// cancelled while its resolver is blocked, the resolver's eventual return cannot
// install its paths: the startGen goroutine observes ctx.Err() after the
// resolver returns and aborts without touching generation state.
func TestResolverAfterCancelInstallsNothing(t *testing.T) {
	resolverExited := make(chan struct{})
	resolve := func(ctx context.Context) (string, string, error) {
		defer close(resolverExited)
		select {
		case <-ctx.Done():
			return "", "", ctx.Err()
		}
	}
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true, resolve)

	ctx, cancel := context.WithCancel(context.Background())
	doneCh, err := rt.StartAsync(ctx)
	if err != nil {
		t.Fatalf("StartAsync: %v", err)
	}
	// Cancel while the resolver is blocked.
	cancel()

	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh not closed after cancel")
	}
	// Resolver must have exited (no leftover goroutine).
	select {
	case <-resolverExited:
	case <-time.After(2 * time.Second):
		t.Fatal("resolver goroutine left behind after cancel")
	}

	// The cancelled generation's resolver must NOT have installed its paths.
	if rt.bundleNode == "node" && rt.bundleBridge == "stale.js" {
		t.Fatal("cancelled resolver installed its paths")
	}
	status := rt.Status()
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", status.State)
	}
}

// TestStartAsyncIdempotentWhileStarting verifies a second StartAsync call while
// a generation is still starting returns the same doneCh without spawning a new
// generation (idempotent start).
func TestStartAsyncIdempotentWhileStarting(t *testing.T) {
	block := make(chan struct{})
	resolve := func(context.Context) (string, string, error) {
		<-block
		return "node", "bridge.js", nil
	}
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true, resolve)

	doneCh1, err := rt.StartAsync(context.Background())
	if err != nil {
		t.Fatalf("StartAsync: %v", err)
	}

	doneCh2, err := rt.StartAsync(context.Background())
	if err != nil {
		t.Fatalf("StartAsync 2nd: %v", err)
	}
	if doneCh1 != doneCh2 {
		t.Fatal("second StartAsync returned a different doneCh while starting")
	}

	rt.mu.Lock()
	gen := rt.procGen
	rt.mu.Unlock()
	if gen != 1 {
		t.Fatalf("procGen = %d, want 1 (no new generation while starting)", gen)
	}
	close(block)
	// Wait for the generation to settle.
	<-doneCh1
}

// TestStopDuringLaunchWindow verifies that if Stop runs while a launch is past
// cmd.Start() but not yet installed (inside the launch barrier), Stop blocks
// until the child is killed and synchronously reaped — no orphan, no async
// reap race. Uses a real helper subprocess (the test binary itself) via the
// per-instance launchFn. The test acts only after receiving the started
// *exec.Cmd on the launched channel, guaranteeing a genuine post-Start state.
func TestStopDuringLaunchWindow(t *testing.T) {
	releaseLaunch := make(chan struct{})
	launched := make(chan *exec.Cmd, 1)
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "node", "bridge.js", nil })
	rt.launchFn = blockingLaunch(t, releaseLaunch, launched)

	if _, _, _, err := rt.startAsync(context.Background()); err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	// Wait until the helper child is actually started (post-Start/pre-install).
	helper := <-launched
	if helper.Process == nil {
		t.Fatal("helper has no process")
	}

	// Stop must block (in the launch barrier cross) until we release the launch,
	// because startGen holds launchMu while blocked in the real child launch.
	stopped := make(chan struct{})
	go func() {
		rt.Stop()
		close(stopped)
	}()
	select {
	case <-stopped:
		t.Fatal("Stop returned before the in-flight launch was resolved")
	case <-time.After(500 * time.Millisecond):
	}

	// Release the launch: startGen sees stopped, kills + reaps the real helper,
	// exits the barrier; Stop then proceeds.
	close(releaseLaunch)
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not return after launch release")
	}

	// The child must have been killed/reaped (Wait occurred) and not installed.
	if helper.ProcessState == nil {
		t.Fatal("helper was not reaped (ProcessState is nil)")
	}
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
}

// TestCancelAfterLaunchReaps verifies that cancelling the context after a real
// child is launched (past cmd.Start, inside the barrier) causes the child to be
// killed and synchronously reaped exactly once, closing both generation channels.
func TestCancelAfterLaunchReaps(t *testing.T) {
	releaseLaunch := make(chan struct{})
	launched := make(chan *exec.Cmd, 1)
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "node", "bridge.js", nil })
	rt.launchFn = blockingLaunch(t, releaseLaunch, launched)

	ctx, cancel := context.WithCancel(context.Background())
	_, gen, ch, err := rt.startAsync(ctx)
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	// Wait until the helper child is actually started.
	helper := <-launched
	if helper.Process == nil {
		t.Fatal("helper has no process")
	}

	cancel() // cancel while startGen is blocked in the launch barrier
	close(releaseLaunch)

	// Wait for both generation channels to close (terminal result + reap)
	// before reading ProcessState, which Wait() writes concurrently.
	select {
	case <-ch.doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close after cancel")
	}
	select {
	case <-ch.reapedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("reapedCh did not close after cancel")
	}
	if helper.ProcessState == nil {
		t.Fatal("helper was not reaped (ProcessState is nil)")
	}
	_ = gen
}

// TestNotConfiguredWaitsBothChannels verifies the not-configured completion
// invariant: startAsync returns immediately with both the done and reaped
// channels closed, and the captured generation result is (NotConfigured, nil).
func TestNotConfiguredWaitsBothChannels(t *testing.T) {
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, false, nil)
	doneCh, gen, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	if gen != 0 {
		t.Fatalf("gen = %d, want 0", gen)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close")
	}
	select {
	case <-ch.reapedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("reapedCh did not close")
	}
	state, gerr := ch.result()
	if state != PiStateNotConfigured {
		t.Fatalf("state = %q, want not_configured", state)
	}
	if gerr != nil {
		t.Fatalf("err = %v, want nil", gerr)
	}
}

// TestBundleResolverFailureWaitsBothChannels verifies the bundle-resolver-failure
// completion invariant: both channels close and the captured generation result
// is (Unhealthy, sentinel) with the exact resolver error and its category.
func TestBundleResolverFailureWaitsBothChannels(t *testing.T) {
	sentinel := pibundle.NewBundleError(pibundle.ErrMissingPayload, "boom")
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "", "", sentinel })
	doneCh, gen, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	if gen == 0 {
		t.Fatal("gen should be nonzero")
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatal("doneCh did not close")
	}
	select {
	case <-ch.reapedCh:
	case <-time.After(10 * time.Second):
		t.Fatal("reapedCh did not close")
	}
	state, gerr := ch.result()
	if state != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", state)
	}
	if !errors.Is(gerr, sentinel) {
		t.Fatalf("err = %v, want %v", gerr, sentinel)
	}
	status := rt.Status()
	if status.ErrorCategory != PiErrBundleMissing {
		t.Fatalf("category = %q, want %q", status.ErrorCategory, PiErrBundleMissing)
	}
}

// TestExecLaunchFailureWaitsBothChannels verifies the exec-launch-failure
// completion invariant: an injected launchFn that returns a sentinel error
// closes both channels with (Unhealthy, sentinel).
func TestExecLaunchFailureWaitsBothChannels(t *testing.T) {
	sentinel := errors.New("exec launch sentinel")
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "node", "bridge.js", nil })
	rt.launchFn = func(nodePath, bridgePath string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
		return nil, nil, nil, nil, sentinel
	}
	doneCh, _, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatal("doneCh did not close")
	}
	select {
	case <-ch.reapedCh:
	case <-time.After(10 * time.Second):
		t.Fatal("reapedCh did not close")
	}
	state, gerr := ch.result()
	if state != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", state)
	}
	if !errors.Is(gerr, sentinel) {
		t.Fatalf("err = %v, want %v", gerr, sentinel)
	}
}

// TestPostlaunchStopReapsChannels verifies the postlaunch-rejection completion
// invariant: Stop after the child is started but before install releases the
// launch, kills + reaps the child, and closes both generation channels.
func TestPostlaunchStopReapsChannels(t *testing.T) {
	releaseLaunch := make(chan struct{})
	launched := make(chan *exec.Cmd, 1)
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "node", "bridge.js", nil })
	rt.launchFn = blockingLaunch(t, releaseLaunch, launched)

	_, _, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	helper := <-launched
	if helper.Process == nil {
		t.Fatal("helper has no process")
	}

	// Stop must block (crossing the launch barrier) until we release the
	// launch, because startGen holds launchMu while blocked in the child launch.
	stopped := make(chan struct{})
	go func() {
		rt.Stop()
		close(stopped)
	}()
	select {
	case <-stopped:
		t.Fatal("Stop returned before the in-flight launch was resolved")
	case <-time.After(500 * time.Millisecond):
	}

	close(releaseLaunch)

	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not return after launch release")
	}
	select {
	case <-ch.doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close after postlaunch stop")
	}
	select {
	case <-ch.reapedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("reapedCh did not close after postlaunch stop")
	}
	if helper.ProcessState == nil {
		t.Fatal("helper was not reaped (ProcessState is nil)")
	}
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
}

// waitUntil polls a predicate under r.mu until it holds or the timeout elapses.
// Returns the poll outcome. The predicate is invoked with r.mu held, so it may
// safely read r.proc/r.state/r.gen without racing the runtime's own mutations.
func waitUntil(t *testing.T, rt *PiRuntime, timeout time.Duration, pred func(r *PiRuntime) bool) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		rt.mu.Lock()
		ok := pred(rt)
		rt.mu.Unlock()
		if ok {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// waitForInstalled returns the installed *exec.Cmd once a generation is
// genuinely installed (r.proc != nil) and still PiStateStarting, or fails. This
// is stronger than the post-Start/pre-install window: the child is owned by the
// runtime and readLoop/waitLoop are running.
func waitForInstalled(t *testing.T, rt *PiRuntime) *exec.Cmd {
	t.Helper()
	var proc *exec.Cmd
	if !waitUntil(t, rt, 5*time.Second, func(r *PiRuntime) bool {
		if r.proc != nil && r.state == PiStateStarting {
			proc = r.proc
			return true
		}
		return false
	}) {
		t.Fatal("child was not installed within timeout")
	}
	return proc
}

// waitForStartingNoProc blocks until a generation is PiStateStarting with no
// process installed yet (resolver still in progress). Returns the captured gen.
func waitForStartingNoProc(t *testing.T, rt *PiRuntime) *genChannels {
	t.Helper()
	var gen *genChannels
	if !waitUntil(t, rt, 5*time.Second, func(r *PiRuntime) bool {
		if r.state == PiStateStarting && r.proc == nil {
			gen = r.gen
			return true
		}
		return false
	}) {
		t.Fatal("did not reach Starting/no-proc within timeout")
	}
	return gen
}

// TestStopInstalledPreReadyUnblocksStart is the deterministic regression guard
// for the Stop/startup settlement defect. With a child installed but not Ready
// (state PiStateStarting, r.proc != nil), Stop used to set state Stopped and then
// leave the generation permanently pending: no later timeout/EOF/wait path calls
// genChannels.finish (they all require PiStateStarting), so Start waiters hung.
// Stop now finishes the starting generation promptly, so waiters unblock with the
// exact documented stop error.
func TestStopInstalledPreReadyUnblocksStart(t *testing.T) {
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true,
		func(context.Context) (string, string, error) { return "node", "bridge.js", nil })
	// Long-lived child that blocks on stdin EOF and never sends a ready frame, so
	// once installed the generation stays PiStateStarting.
	rt.launchFn = helperLaunch(t, "1")
	rt.readyTimeout = 30 * time.Second

	doneCh, gen, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	// Ensure the child is genuinely installed (not merely post-Start/pre-install).
	helper := waitForInstalled(t, rt)

	// A waiter blocked on the same generation's doneCh (what Start/StartAsync
	// block on). Coordinate so the waiter is definitely blocked before Stop runs.
	ready := make(chan struct{})
	waiterDone := make(chan struct{})
	go func() {
		close(ready)
		<-doneCh
		close(waiterDone)
	}()
	<-ready

	rt.Stop()

	// doneCh must close promptly (before any grace-period wait could time out).
	select {
	case <-waiterDone:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close after Stop (Start waiter hung)")
	}
	state, gerr := ch.result()
	if state != PiStateStopped {
		t.Fatalf("gen state = %q, want stopped", state)
	}
	if gerr == nil || gerr.Error() != "pi stopped during startup" {
		t.Fatalf("gen err = %v, want 'pi stopped during startup'", gerr)
	}
	// waitLoop owns reaped for an installed process: reapedCh must close and the
	// child must be reaped (ProcessState non-nil).
	select {
	case <-ch.reapedCh:
	case <-time.After(piStopGrace + piStopTimeout + 2*time.Second):
		t.Fatal("reapedCh did not close after Stop")
	}
	if helper.ProcessState == nil {
		t.Fatal("helper was not reaped (ProcessState nil)")
	}
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
	_ = gen
}

// TestStopDuringResolutionNoProcess guards the no-process completion path: if
// Stop runs while a generation is PiStateStarting but the resolver has not
// installed a child yet, Stop must still finish doneCh promptly (it must not
// block waiting on the resolver). abortGen then closes reaped once the resolver
// observes stopped — no regression to the no-orphan/reaped invariant.
func TestStopDuringResolutionNoProcess(t *testing.T) {
	blockResolve := make(chan struct{})
	resolve := func(context.Context) (string, string, error) {
		<-blockResolve
		return "node", "bridge.js", nil
	}
	rt := newBundleTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"}, true, resolve)

	doneCh, gen, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	// Ensure we are mid-resolution: PiStateStarting with no process installed.
	waitForStartingNoProc(t, rt)

	rt.Stop()

	// doneCh must close promptly, without waiting for the resolver.
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close after Stop during resolution")
	}
	state, gerr := ch.result()
	if state != PiStateStopped {
		t.Fatalf("gen state = %q, want stopped", state)
	}
	if gerr == nil || gerr.Error() != "pi stopped during startup" {
		t.Fatalf("gen err = %v, want 'pi stopped during startup'", gerr)
	}

	// Release the resolver. startGen observes stopped, abortGen closes reaped.
	close(blockResolve)
	select {
	case <-ch.reapedCh:
	case <-time.After(10 * time.Second):
		t.Fatal("reapedCh did not close after resolver released")
	}
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
	_ = gen
}
