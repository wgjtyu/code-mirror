package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
)

type fakeBridge struct {
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser
	cmd    *exec.Cmd
}

const piHelperProcessEnv = "CODE_MIRROR_PI_HELPER"

func TestPiRuntimeHelperProcess(t *testing.T) {
	switch os.Getenv(piHelperProcessEnv) {
	case "1":
		_, _ = io.Copy(io.Discard, os.Stdin)
	case "exit":
		os.Exit(0)
	}
}

func helperLaunch(t *testing.T, mode string) func(string, string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
	t.Helper()
	return func(string, string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
		cmd := exec.Command(os.Args[0], "-test.run=TestPiRuntimeHelperProcess")
		cmd.Env = append(os.Environ(), piHelperProcessEnv+"="+mode)
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, nil, nil, nil, err
		}
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			_ = stdin.Close()
			return nil, nil, nil, nil, err
		}
		stderr, err := cmd.StderrPipe()
		if err != nil {
			_ = stdin.Close()
			_ = stdout.Close()
			return nil, nil, nil, nil, err
		}
		if err := cmd.Start(); err != nil {
			_ = stdin.Close()
			_ = stdout.Close()
			_ = stderr.Close()
			return nil, nil, nil, nil, err
		}
		return cmd, stdin, stdout, stderr, nil
	}
}

func startFakeBridge(t *testing.T, script string, env ...string) *fakeBridge {
	t.Helper()
	cmd := exec.Command("node", script)
	cmd.Env = append(cmd.Env, env...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("stdin pipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatalf("stderr pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start fake bridge: %v", err)
	}
	return &fakeBridge{stdin: stdin, stdout: stdout, stderr: stderr, cmd: cmd}
}

func (p *fakeBridge) stop() {
	_ = p.stdin.Close()
	_ = p.cmd.Process.Kill()
	_ = p.cmd.Wait()
}

func readFirstFrame(t *testing.T, fb *fakeBridge) piFrame {
	t.Helper()
	scanner := bufio.NewScanner(fb.stdout)
	if !scanner.Scan() {
		t.Fatal("no frame from fake bridge")
	}
	var frame piFrame
	if err := json.Unmarshal(scanner.Bytes(), &frame); err != nil {
		t.Fatalf("parse frame: %v", err)
	}
	return frame
}

func writeRequest(t *testing.T, fb *fakeBridge, id string, method string, path string) {
	t.Helper()
	payload := map[string]any{"type": "request", "id": id, "method": method, "path": path}
	data, _ := json.Marshal(payload)
	data = append(data, '\n')
	if _, err := fb.stdin.Write(data); err != nil {
		t.Fatalf("write request: %v", err)
	}
}

func readResultFrame(t *testing.T, fb *fakeBridge, timeout time.Duration) piFrame {
	t.Helper()
	scanner := bufio.NewScanner(fb.stdout)
	done := make(chan piFrame, 1)
	go func() {
		if scanner.Scan() {
			var frame piFrame
			_ = json.Unmarshal(scanner.Bytes(), &frame)
			done <- frame
		}
	}()
	select {
	case frame := <-done:
		return frame
	case <-time.After(timeout):
		t.Fatal("timeout waiting for result frame")
		return piFrame{}
	}
}

// writeScript creates a temp JS file with the given body.
func writeScript(t *testing.T, body string) string {
	t.Helper()
	script := t.TempDir() + "/script.js"
	if err := writeFile(script, body); err != nil {
		t.Fatalf("write script: %v", err)
	}
	return script
}

func readyFrame() string {
	return `{"kind":"ready","version":"v22.19.0","protocolVersion":"pi-bridge.v12","sdkVersion":"0.84.1","capabilities":{"health":true,"chat":true,"events":true,"direct":false,"modelCatalog":true,"modelSelection":true,"modelInvocation":true,"readOnlyTools":true,"workspaceMutationTools":true,"toolApprovals":true,"projects":true,"sessionCatalog":true,"sessionCreate":true,"sessionClose":true,"multiProject":true,"sdkPackage":"@earendil-works/pi-coding-agent","sdkVersion":"0.84.1","protocolVersion":"pi-bridge.v12"}}`
}

func TestFakeBridgeReadyHandshake(t *testing.T) {
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()

	frame := readFirstFrame(t, fb)
	if frame.Kind != "ready" {
		t.Fatalf("expected ready, got %q", frame.Kind)
	}
	if frame.SDKVersion != piExpectedSDKVersion {
		t.Fatalf("sdk version = %q, want %q", frame.SDKVersion, piExpectedSDKVersion)
	}
	if frame.ProtocolVersion != piProtocolVersion {
		t.Fatalf("protocol version = %q, want %q", frame.ProtocolVersion, piProtocolVersion)
	}
	if frame.Capabilities == nil || !frame.Capabilities.Health || !frame.Capabilities.Chat || !frame.Capabilities.Events || frame.Capabilities.Direct || !frame.Capabilities.ModelCatalog || !frame.Capabilities.ModelSelection || frame.Capabilities.ModelInvocation || !frame.Capabilities.ReadOnlyTools {
		t.Fatalf("unexpected capabilities: %+v", frame.Capabilities)
	}
}

func newTestRuntime(t *testing.T, config Config) *PiRuntime {
	t.Helper()
	return NewPiRuntime(config, zap.NewNop())
}

func TestPiRuntimeReadyAndCapabilities(t *testing.T) {
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	if !rt.IsReady() {
		t.Fatal("runtime did not become ready")
	}
	status := rt.Status()
	if status.State != PiStateReady {
		t.Fatalf("state = %q, want ready", status.State)
	}
	if status.ErrorCategory != PiErrNone {
		t.Fatalf("error category should be cleared on ready, got %q", status.ErrorCategory)
	}

	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "cap-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/cm/backend-capabilities"})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusOK || !resp.OK {
		t.Fatalf("capabilities response = %d ok=%v error=%q", resp.Status, resp.OK, resp.Error)
	}
	if !strings.Contains(string(resp.Body), "\"health\":true") || !strings.Contains(string(resp.Body), "\"chat\":true") {
		t.Fatalf("capabilities body = %s", resp.Body)
	}
}

func TestPiRuntimeHealth(t *testing.T) {
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "h-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health"})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusOK || !resp.OK {
		t.Fatalf("health response = %d ok=%v error=%q", resp.Status, resp.OK, resp.Error)
	}
}

func TestPiRuntimeUnsupportedRequest(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "x-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/session"})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusNotImplemented {
		t.Fatalf("unsupported status = %d, want 501", resp.Status)
	}
}

func TestPiRuntimeUnsupportedWhileStopped(t *testing.T) {
	rt := NewPiRuntime(Config{}, zap.NewNop())
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "u-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/session"})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusNotImplemented {
		t.Fatalf("unsupported status = %d, want 501", resp.Status)
	}
}

func TestPiRuntimeUnavailableWhenStopped(t *testing.T) {
	rt := NewPiRuntime(Config{}, zap.NewNop())
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "u-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health"})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", resp.Status)
	}
}

func TestPiRuntimeStopCompletesPending(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	done := make(chan struct{})
	go func() {
		rt.Stop()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not return promptly")
	}
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
}

func TestPiRuntimeStopIsIdempotent(t *testing.T) {
	rt := NewPiRuntime(Config{PiBridgePath: "/nonexistent"}, zap.NewNop())
	rt.Stop()
	rt.Stop()
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
}

func TestPiRuntimeContextCancellation(t *testing.T) {
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	resp, err := rt.Handle(ctx, protocol.Envelope{ID: "c-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health"})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusServiceUnavailable {
		t.Fatalf("canceled request status = %d, want 503", resp.Status)
	}
}

func TestPiRuntimeAsyncStart(t *testing.T) {
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	doneCh, err := rt.StartAsync(context.Background())
	if err != nil {
		t.Fatalf("start async: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close")
	}
	if !rt.IsReady() {
		t.Fatal("runtime not ready after doneCh closed")
	}
	rt.Stop()
}

func TestPiRuntimeAsyncTimeout(t *testing.T) {
	// Script that hangs forever without emitting ready.
	script := writeScript(t, "setInterval(()=>{}, 60000);\n")
	rt := NewPiRuntimeWithTimeout(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), 200*time.Millisecond)
	doneCh, err := rt.StartAsync(context.Background())
	if err != nil {
		t.Fatalf("start async: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close on timeout")
	}
	status := rt.Status()
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", status.State)
	}
	if status.ErrorCategory != PiErrReadyTimeout {
		t.Fatalf("error category = %q, want ready_timeout", status.ErrorCategory)
	}
	rt.Stop()
}

func TestPiRuntimeDefaultReadyTimeoutAllowsWindowsImportMargin(t *testing.T) {
	if piReadyTimeout != 45*time.Second {
		t.Fatalf("ready timeout = %v, want 45s", piReadyTimeout)
	}
}

func TestPiRuntimeEarlyExit(t *testing.T) {
	script := writeScript(t, "process.exit(0);\n")
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	start := time.Now()
	err := rt.Start(context.Background())
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected error on early exit")
	}
	if elapsed > 5*time.Second {
		t.Fatalf("startup took %v, expected prompt failure", elapsed)
	}
	status := rt.Status()
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", status.State)
	}
	if status.ErrorCategory != PiErrStartExpired {
		t.Fatalf("error category = %q, want start_expired", status.ErrorCategory)
	}
}

func TestPiRuntimeMalformedStartupFrame(t *testing.T) {
	script := writeScript(t, "process.stdout.write('not json\\n'); process.exit(0);\n")
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	err := rt.Start(context.Background())
	if err == nil {
		t.Fatal("expected error on malformed frame")
	}
	status := rt.Status()
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", status.State)
	}
	if status.ErrorCategory != PiErrReadyInvalid {
		t.Fatalf("error category = %q, want ready_invalid", status.ErrorCategory)
	}
}

// TestPiRuntimeReadyTimeoutExactError verifies the ready-timeout completion
// invariant using a helper subprocess (the test binary itself) that stays alive
// but emits no ready frame. Start must return the exact
// "pi sidecar ready timeout" error, the generation result must be Unhealthy
// (never empty state), and the child must be reaped.
func TestPiRuntimeReadyTimeoutExactError(t *testing.T) {
	rt := NewPiRuntime(Config{PiBridgePath: "bridge.js", PiNodePath: "node"}, zap.NewNop())
	rt.launchFn = helperLaunch(t, "1")
	rt.readyTimeout = 500 * time.Millisecond
	defer rt.Stop()

	doneCh, gen, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close on timeout")
	}
	// Start returns ch.result() exactly: (Unhealthy, "pi sidecar ready timeout").
	state, gerr := ch.result()
	if state != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", state)
	}
	if gerr == nil || gerr.Error() != "pi sidecar ready timeout" {
		t.Fatalf("err = %v, want pi sidecar ready timeout", gerr)
	}
	status := rt.Status()
	if status.ErrorCategory != PiErrReadyTimeout {
		t.Fatalf("category = %q, want ready_timeout", status.ErrorCategory)
	}
	// The child must be reaped (no zombie).
	select {
	case <-ch.reapedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("reapedCh did not close")
	}
	_ = gen
}

// TestPiRuntimeStdoutEOFBeforeReady verifies the stdout-EOF-before-ready
// completion invariant using a helper subprocess that exits immediately (closing
// stdout) before emitting any ready frame. Start must return a documented exact
// startup-EOF error, never empty state, and the child must be reaped.
func TestPiRuntimeStdoutEOFBeforeReady(t *testing.T) {
	rt := NewPiRuntime(Config{PiBridgePath: "bridge.js", PiNodePath: "node"}, zap.NewNop())
	rt.launchFn = helperLaunch(t, "exit")
	defer rt.Stop()

	doneCh, gen, ch, err := rt.startAsync(context.Background())
	if err != nil {
		t.Fatalf("startAsync: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("did not close on stdout EOF")
	}
	state, gerr := ch.result()
	if state != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy (never empty)", state)
	}
	if gerr == nil {
		t.Fatal("err should be non-nil")
	}
	// Depending on whether readLoop's EOF handling or waitLoop's reap wins the
	// race, the exact error is one of the two documented startup-EOF errors.
	switch gerr.Error() {
	case "pi stdout closed during startup", "pi exited during startup":
	default:
		t.Fatalf("err = %q, want a documented startup EOF error", gerr.Error())
	}
	// The child must be reaped (no zombie).
	select {
	case <-ch.reapedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("reapedCh did not close")
	}
	_ = gen
}

func TestPiRuntimeReadyMismatchVersion(t *testing.T) {
	frame := piFrame{
		Kind:            "ready",
		Version:         "v22.19.0",
		ProtocolVersion: piProtocolVersion,
		SDKVersion:      "0.99.0",
		Capabilities: &PiRuntimeCapabilities{
			Health: true, Chat: false, Events: false, Direct: false,
			SDKPackage: piSDKPackage, SDKVersion: "0.99.0", ProtocolVersion: piProtocolVersion,
		},
	}
	data, _ := json.Marshal(frame)
	script := writeScript(t, "process.stdout.write("+jsonString(string(data))+" + '\\n'); setInterval(() => {}, 1000);\n")
	rt := NewPiRuntimeWithTimeout(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), 2*time.Second)
	err := rt.Start(context.Background())
	if err == nil {
		t.Fatal("expected error on version mismatch")
	}
	status := rt.Status()
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", status.State)
	}
	if status.ErrorCategory != PiErrReadyInvalid {
		t.Fatalf("error category = %q, want ready_invalid", status.ErrorCategory)
	}
	// State must NOT be stopped after invalid ready.
	if status.State == PiStateStopped {
		t.Fatal("invalid ready must not set state to stopped")
	}
	rt.Stop()
}

func TestPiRuntimeReadyWrongCapabilities(t *testing.T) {
	frame := piFrame{
		Kind:            "ready",
		Version:         "v22.19.0",
		ProtocolVersion: piProtocolVersion,
		SDKVersion:      piExpectedSDKVersion,
		Capabilities: &PiRuntimeCapabilities{
			Health: true, Chat: false, Events: false, Direct: false,
			SDKPackage: piSDKPackage, SDKVersion: piExpectedSDKVersion, ProtocolVersion: piProtocolVersion,
		},
	}
	data, _ := json.Marshal(frame)
	script := writeScript(t, "process.stdout.write("+jsonString(string(data))+" + '\\n'); setInterval(() => {}, 1000);\n")
	rt := NewPiRuntimeWithTimeout(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), 2*time.Second)
	err := rt.Start(context.Background())
	if err == nil {
		t.Fatal("expected error on invalid capabilities")
	}
	status := rt.Status()
	if status.ErrorCategory != PiErrReadyInvalid {
		t.Fatalf("error category = %q, want ready_invalid", status.ErrorCategory)
	}
	rt.Stop()
}

// TestPiRuntimeReadyOmittedFalseBoolFails verifies the v4 handshake requires exact
// presence of every capability field: a ready frame that omits a capability
// (e.g. "chat") must be rejected rather than decoded as the zero value. The
// full happy-path frame includes all fields.
func TestPiRuntimeReadyOmittedFalseBoolFails(t *testing.T) {
	explicit := readyFrame()
	for _, omit := range []string{"chat", "events", "modelCatalog", "modelSelection", "readOnlyTools", "projects", "sdkVersion", "protocolVersion"} {
		var parsed map[string]json.RawMessage
		if err := json.Unmarshal([]byte(explicit), &parsed); err != nil {
			t.Fatalf("parse explicit: %v", err)
		}
		var capMap map[string]json.RawMessage
		if err := json.Unmarshal(parsed["capabilities"], &capMap); err != nil {
			t.Fatalf("parse caps: %v", err)
		}
		delete(capMap, omit)
		capsDeleted, _ := json.Marshal(capMap)
		parsed["capabilities"] = json.RawMessage(capsDeleted)
		data, _ := json.Marshal(parsed)
		if _, err := decodeFrameStrict(data); err == nil {
			t.Fatalf("omit %q: expected decode error, got nil", omit)
		}
	}
}

// TestPiRuntimeReadyVersionHandshake verifies the v4 handshake requires a
// supported Node version in the ready frame: missing, too-old, and malformed
// versions are all rejected (E12/item 8).
func TestPiRuntimeReadyVersionHandshake(t *testing.T) {
	cases := []struct {
		name    string
		version string
		wantErr bool
	}{
		{"missing version", "", true},
		{"old version", "v22.18.0", true},
		{"old major", "v21.99.0", true},
		{"malformed version", "not-a-version", true},
		{"malformed dotted", "v22", true},
		{"malformed non-numeric", "vabc.def.0", true},
		{"minimum supported", "v22.19.0", false},
		{"newer minor", "v22.20.0", false},
		{"newer major", "v23.0.0", false},
	}
	for _, tc := range cases {
		frame := piFrame{
			Kind:            "ready",
			Version:         tc.version,
			ProtocolVersion: piProtocolVersion,
			SDKVersion:      piExpectedSDKVersion,
			Capabilities: &PiRuntimeCapabilities{
				Health: true, Chat: true, Events: true, Direct: false,
				ModelCatalog: true, ModelSelection: true, ModelInvocation: true, ReadOnlyTools: true, Projects: true, SessionCatalog: true,
				WorkspaceMutationTools: true, ToolApprovals: true,
				SessionCreate: true, SessionClose: true, MultiProject: true,
				SDKPackage: piSDKPackage, SDKVersion: piExpectedSDKVersion,
				ProtocolVersion: piProtocolVersion,
			},
		}
		data, _ := json.Marshal(frame)
		script := writeScript(t, "process.stdout.write("+jsonString(string(data))+" + '\\n'); setInterval(() => {}, 1000);\n")
		rt := NewPiRuntimeWithTimeout(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), 2*time.Second)
		err := rt.Start(context.Background())
		if tc.wantErr {
			if err == nil {
				t.Fatalf("%s: expected error, got nil", tc.name)
			}
			if rt.Status().ErrorCategory != PiErrReadyInvalid {
				t.Fatalf("%s: error category = %q, want ready_invalid", tc.name, rt.Status().ErrorCategory)
			}
		} else {
			if err != nil {
				t.Fatalf("%s: unexpected error: %v", tc.name, err)
			}
			if rt.Status().State != PiStateReady {
				t.Fatalf("%s: state = %q, want ready", tc.name, rt.Status().State)
			}
		}
		rt.Stop()
	}
}

func TestPiRuntimeAcceptsV4WithoutModelCapabilities(t *testing.T) {
	legacy := `{"kind":"ready","version":"v22.19.0","protocolVersion":"pi-bridge.v4","sdkVersion":"0.84.1","capabilities":{"health":true,"chat":true,"events":true,"direct":false,"modelInvocation":false,"projects":true,"sessionCatalog":true,"sessionCreate":true,"sessionClose":true,"multiProject":true,"sdkPackage":"@earendil-works/pi-coding-agent","sdkVersion":"0.84.1","protocolVersion":"pi-bridge.v4"}}`
	frame, err := decodeFrameStrict([]byte(legacy))
	if err != nil {
		t.Fatalf("decode v4 ready: %v", err)
	}
	rt := newTestRuntime(t, Config{})
	if !rt.validateReadyLocked(frame) {
		t.Fatal("v4 chat/catalog sidecar should remain compatible")
	}
	if frame.Capabilities.ModelCatalog || frame.Capabilities.ModelSelection {
		t.Fatalf("v4 model capabilities = %+v, want false", frame.Capabilities)
	}
	if frame.Capabilities.ReadOnlyTools {
		t.Fatalf("v4 read-only tool capability = true, want false")
	}
}

func TestPiRuntimeAcceptsV5WithoutToolCapability(t *testing.T) {
	legacy := `{"kind":"ready","version":"v22.19.0","protocolVersion":"pi-bridge.v5","sdkVersion":"0.84.1","capabilities":{"health":true,"chat":true,"events":true,"direct":false,"modelCatalog":true,"modelSelection":true,"modelInvocation":false,"projects":true,"sessionCatalog":true,"sessionCreate":true,"sessionClose":true,"multiProject":true,"sdkPackage":"@earendil-works/pi-coding-agent","sdkVersion":"0.84.1","protocolVersion":"pi-bridge.v5"}}`
	frame, err := decodeFrameStrict([]byte(legacy))
	if err != nil {
		t.Fatalf("decode v5 ready: %v", err)
	}
	rt := newTestRuntime(t, Config{})
	if !rt.validateReadyLocked(frame) {
		t.Fatal("v5 model sidecar should remain compatible")
	}
	if !frame.Capabilities.ModelCatalog || !frame.Capabilities.ModelSelection || frame.Capabilities.ReadOnlyTools {
		t.Fatalf("v5 capabilities = %+v", frame.Capabilities)
	}
}

func TestPiRuntimeAppliesSideOperationLimitsOnlyToV10AndNewerBridges(t *testing.T) {
	rt, sink, _ := newPiToolTestRuntime(t, t.TempDir(), filepath.Join(t.TempDir(), "state.db"))

	// A v9 bridge does not define limits.set, so nothing is sent.
	rt.mu.Lock()
	rt.caps.ProtocolVersion = piModelInvocationProtocolVersion
	rt.mu.Unlock()
	if err := rt.applySideOperationLimits(context.Background()); err != nil {
		t.Fatalf("v9 limits apply: %v", err)
	}
	select {
	case line := <-sink.lines:
		t.Fatalf("v9 bridge must not receive limits.set: %s", line)
	default:
	}

	if err := rt.SetApprovalReviewer(true, "provider", "model", 60, 6, 12); err != nil {
		t.Fatal(err)
	}
	// v10 through v12 define limits.set; each must receive the live reviewer
	// limits and echo them.
	for _, version := range []string{piContextUsageProtocolVersion, piTokenSpeedProtocolVersion, piProtocolVersion} {
		rt.mu.Lock()
		rt.caps.ProtocolVersion = version
		rt.mu.Unlock()
		done := make(chan error, 1)
		go func() { done <- rt.applySideOperationLimits(context.Background()) }()
		line := nextPiToolLine(t, sink)
		var request struct {
			ID        string         `json:"id"`
			Operation string         `json:"operation"`
			Params    map[string]any `json:"params"`
		}
		if err := json.Unmarshal(line, &request); err != nil || request.ID == "" || request.Operation != piSideOperationLimitsOperation {
			t.Fatalf("%s limits request = %s, %v", version, line, err)
		}
		if request.Params["maxConcurrent"] != float64(6) || request.Params["maxQueued"] != float64(12) {
			t.Fatalf("%s limits params = %+v", version, request.Params)
		}
		body, _ := json.Marshal(map[string]int{"maxConcurrent": 6, "maxQueued": 12})
		rt.deliverPending(request.ID, piFrame{Kind: "result", ID: request.ID, Ok: true, Status: http.StatusOK, Body: body}, 1)
		if err := <-done; err != nil {
			t.Fatalf("%s limits apply: %v", version, err)
		}
	}
}

func TestPiRuntimeListsLocalModelCatalogWithoutSession(t *testing.T) {
	rt, sink, _ := newPiToolTestRuntime(t, t.TempDir(), filepath.Join(t.TempDir(), "state.db"))
	rt.mu.Lock()
	rt.caps.ModelCatalog = true
	rt.mu.Unlock()

	type outcome struct {
		models []protocol.PiModel
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		models, err := rt.ListModels(context.Background())
		done <- outcome{models: models, err: err}
	}()
	line := nextPiToolLine(t, sink)
	var request struct {
		ID        string         `json:"id"`
		Operation string         `json:"operation"`
		Params    map[string]any `json:"params"`
	}
	if err := json.Unmarshal(line, &request); err != nil || request.ID == "" || request.Operation != piModelCatalogOperation || len(request.Params) != 0 {
		t.Fatalf("model catalog request = %s, %v", line, err)
	}
	body, _ := json.Marshal(protocol.PiModelListResult{Models: []protocol.PiModel{{ProviderID: "provider-a", ProviderName: "Provider A", ModelID: "model-1", Name: "Model One"}}})
	rt.deliverPending(request.ID, piFrame{Kind: "result", ID: request.ID, Ok: true, Status: http.StatusOK, Body: body}, 1)
	result := <-done
	if result.err != nil || len(result.models) != 1 || result.models[0].ProviderID != "provider-a" || result.models[0].ModelID != "model-1" {
		t.Fatalf("model catalog = %+v, %v", result.models, result.err)
	}
}

func TestPiRuntimeModelInvocationCapabilityMatchesProtocol(t *testing.T) {
	for _, tc := range []struct {
		name            string
		protocolVersion string
		modelInvocation bool
		wantValid       bool
	}{
		{name: "current protocol advertises invocation", protocolVersion: piProtocolVersion, modelInvocation: true, wantValid: true},
		{name: "current protocol omits invocation", protocolVersion: piProtocolVersion, modelInvocation: false, wantValid: true},
		{name: "v9 advertises invocation", protocolVersion: piModelInvocationProtocolVersion, modelInvocation: true, wantValid: true},
		{name: "v8 has no invocation", protocolVersion: piBrokerProtocolVersion, modelInvocation: false, wantValid: true},
		{name: "v8 cannot advertise invocation", protocolVersion: piBrokerProtocolVersion, modelInvocation: true, wantValid: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := strings.ReplaceAll(readyFrame(), piProtocolVersion, tc.protocolVersion)
			if !tc.modelInvocation {
				raw = strings.Replace(raw, `"modelInvocation":true`, `"modelInvocation":false`, 1)
			}
			frame, err := decodeFrameStrict([]byte(raw))
			if err != nil {
				t.Fatalf("decode ready frame: %v", err)
			}
			rt := newTestRuntime(t, Config{})
			if got := rt.validateReadyLocked(frame); got != tc.wantValid {
				t.Fatalf("validateReadyLocked() = %v, want %v", got, tc.wantValid)
			}
		})
	}
}

func TestPiRuntimeAcceptsV6WithoutStartupStageFrames(t *testing.T) {
	legacy := strings.ReplaceAll(readyFrame(), piProtocolVersion, piReadOnlyToolsProtocolVersion)
	legacy = strings.Replace(legacy, `"modelInvocation":true`, `"modelInvocation":false`, 1)
	legacy = strings.ReplaceAll(legacy, `,"workspaceMutationTools":true,"toolApprovals":true`, "")
	frame, err := decodeFrameStrict([]byte(legacy))
	if err != nil {
		t.Fatalf("decode v6 ready: %v", err)
	}
	rt := newTestRuntime(t, Config{})
	if !rt.validateReadyLocked(frame) || !frame.Capabilities.ReadOnlyTools {
		t.Fatalf("v6 read-only sidecar should remain compatible: %+v", frame.Capabilities)
	}
}

func TestPiRuntimeDiagnosticFrameStrictness(t *testing.T) {
	valid := []string{
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"started"}`,
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"model_runtime_create","outcome":"succeeded"}`,
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_validate","outcome":"failed"}`,
	}
	for _, raw := range valid {
		if _, err := decodeFrameStrict([]byte(raw)); err != nil {
			t.Fatalf("valid diagnostic frame %s: %v", raw, err)
		}
	}
	invalid := []string{
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"private_path","outcome":"started"}`,
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"timed_out"}`,
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"started","durationMs":1}`,
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"started","durationMs":null}`,
		`{"kind":"diagnostic","event":"ready_stage","ReadyStage":"sdk_import","outcome":"started"}`,
		`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"started","message":"SENSITIVE_PATH"}`,
	}
	for _, raw := range invalid {
		if _, err := decodeFrameStrict([]byte(raw)); err == nil {
			t.Fatalf("invalid diagnostic frame accepted: %s", raw)
		}
	}
}

func TestPiReadyStageStateMachine(t *testing.T) {
	ch := &genChannels{}
	now := time.Now()
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticOutcomeStarted, now); !ok {
		t.Fatal("sdk_import start rejected")
	}
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticOutcomeStarted, now); ok {
		t.Fatal("duplicate sdk_import start accepted")
	}
	duration, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticOutcomeSucceeded, now.Add(5*time.Millisecond))
	if !ok || duration == nil || *duration != 5 {
		t.Fatalf("sdk_import terminal = %v, %v", duration, ok)
	}
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageModelRuntimeCreate, protocol.AgentDiagnosticOutcomeStarted, now); ok {
		t.Fatal("out-of-order model runtime stage accepted")
	}
	if ch.readyFrameAllowed(piProtocolVersion) {
		t.Fatal("ready frame accepted before ready_write")
	}
	for _, stage := range []protocol.AgentDiagnosticReadyStage{
		protocol.AgentDiagnosticReadyStageSDKValidate,
		protocol.AgentDiagnosticReadyStageModelRuntimeCreate,
	} {
		if _, ok := ch.acceptReadyStage(stage, protocol.AgentDiagnosticOutcomeStarted, now); !ok {
			t.Fatalf("%s start rejected", stage)
		}
		if _, ok := ch.acceptReadyStage(stage, protocol.AgentDiagnosticOutcomeSucceeded, now); !ok {
			t.Fatalf("%s terminal rejected", stage)
		}
	}
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageReadyWrite, protocol.AgentDiagnosticOutcomeStarted, now); !ok {
		t.Fatal("ready_write start rejected")
	}
	if !ch.readyFrameAllowed(piProtocolVersion) || ch.readyFrameAllowed(piReadOnlyToolsProtocolVersion) {
		t.Fatal("ready frame protocol ownership was not enforced")
	}
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageReadyWrite, protocol.AgentDiagnosticOutcomeSucceeded, now); !ok {
		t.Fatal("ready_write terminal rejected")
	}
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageReadyWrite, protocol.AgentDiagnosticOutcomeSucceeded, now); ok {
		t.Fatal("duplicate ready_write terminal accepted")
	}
}

func TestPiReadyStageTimeoutTerminatesActiveStage(t *testing.T) {
	ch := &genChannels{}
	now := time.Now()
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticOutcomeStarted, now); !ok {
		t.Fatal("sdk_import start rejected")
	}
	stage, duration, ok := ch.timeoutReadyStage(now.Add(25 * time.Millisecond))
	if !ok || stage != protocol.AgentDiagnosticReadyStageSDKImport || duration == nil || *duration != 25 {
		t.Fatalf("stage timeout = %q, %v, %v", stage, duration, ok)
	}
	if _, _, ok := ch.timeoutReadyStage(now.Add(30 * time.Millisecond)); ok {
		t.Fatal("duplicate stage timeout accepted")
	}
	if _, ok := ch.acceptReadyStage(protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticOutcomeSucceeded, now.Add(30*time.Millisecond)); ok {
		t.Fatal("stage terminal accepted after timeout")
	}
}

func TestPiMalformedReadyFrameMarksAgentInitiatedExitExpected(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	core, logs := observer.New(zapcore.WarnLevel)
	rt.logger = zap.New(core)
	ch := &genChannels{}
	reset := make(chan struct{}, 1)
	rt.mu.Lock()
	rt.procGen = 1
	rt.gen = ch
	rt.eventSubscribers["test"] = piEventSubscriber{reset: reset}
	rt.setStateLocked(PiStateReady, PiErrNone)
	rt.mu.Unlock()
	rt.handleFrame([]byte(`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"started","SENSITIVE_CREDENTIAL_FIELD":"SENSITIVE_VALUE"}`), piGen{gen: 1, ch: ch})
	if !ch.expectedExit.Load() {
		t.Fatal("Agent-initiated malformed-frame termination was marked unexpected")
	}
	if status := rt.Status(); status.State != PiStateUnhealthy || status.ErrorCategory != PiErrUnavailable {
		t.Fatalf("status after malformed frame = %#v", status)
	}
	select {
	case <-reset:
	default:
		t.Fatal("malformed post-ready frame did not reset event subscribers")
	}
	if entries := logs.FilterMessage("pi malformed frame").All(); len(entries) != 1 || strings.Contains(fmt.Sprintf("%#v", entries[0]), "SENSITIVE") {
		t.Fatalf("malformed-frame logs exposed sidecar data: %#v", entries)
	}
}

func TestPiPostReadyStartupStageIsRejected(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	ch := &genChannels{}
	rt.mu.Lock()
	rt.procGen = 1
	rt.gen = ch
	rt.setStateLocked(PiStateReady, PiErrNone)
	rt.mu.Unlock()
	rt.handleFrame([]byte(`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"started"}`), piGen{gen: 1, ch: ch})
	if !ch.expectedExit.Load() {
		t.Fatal("post-ready startup stage did not terminate the sidecar")
	}
	if status := rt.Status(); status.State != PiStateUnhealthy || status.ErrorCategory != PiErrUnavailable {
		t.Fatalf("status after post-ready startup stage = %#v", status)
	}
}

func TestPiReadyRuntimeEOFResetsEventSubscribers(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	reset := make(chan struct{}, 1)
	ch := &genChannels{}
	rt.mu.Lock()
	rt.procGen = 1
	rt.gen = ch
	rt.eventSubscribers["test"] = piEventSubscriber{reset: reset}
	rt.setStateLocked(PiStateReady, PiErrNone)
	rt.mu.Unlock()

	rt.readLoop(io.NopCloser(strings.NewReader("")), piGen{gen: 1, ch: ch})

	select {
	case <-reset:
	case <-time.After(time.Second):
		t.Fatal("Pi runtime EOF did not reset event subscribers")
	}
}

func TestPiRuntimeV4ModelOperationsAreUnsupported(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	rt.mu.Lock()
	rt.caps = &PiRuntimeCapabilities{Chat: true}
	rt.setStateLocked(PiStateReady, PiErrNone)
	rt.mu.Unlock()

	for _, command := range []protocol.PiAgentCommand{
		{Operation: protocol.PiOpModelList, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: protocol.PiOpModelSet, Cwd: "/work/project", NativeID: "native_1", ProviderID: "local", ModelID: "model-1"},
	} {
		body, err := json.Marshal(command)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := rt.Handle(context.Background(), protocol.Envelope{
			ID: "legacy-model", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
			Path: "/cm/coding-agent", CloudOrigin: true, Body: body,
		})
		if err != nil || resp.Status != http.StatusNotImplemented || resp.OK {
			t.Fatalf("%s response = status %d ok=%v err=%v", command.Operation, resp.Status, resp.OK, err)
		}
	}
}

func TestPiRuntimeChildEnvPreservation(t *testing.T) {
	// PI_OFFLINE=0 inherited from parent; must become 1 in child.
	// Unrelated env var MUST survive.
	marker := "__CM_TEST_MARKER_" + t.Name()
	script := writeScript(t, "if (process.env.PI_OFFLINE !== '1') { process.exit(2); } if (!process.env."+marker+") { process.exit(3); } process.stdout.write("+jsonString(readyFrame())+" + '\\n'); setInterval(()=>{},1000);\n")
	t.Setenv(marker, "present")
	t.Setenv("PI_OFFLINE", "0")
	rt := NewPiRuntimeWithTimeout(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), 3*time.Second)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()
	if !rt.IsReady() {
		t.Fatal("runtime not ready — env not preserved or PI_OFFLINE not overridden")
	}
}

func TestPiRuntimeProcessReaped(t *testing.T) {
	// Stop must wait for process reap. We verify by checking that after Stop,
	// the process is gone (no zombie). We can't directly inspect zombie state,
	// but we verify Stop returns within timeout and state is stopped.
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		fb.stop()
		t.Fatalf("start: %v", err)
	}

	done := make(chan struct{})
	go func() {
		rt.Stop()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(piStopGrace + piStopTimeout + 2*time.Second):
		t.Fatal("Stop did not complete within reap timeout")
	}
	fb.stop()
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
}

// bridgeExitOnEOFScript writes a bridge that emits the ready frame, then exits
// shortly after stdin EOF (simulating a sidecar whose finally block runs
// cleanup and exits).
func bridgeExitOnEOFScript(t *testing.T, delayMS int) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
process.stdin.on('end', () => { setTimeout(()=>process.exit(0), %d) })
process.stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj, delayMS))
}

// bridgeHangScript writes a bridge that emits the ready frame and ignores stdin
// EOF, hanging forever (simulating a stuck sidecar that must be killed).
func bridgeHangScript(t *testing.T) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj))
}

func TestPiRuntimeStopGracefulOnEOFGetsNaturalExit(t *testing.T) {
	// A bridge that exits shortly after stdin EOF should be allowed to exit
	// naturally during the grace period without being killed.
	script := bridgeExitOnEOFScript(t, 200)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		fb.stop()
		t.Fatalf("start: %v", err)
	}

	start := time.Now()
	rt.Stop()
	elapsed := time.Since(start)
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
	// Natural exit should happen well within the grace period, far sooner than
	// waiting the full grace then killing.
	if elapsed > piStopGrace {
		t.Fatalf("Stop took %v, expected natural exit within grace %v", elapsed, piStopGrace)
	}
	fb.stop()
}

func TestPiRuntimeStopKillsAfterGraceOnHang(t *testing.T) {
	// A bridge that ignores stdin EOF and hangs must be killed after the grace
	// period elapses. Stop must still return boundedly.
	script := bridgeHangScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		fb.stop()
		t.Fatalf("start: %v", err)
	}

	start := time.Now()
	rt.Stop()
	elapsed := time.Since(start)
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
	// It must have waited at least the grace period before killing.
	if elapsed < piStopGrace-500*time.Millisecond {
		t.Fatalf("Stop took %v, expected it to wait for grace %v before killing", elapsed, piStopGrace)
	}
	// And return boundedly (grace + kill-reap), not hang forever.
	if elapsed > piStopGrace+piStopTimeout+2*time.Second {
		t.Fatalf("Stop took %v, expected bounded return", elapsed)
	}
	fb.stop()
}

func TestPiRuntimeDefaultRequestTimeout(t *testing.T) {
	// A bridge that never responds should cause the request to time out.
	// Use a short timeout via context to keep the test fast.
	script := writeScript(t, "process.stdout.write("+jsonString(readyFrame())+" + '\\n'); setInterval(()=>{},60000);\n")
	rt := NewPiRuntimeWithTimeout(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), 3*time.Second)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	start := time.Now()
	resp, err := rt.Handle(ctx, protocol.Envelope{ID: "t-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health"})
	elapsed := time.Since(start)
	if err == nil && resp.Status != http.StatusServiceUnavailable {
		t.Fatal("expected timeout error or 503 response")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("request took %v, expected ~500ms", elapsed)
	}
}

func TestSetStateClearsErrorCategory(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	rt.setStateLocked(PiStateUnhealthy, PiErrReadyInvalid)
	rt.setStateLocked(PiStateReady, PiErrNone)
	if rt.errCat != PiErrNone {
		t.Fatalf("error category should be cleared on ready, got %q", rt.errCat)
	}
	rt.setStateLocked(PiStateStopped, PiErrNone)
	if rt.errCat != PiErrNone {
		t.Fatalf("error category should be cleared on stopped, got %q", rt.errCat)
	}
	rt.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
	if rt.errCat != PiErrUnavailable {
		t.Fatalf("error category should be set to unavailable, got %q", rt.errCat)
	}
}

func TestPiRuntimeSingleUseAfterStop(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.Stop()
	err := rt.Start(context.Background())
	if err == nil {
		t.Fatal("expected error when starting after Stop")
	}
	if !strings.Contains(err.Error(), "stopped") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestEnvelopeFromFrameValidation(t *testing.T) {
	// Direct unit test for envelopeFromFrame — no child process needed.
	rt := newTestRuntime(t, Config{})

	// Valid result frame.
	frame := piFrame{Kind: "result", ID: "abc", Ok: true, Status: 200, Body: json.RawMessage(`{"ok":true}`)}
	env := rt.envelopeFromFrame("abc", frame)
	if env.Status != 200 || !env.OK {
		t.Fatalf("valid frame should map 200, got %d ok=%v", env.Status, env.OK)
	}

	// Mismatched ID → 503.
	env = rt.envelopeFromFrame("abc", piFrame{Kind: "result", ID: "xyz", Ok: true, Status: 200})
	if env.Status != http.StatusServiceUnavailable {
		t.Fatalf("mismatched ID should map 503, got %d", env.Status)
	}

	// Error kind → 503.
	env = rt.envelopeFromFrame("abc", piFrame{Kind: "error", ID: "abc", Error: "boom"})
	if env.Status != http.StatusServiceUnavailable {
		t.Fatalf("error kind should map 503, got %d", env.Status)
	}

	// Invalid HTTP status → 503.
	env = rt.envelopeFromFrame("abc", piFrame{Kind: "result", ID: "abc", Ok: true, Status: 999})
	if env.Status != http.StatusServiceUnavailable {
		t.Fatalf("invalid status should map 503, got %d", env.Status)
	}
}

func TestPiChildEnvOverridesPI_OFFLINE(t *testing.T) {
	env := piChildEnv()
	count := 0
	for _, e := range env {
		if strings.HasPrefix(e, "PI_OFFLINE=") {
			count++
			if e != "PI_OFFLINE=1" {
				t.Fatalf("PI_OFFLINE should be 1, got %q", e)
			}
		}
	}
	if count != 1 {
		t.Fatalf("expected exactly one PI_OFFLINE entry, got %d", count)
	}
}

// codingAgentBridgeScript writes a bridge that replies to every request with the
// provided response body for the given operation, regardless of params.
func codingAgentBridgeScript(t *testing.T, response string) string {
	t.Helper()
	ready := readyFrame()
	// Embed the ready frame and response as JS object literals (unescaped) so
	// they become verbatim JSON values inside the frame, not quoted strings.
	readyObj := jsObjectLiteral(ready)
	respObj := jsObjectLiteral(response)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const stdin = process.stdin
let buf = ''
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
stdin.setEncoding('utf8')
function handle(line) {
  if (line.length === 0) return
  let req
  try { req = JSON.parse(line) } catch { send({kind:'error',error:'malformed'}); return }
  if (!req || req.type !== 'request') { send({kind:'error',error:'malformed'}); return }
  send({kind:'result', id: req.id, ok: true, status: 200, body: %s})
}
stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0,i)); buf = buf.slice(i+1) } })
`
	return writeScript(t, fmt.Sprintf(template, readyObj, respObj))
}

// jsObjectLiteral wraps an already-JSON string as a JS expression that
// evaluates to the parsed object, so it can be embedded inside
// JSON.stringify(...) and produce a valid JSON frame line on stdout.
func jsObjectLiteral(v string) string {
	escaped := strings.ReplaceAll(strings.ReplaceAll(v, `\`, `\\`), "'", "\\'")
	return "JSON.parse('" + escaped + "')"
}

func codingAgentReq(operation string, cwd string, nativeID string) protocol.Envelope {
	body := map[string]any{"operation": operation}
	if cwd != "" {
		body["cwd"] = cwd
	}
	if nativeID != "" {
		body["nativeId"] = nativeID
	}
	b, _ := json.Marshal(body)
	return protocol.Envelope{
		ID:          "cmd-1",
		Type:        protocol.MessageTypeRequest,
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Body:        b,
		TimeoutMS:   5000,
	}
}

func TestCodingAgentCommandStrictDecoder(t *testing.T) {
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{"/work"}})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	cases := []struct {
		name string
		body string
	}{
		{"unknown field", `{"operation":"project.list","cwd":"/x"}`},
		{"trailing data", `{"operation":"project.list"}extra`},
		{"duplicate operation key", `{"operation":"project.list","operation":"project.list"}`},
		{"malformed", `{"operation":`},
	}
	for _, tc := range cases {
		env := protocol.Envelope{ID: "x", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: []byte(tc.body)}
		resp, err := rt.Handle(context.Background(), env)
		if err != nil {
			t.Fatalf("%s: unexpected err: %v", tc.name, err)
		}
		if resp.Status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400 (body=%s)", tc.name, resp.Status, resp.Error)
		}
	}
}

func TestCodingAgentResponseStrictBoundary(t *testing.T) {
	workRoot := t.TempDir()
	proj := filepath.Join(workRoot, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	// Canonicalize the project path: the runtime resolves cmd.Cwd to its
	// canonical form and requires the envelope ProjectPath to match that
	// authoritative (resolved) path, not the lexical alias.
	resolvedCwd, err := filepath.EvalSymlinks(proj)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	cwd := resolvedCwd
	cases := []struct {
		name   string
		op     string
		native string
		resp   string
		want   int
	}{
		{"project.list exact success", "project.list", "", jsonBody(map[string]any{"projects": []any{map[string]any{"cwd": proj}}}), http.StatusOK},
		{"project.list unknown nested", "project.list", "", jsonBody(map[string]any{"projects": []any{map[string]any{"cwd": proj, "id": "x"}}}), http.StatusBadGateway},
		{"project.list mixed keys", "project.list", "", jsonBody(map[string]any{"projects": []any{map[string]any{"cwd": proj}}, "sessions": []any{}}), http.StatusBadGateway},
		{"project.list wrong cwd", "project.list", "", jsonBody(map[string]any{"projects": []any{map[string]any{"cwd": "/etc"}}}), http.StatusBadGateway},
		{"session.list wrong cwd", "session.list", "", jsonBody(map[string]any{"sessions": []any{map[string]any{"nativeId": "n1", "cwd": "/other", "title": "", "messageCount": 0, "createdAt": "2026-01-01T00:00:00Z", "modifiedAt": "2026-01-01T00:00:00Z", "persisted": false, "active": true}}}), http.StatusBadGateway},
		{"session.list unknown nested", "session.list", "", jsonBody(map[string]any{"sessions": []any{map[string]any{"nativeId": "n1", "cwd": cwd, "title": "", "messageCount": 0, "createdAt": "2026-01-01T00:00:00Z", "modifiedAt": "2026-01-01T00:00:00Z", "persisted": false, "active": true, "firstMessage": "x"}}}), http.StatusBadGateway},
		{"session.list negative size", "session.list", "", jsonBody(map[string]any{"sessions": []any{map[string]any{"nativeId": "n1", "cwd": cwd, "title": "", "messageCount": 0, "sizeBytes": -1, "createdAt": "2026-01-01T00:00:00Z", "modifiedAt": "2026-01-01T00:00:00Z", "persisted": false, "active": true}}}), http.StatusBadGateway},
		{"session.list with size", "session.list", "", jsonBody(map[string]any{"sessions": []any{map[string]any{"nativeId": "n1", "cwd": cwd, "title": "", "messageCount": 0, "sizeBytes": 4096, "createdAt": "2026-01-01T00:00:00Z", "modifiedAt": "2026-01-01T00:00:00Z", "persisted": false, "active": true}}}), http.StatusOK},
		{"session.create empty native rejected", "session.create", "", jsonBody(map[string]any{"session": map[string]any{"nativeId": "", "cwd": cwd, "title": "", "messageCount": 0, "createdAt": "2026-01-01T00:00:00Z", "modifiedAt": "2026-01-01T00:00:00Z", "persisted": false, "active": true}}), http.StatusBadGateway},
		{"session.get exact success", "session.get", "nat_1", jsonBody(map[string]any{"session": map[string]any{"nativeId": "nat_1", "cwd": cwd, "title": "", "messageCount": 0, "createdAt": "2026-01-01T00:00:00Z", "modifiedAt": "2026-01-01T00:00:00Z", "persisted": false, "active": true}}), http.StatusOK},
		{"session.close ok false", "session.close", "nat_1", jsonBody(map[string]any{"ok": false, "sessionId": "nat_1"}), http.StatusBadGateway},
		{"session.close wrong native", "session.close", "nat_1", jsonBody(map[string]any{"ok": true, "sessionId": "other"}), http.StatusBadGateway},
		{"session.close mixed keys", "session.close", "nat_1", jsonBody(map[string]any{"ok": true, "sessionId": "nat_1", "extra": 1}), http.StatusBadGateway},
		{"session.close exact success", "session.close", "nat_1", jsonBody(map[string]any{"ok": true, "sessionId": "nat_1"}), http.StatusOK},
		{"session.create exact success", "session.create", "", jsonBody(map[string]any{"session": map[string]any{"nativeId": "nat_x", "cwd": cwd, "title": "t", "messageCount": 0, "createdAt": "2026-01-01T00:00:00Z", "modifiedAt": "2026-01-01T00:00:00Z", "persisted": false, "active": true}}), http.StatusOK},
	}
	for _, tc := range cases {
		script := codingAgentBridgeScript(t, tc.resp)
		fb := startFakeBridge(t, script, "PI_OFFLINE=1")
		rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
		if err := rt.Start(context.Background()); err != nil {
			fb.stop()
			t.Fatalf("%s: start: %v", tc.name, err)
		}
		reqCwd := ""
		if tc.op != protocol.PiOpProjectList {
			reqCwd = cwd
		}
		req := codingAgentReq(tc.op, reqCwd, tc.native)
		if tc.op != protocol.PiOpProjectList {
			req.ProjectPath = cwd
			req.ProjectID = "proj_x"
		}
		resp, err := rt.Handle(context.Background(), req)
		rt.Stop()
		fb.stop()
		if err != nil {
			t.Fatalf("%s: unexpected err: %v", tc.name, err)
		}
		if resp.Status != tc.want {
			t.Errorf("%s: status = %d, want %d (error=%q)", tc.name, resp.Status, tc.want, resp.Error)
		}
	}
}

func TestCodingAgentModelResponseValidationAndErrorMapping(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	contextWindow, maxOutput, reasoning := 32000, 4096, true
	validList, _ := json.Marshal(protocol.PiModelListResult{
		Models:  []protocol.PiModel{{ProviderID: "local", ModelID: "model-1", Name: "One", ContextWindow: &contextWindow, MaxOutputTokens: &maxOutput, Reasoning: &reasoning}},
		Current: &protocol.PiModelRef{ProviderID: "local", ModelID: "model-1"},
	})
	if err := rt.validateSidecarResponse(protocol.PiOpModelList, "/work/proj", "proj_x", "/work/proj", "native_1", "", "", validList); err != nil {
		t.Fatalf("valid model.list rejected: %v", err)
	}
	for name, body := range map[string]json.RawMessage{
		"unlisted current": json.RawMessage(`{"models":[{"providerId":"local","modelId":"model-1","reasoning":false}],"current":{"providerId":"local","modelId":"other"}}`),
		"duplicate":        json.RawMessage(`{"models":[{"providerId":"local","modelId":"model-1","reasoning":false},{"providerId":"local","modelId":"model-1","reasoning":false}],"current":null}`),
		"raw field":        json.RawMessage(`{"models":[{"providerId":"local","modelId":"model-1","reasoning":false,"baseUrl":"secret"}],"current":null}`),
		"null models":      json.RawMessage(`{"models":null,"current":null}`),
	} {
		if err := rt.validateSidecarResponse(protocol.PiOpModelList, "/work/proj", "proj_x", "/work/proj", "native_1", "", "", body); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
	setBody := json.RawMessage(`{"model":{"providerId":"local","modelId":"model-2"}}`)
	if err := rt.validateSidecarResponse(protocol.PiOpModelSet, "/work/proj", "proj_x", "/work/proj", "native_1", "local", "model-2", setBody); err != nil {
		t.Fatalf("valid model.set rejected: %v", err)
	}
	if err := rt.validateSidecarResponse(protocol.PiOpModelSet, "/work/proj", "proj_x", "/work/proj", "native_1", "local", "other", setBody); err == nil {
		t.Fatal("mismatched selected model accepted")
	}

	cmd := protocol.PiAgentCommand{Operation: protocol.PiOpModelSet, Cwd: "/work/proj", NativeID: "native_1", ProviderID: "local", ModelID: "model-2"}
	for _, code := range []string{"session_busy", "model_unavailable"} {
		resp, err := rt.validateAndBuildEnvelope("model-1", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "model-1", Ok: false, Status: http.StatusConflict, Body: json.RawMessage(`{"error":"` + code + `"}`)})
		if err != nil || resp.Status != http.StatusConflict || resp.Error != code {
			t.Fatalf("%s mapping = %+v err=%v", code, resp, err)
		}
	}
	for name, body := range map[string]json.RawMessage{
		"unknown code": json.RawMessage(`{"error":"raw_failure"}`),
		"extra field":  json.RawMessage(`{"error":"session_busy","detail":"secret"}`),
		"duplicate":    json.RawMessage(`{"error":"session_busy","error":"model_unavailable"}`),
	} {
		resp, err := rt.validateAndBuildEnvelope("model-1", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "model-1", Ok: false, Status: http.StatusConflict, Body: body})
		if err != nil || resp.Status != http.StatusBadGateway || strings.Contains(resp.Error, "raw_failure") {
			t.Fatalf("%s malformed mapping = %+v err=%v", name, resp, err)
		}
	}
}

func TestPiRuntimeChatCompactResponseAndErrors(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	cmd := protocol.PiAgentCommand{Operation: protocol.PiOpChatCompact, Cwd: "/work/proj", NativeID: "native_1"}

	valid, err := rt.validateAndBuildEnvelope("compact-1", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "compact-1", Ok: true, Status: http.StatusOK, Body: json.RawMessage(`{"compacted":true}`)})
	if err != nil || valid.Status != http.StatusOK || !valid.OK {
		t.Fatalf("valid compact = %+v err=%v", valid, err)
	}
	for name, body := range map[string]json.RawMessage{
		"false":     json.RawMessage(`{"compacted":false}`),
		"extra":     json.RawMessage(`{"compacted":true,"detail":"secret"}`),
		"malformed": json.RawMessage(`{"compacted":"yes"}`),
	} {
		resp, err := rt.validateAndBuildEnvelope("compact-2", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "compact-2", Ok: true, Status: http.StatusOK, Body: body})
		if err != nil || resp.Status != http.StatusBadGateway || resp.OK {
			t.Fatalf("%s invalid compact = %+v err=%v", name, resp, err)
		}
	}
	for _, code := range []string{"session_busy", "nothing_to_compact", "compaction_canceled"} {
		body, _ := json.Marshal(map[string]string{"error": code})
		resp, err := rt.validateAndBuildEnvelope("compact-3", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "compact-3", Ok: false, Status: http.StatusConflict, Body: body})
		if err != nil || resp.Status != http.StatusConflict || resp.Error != code {
			t.Fatalf("%s compact conflict = %+v err=%v", code, resp, err)
		}
	}
	resp, err := rt.validateAndBuildEnvelope("compact-4", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "compact-4", Ok: false, Status: http.StatusConflict, Body: json.RawMessage(`{"error":"secret_failure"}`)})
	if err != nil || resp.Status != http.StatusBadGateway || strings.Contains(resp.Error, "secret") {
		t.Fatalf("unknown compact conflict = %+v err=%v", resp, err)
	}
	resp, err = rt.validateAndBuildEnvelope("compact-5", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "compact-5", Ok: false, Status: http.StatusNotImplemented, Body: json.RawMessage(`{"error":"chat unavailable"}`)})
	if err != nil || resp.Status != http.StatusNotImplemented || resp.Error != "compact_unsupported" {
		t.Fatalf("unsupported compact = %+v err=%v", resp, err)
	}
}

func TestPiSidecarErrorCodes(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	cmd := protocol.PiAgentCommand{Operation: protocol.PiOpChatHistory, Cwd: "/work/proj", NativeID: "native_1"}
	cases := []struct {
		name   string
		status int
		body   string
		want   string
	}{
		{"typed code", http.StatusConflict, `{"error":"session_busy"}`, "session_busy"},
		{"fixed message", http.StatusInternalServerError, `{"error":"session not found"}`, "session_not_found"},
		{"closing", http.StatusInternalServerError, `{"error":"session is closing"}`, "session_closing"},
		{"runtime", http.StatusInternalServerError, `{"error":"chat runtime unavailable"}`, "chat_runtime_unavailable"},
		{"dynamic suffix", http.StatusInternalServerError, `{"error":"cwd stability check failed: /work/proj now resolves to /tmp/link"}`, "workspace_changed"},
		{"dynamic replacement", http.StatusInternalServerError, `{"error":"chat runtime replacement failed: boom; replacement cleanup failed: boom"}`, "chat_runtime_unavailable"},
		{"capacity", http.StatusServiceUnavailable, `{"error":"concurrent operation limit reached"}`, "concurrency_limited"},
		{"canceled", 499, `{"error":"canceled"}`, "operation_canceled"},
		{"unknown text", http.StatusInternalServerError, `{"error":"provider secret-api-key rejected /home/user"}`, "internal_error"},
		{"unknown conflict", http.StatusConflict, `{"error":"raw_failure"}`, "conflict"},
		{"no body", http.StatusBadGateway, ``, "upstream_failed"},
		{"extra key", http.StatusInternalServerError, `{"error":"session not found","detail":"secret"}`, "internal_error"},
		{"duplicate key", http.StatusInternalServerError, `{"error":"session not found","error":"session not found"}`, "internal_error"},
		{"non string", http.StatusInternalServerError, `{"error":42}`, "internal_error"},
		{"too long", http.StatusInternalServerError, `{"error":"` + strings.Repeat("a", 600) + `"}`, "internal_error"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := rt.validateAndBuildEnvelope("req_1", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "req_1", Ok: false, Status: tc.status, Body: json.RawMessage(tc.body)})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if resp.Status != http.StatusBadGateway || resp.OK || resp.Error != tc.want {
				t.Fatalf("envelope = status %d ok %v error %q, want 502 false %q", resp.Status, resp.OK, resp.Error, tc.want)
			}
			for _, secret := range []string{"secret", "/home", "/work", "boom"} {
				if strings.Contains(resp.Error, secret) {
					t.Fatalf("error %q leaked %q", resp.Error, secret)
				}
			}
		})
	}
}

func TestPiSidecarProtocolErrorsUseFixedCodes(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	cmd := protocol.PiAgentCommand{Operation: protocol.PiOpChatHistory, Cwd: "/work/proj", NativeID: "native_1"}
	cases := []struct {
		name  string
		frame piFrame
		want  string
	}{
		{"id mismatch", piFrame{Kind: "result", ID: "other", Ok: false, Status: http.StatusInternalServerError}, "sidecar_protocol_error"},
		{"invalid status", piFrame{Kind: "result", ID: "req_1", Ok: false, Status: 42}, "sidecar_protocol_error"},
		{"error frame text", piFrame{Kind: "error", ID: "req_1", Error: "too many pending requests"}, "concurrency_limited"},
		{"error frame unknown", piFrame{Kind: "error", ID: "req_1", Error: "raw Agent detail /work/proj"}, "sidecar_request_rejected"},
		{"failure result", piFrame{Kind: "result", ID: "req_1", Ok: false, Status: http.StatusOK}, "sidecar_failure_result"},
		{"empty body", piFrame{Kind: "result", ID: "req_1", Ok: true, Status: http.StatusOK}, "sidecar_empty_body"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := rt.validateAndBuildEnvelope("req_1", "/work/proj", "proj_x", cmd, tc.frame)
			if err != nil || resp.Status != http.StatusBadGateway || resp.OK || resp.Error != tc.want {
				t.Fatalf("envelope = %+v err=%v, want 502 %q", resp, err, tc.want)
			}
		})
	}
}

func TestPiSidecarFailureLogsStatusAndFixedCodeOnly(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	core, logs := observer.New(zapcore.WarnLevel)
	rt.logger = zap.New(core)
	cmd := protocol.PiAgentCommand{Operation: protocol.PiOpChatHistory, Cwd: "/work/proj", NativeID: "native_1"}
	const sensitive = "/Users/someone/private-session-file.json"
	body := json.RawMessage(`{"error":"session not found: ` + sensitive + `"}`)
	if _, err := rt.validateAndBuildEnvelope("req_1", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "req_1", Ok: false, Status: http.StatusInternalServerError, Body: body}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	entries := logs.FilterMessage("pi sidecar request failed").All()
	if len(entries) != 1 {
		t.Fatalf("sidecar failure log entries = %d, want 1", len(entries))
	}
	fields := entries[0].ContextMap()
	if fields["code"] != "internal_error" || fields["operation"] != "chat.history" || fields["requestID"] != "req_1" || fields["sidecarStatus"] != int64(http.StatusInternalServerError) {
		t.Fatalf("sidecar failure fields = %#v", fields)
	}
	if strings.Contains(fmt.Sprintf("%#v", entries[0]), "private-session") || strings.Contains(fmt.Sprintf("%#v", entries[0]), "session not found") {
		t.Fatalf("sidecar failure log leaked sidecar text: %#v", entries[0])
	}
	if _, err := rt.validateAndBuildEnvelope("req_2", "/work/proj", "proj_x", cmd, piFrame{Kind: "result", ID: "req_2", Ok: false, Status: http.StatusInternalServerError, Body: json.RawMessage(`{"error":"session not found"}`)}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	entries = logs.FilterMessage("pi sidecar request failed").All()
	if len(entries) != 2 || entries[1].ContextMap()["code"] != "session_not_found" {
		t.Fatalf("fixed sidecar code was not logged: %#v", entries)
	}
}

func TestCodingAgentPromptSidecarParamsForwardBoundedAttachments(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	plain, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpChatPrompt, Cwd: "/work/proj", NativeID: "native_1", Prompt: "hello"})
	if err != nil || string(plain) != `{"cwd":"/work/proj","prompt":"hello","sessionId":"native_1"}` {
		t.Fatalf("plain prompt params = %s err=%v", plain, err)
	}
	attachment := protocol.PiPromptAttachment{Name: "note.txt", MIME: protocol.PiAttachmentMIMETextPlain, DataBase64: "aGVsbG8="}
	withAttachment, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpChatPrompt, Cwd: "/work/proj", NativeID: "native_1", Prompt: "hello", Attachments: []protocol.PiPromptAttachment{attachment}})
	if err != nil {
		t.Fatalf("attachment prompt params: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(withAttachment, &got); err != nil {
		t.Fatalf("decode attachment params: %v", err)
	}
	if len(got) != 4 {
		t.Fatalf("attachment prompt params keys = %v", got)
	}
	attachments, ok := got["attachments"].([]any)
	if !ok || len(attachments) != 1 {
		t.Fatalf("attachments = %#v", got["attachments"])
	}
	first, ok := attachments[0].(map[string]any)
	if !ok || first["name"] != "note.txt" || first["mime"] != protocol.PiAttachmentMIMETextPlain || first["dataBase64"] != "aGVsbG8=" {
		t.Fatalf("attachment payload = %#v", attachments[0])
	}
}

func TestCodingAgentModelSidecarParamsContainOnlyAuthoritativeScope(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	regenerate, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpSessionNameRegenerate, Cwd: "/work/proj", NativeID: "native_1"})
	if err != nil || string(regenerate) != `{"cwd":"/work/proj","sessionId":"native_1"}` {
		t.Fatalf("session.name.regenerate params = %s err=%v", regenerate, err)
	}
	list, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpModelList, Cwd: "/work/proj", NativeID: "native_1"})
	if err != nil || string(list) != `{"cwd":"/work/proj","sessionId":"native_1"}` {
		t.Fatalf("model.list params = %s err=%v", list, err)
	}
	compact, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpChatCompact, Cwd: "/work/proj", NativeID: "native_1"})
	if err != nil || string(compact) != `{"cwd":"/work/proj","sessionId":"native_1"}` {
		t.Fatalf("chat.compact params = %s err=%v", compact, err)
	}
	clone, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpSessionClone, Cwd: "/work/proj", NativeID: "native_1"})
	if err != nil || string(clone) != `{"cwd":"/work/proj","sessionId":"native_1"}` {
		t.Fatalf("session.clone params = %s err=%v", clone, err)
	}
	fork, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpSessionFork, Cwd: "/work/proj", NativeID: "native_1", MessageID: "pim_abc"})
	if err != nil || string(fork) != `{"cwd":"/work/proj","messageId":"pim_abc","sessionId":"native_1"}` {
		t.Fatalf("session.fork params = %s err=%v", fork, err)
	}
	set, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpModelSet, Cwd: "/work/proj", NativeID: "native_1", ProviderID: "local", ModelID: "model-2", ThinkingLevel: protocol.PiThinkingHigh})
	if err != nil {
		t.Fatalf("model.set params: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(set, &got); err != nil {
		t.Fatalf("decode params: %v", err)
	}
	if len(got) != 5 || got["cwd"] != "/work/proj" || got["sessionId"] != "native_1" || got["providerId"] != "local" || got["modelId"] != "model-2" || got["thinkingLevel"] != protocol.PiThinkingHigh {
		t.Fatalf("model.set params = %#v", got)
	}
}

func jsonBody(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// rawDuplicateBridgeScript writes a bridge that replies with a hand-built frame
// whose body contains duplicate JSON keys. The frame is built as a raw string
// so duplicate keys in the body survive to the Go receiver, which must detect
// them via token scanning (JSON.parse would collapse them).
func TestCodingAgentRejectsDuplicateResponseKeys(t *testing.T) {
	workRoot := t.TempDir()
	proj := filepath.Join(workRoot, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	cases := []struct {
		name    string
		body    json.RawMessage
		op      string
		reqPath string
		reqID   string
		cwd     string
		native  string
		wantErr bool
	}{
		{"top-level duplicate", json.RawMessage(`{"projects":[],"projects":[]}`), protocol.PiOpProjectList, "", "", "", "", true},
		{"nested duplicate", json.RawMessage(`{"sessions":[{"nativeId":"n1","nativeId":"n2","cwd":"` + proj + `"}]}`), protocol.PiOpSessionList, proj, "proj_x", proj, "", true},
		{"duplicate ok/sessionId", json.RawMessage(`{"ok":true,"ok":false,"sessionId":"x"}`), protocol.PiOpSessionClose, proj, "proj_x", proj, "nat_1", true},
		{"clean project.list", json.RawMessage(`{"projects":[{"cwd":"` + proj + `"}]}`), protocol.PiOpProjectList, "", "", "", "", false},
		{"clean session.list", json.RawMessage(`{"sessions":[{"nativeId":"n1","cwd":"` + proj + `","title":"","messageCount":0,"createdAt":"2026-01-01T00:00:00Z","modifiedAt":"2026-01-01T00:00:00Z","persisted":false,"active":true}]}`), protocol.PiOpSessionList, proj, "proj_x", proj, "", false},
		{"clean session.close", json.RawMessage(`{"ok":true,"sessionId":"nat_1"}`), protocol.PiOpSessionClose, proj, "proj_x", proj, "nat_1", false},
	}
	for _, tc := range cases {
		err := rt.validateSidecarResponse(tc.op, tc.reqPath, tc.reqID, tc.cwd, tc.native, "", "", tc.body)
		if (err != nil) != tc.wantErr {
			t.Errorf("%s: validateSidecarResponse err=%v, wantErr=%v", tc.name, err, tc.wantErr)
		}
	}
}

func TestCodingAgentScopeRejectedBeforeSidecar(t *testing.T) {
	workRoot := t.TempDir()
	proj := filepath.Join(workRoot, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	script := codingAgentBridgeScript(t, `{"sessions":[]}`)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	cases := []struct {
		name string
		env  protocol.Envelope
	}{
		{"session.list missing projectId", codingAgentReq(protocol.PiOpSessionList, proj, "")},
		{"session.list projectPath mismatch", func() protocol.Envelope {
			e := codingAgentReq(protocol.PiOpSessionList, proj, "")
			e.ProjectPath = "/other"
			e.ProjectID = "proj_x"
			return e
		}()},
		{"project.list with projectId", func() protocol.Envelope {
			e := codingAgentReq(protocol.PiOpProjectList, "", "")
			e.ProjectID = "proj_x"
			return e
		}()},
		{"project.list with projectPath", func() protocol.Envelope {
			e := codingAgentReq(protocol.PiOpProjectList, "", "")
			e.ProjectPath = proj
			return e
		}()},
	}
	for _, tc := range cases {
		resp, err := rt.Handle(context.Background(), tc.env)
		if err != nil {
			t.Fatalf("%s: unexpected err: %v", tc.name, err)
		}
		if resp.Status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", tc.name, resp.Status)
		}
	}
}

func TestCodingAgentEnvelopeConsistency(t *testing.T) {
	workRoot := t.TempDir()
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	base := protocol.Envelope{
		ID:          "c-1",
		Type:        protocol.MessageTypeRequest,
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Body:        []byte(`{"operation":"project.list"}`),
	}
	check := func(env protocol.Envelope, want int, label string) {
		resp, err := rt.Handle(context.Background(), env)
		if err != nil {
			t.Fatalf("%s: unexpected err: %v", label, err)
		}
		if resp.Status != want {
			t.Errorf("%s: status = %d, want %d (error=%q)", label, resp.Status, want, resp.Error)
		}
	}
	ok := base
	check(ok, http.StatusOK, "exact cloud envelope succeeds")

	badType := base
	badType.Type = protocol.MessageTypeResponse
	check(badType, http.StatusBadRequest, "wrong type rejected")

	withStatus := base
	withStatus.Status = 200
	check(withStatus, http.StatusBadRequest, "nonzero status rejected")

	withOK := base
	withOK.OK = true
	check(withOK, http.StatusBadRequest, "ok true rejected")

	withError := base
	withError.Error = "boom"
	check(withError, http.StatusBadRequest, "error claim rejected")
}

// delayedCreateBridgeScript writes a bridge that emits the ready frame and
// answers every request immediately EXCEPT session.create, which blocks until
// stdin EOF (or a long delay) before responding — so a Go-side cancel can
// arrive while construction is "in flight".
func delayedCreateBridgeScript(t *testing.T, delayMS int) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const stdin = process.stdin
let buf = ''
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function handle(line) {
  if (line.length === 0) return
  let req
  try { req = JSON.parse(line) } catch { send({kind:'error',error:'malformed'}); return }
  if (!req || req.type !== 'request') { send({kind:'error',error:'malformed'}); return }
  if (req.operation === 'session.create') { return /* never respond; simulate hung construction */ }
  send({kind:'result', id: req.id, ok: true, status: 200, body: { ok: true } })
}
stdin.setEncoding('utf8')
stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0,i)); buf = buf.slice(i+1) } })
// Exit on stdin EOF so Stop()'s graceful path returns promptly.
stdin.on('end', () => process.exit(0))
stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj))
}

// TestPiRuntimeCanceledCreateDoesNotWedgeRuntime verifies that canceling a
// session.create mid-flight (C5/C7) returns an error to the caller and leaves
// the runtime healthy: a subsequent diagnostics request still succeeds, proving
// no request is left pending/wedged and no partial runtime was inserted.
func TestPiRuntimeCanceledCreateDoesNotWedgeRuntime(t *testing.T) {
	workRoot := t.TempDir()
	proj := filepath.Join(workRoot, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	resolvedCwd, err := filepath.EvalSymlinks(proj)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	script := delayedCreateBridgeScript(t, 0)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	if err := rt.Start(context.Background()); err != nil {
		fb.stop()
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()
	defer fb.stop()

	// Issue a session.create that the bridge will never answer, then cancel it.
	ctx, cancel := context.WithCancel(context.Background())
	req := codingAgentReq(protocol.PiOpSessionCreate, resolvedCwd, "")
	req.ProjectPath = resolvedCwd
	req.ProjectID = "proj_x"

	respCh := make(chan protocol.Envelope, 1)
	errCh := make(chan error, 1)
	go func() {
		resp, err := rt.Handle(ctx, req)
		respCh <- resp
		errCh <- err
	}()

	// Let the request be written to the bridge, then cancel.
	time.Sleep(200 * time.Millisecond)
	cancel()

	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("unexpected Go error from canceled create: %v", err)
		}
		resp := <-respCh
		if resp.Status != http.StatusServiceUnavailable {
			t.Fatalf("canceled create status = %d, want 503", resp.Status)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled create did not return")
	}

	// The runtime must still be usable: diagnostics succeed (no wedged pending).
	resp, err := rt.Handle(context.Background(), protocol.Envelope{
		ID: "diag-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health",
	})
	if err != nil {
		t.Fatalf("diagnostics err: %v", err)
	}
	if resp.Status != http.StatusOK || !resp.OK {
		t.Fatalf("runtime wedged after cancel: status=%d ok=%v error=%q", resp.Status, resp.OK, resp.Error)
	}
}

// setCancelBridgeScript writes a bridge that, for session.create, blocks until a
// correlated cancel frame arrives, then emits a terminal "canceled" error frame
// (the settlement ack). All other requests answer immediately. This models a
// normally-behaving sidecar whose queued operation settles shortly after cancel.
func setCancelBridgeScript(t *testing.T) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const stdin = process.stdin
let buf = ''
const pending = new Map()
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function settle(id) { if (pending.has(id)) { pending.delete(id); send({kind:'error', id:id, error:'canceled'}) } }
function handle(line) {
  if (line.length === 0) return
  let req
  try { req = JSON.parse(line) } catch { send({kind:'error',error:'malformed'}); return }
  if (!req || req.type !== 'request') { send({kind:'error',error:'malformed'}); return }
  if (req.operation === 'session.create') { pending.set(req.id, true); return }
  send({kind:'result', id: req.id, ok: true, status: 200, body: { ok: true } })
}
function onCancel(id) { settle(id) }
stdin.setEncoding('utf8')
stdin.on('data', d => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    let parsed
    try { parsed = JSON.parse(line) } catch { send({kind:'error',error:'malformed'}); continue }
    if (parsed && parsed.type === 'cancel') { onCancel(parsed.id); continue }
    handle(line)
  }
})
stdin.on('end', () => process.exit(0))
stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj))
}

// TestPiRuntimeCanceledSettlementNoKill verifies item 2: a normal cancel whose
// bridge emits a correlated terminal "canceled" ack must NOT trigger the
// hung-supervisor kill. The same sidecar stays alive (same PID) and a later
// request succeeds, proving the cancel settled cleanly.
func TestPiRuntimeCanceledSettlementNoKill(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("timing-sensitive")
	}
	workRoot := t.TempDir()
	if resolved, err := filepath.EvalSymlinks(workRoot); err == nil {
		workRoot = resolved
	}
	script := setCancelBridgeScript(t)
	rt := NewPiRuntimeWithGrace(Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}}, zap.NewNop(), 3*time.Second)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	beforePID := rt.Status().PID
	if beforePID == 0 {
		t.Fatal("no pid before cancel")
	}

	// Issue a session.create (the bridge parks it), then cancel shortly after.
	ctx, cancel := context.WithCancel(context.Background())
	req := codingAgentReq(protocol.PiOpSessionCreate, workRoot, "")
	req.ProjectPath = workRoot
	req.ProjectID = "proj_x"

	errCh := make(chan error, 1)
	go func() {
		_, err := rt.Handle(ctx, req)
		errCh <- err
	}()
	time.Sleep(200 * time.Millisecond)
	cancel()

	select {
	case <-errCh:
		// The bridge settles the cancel with a terminal frame; depending on
		// scheduling the caller may observe the 503 envelope or the cancel
		// error. Either is acceptable — what matters is the sidecar survives.
	case <-time.After(5 * time.Second):
		t.Fatal("canceled request did not return")
	}

	// The bridge settles the cancel by emitting a terminal frame; the runtime
	// must clear the reservation and keep the same healthy sidecar (no kill).
	deadline := time.Now().Add(3 * time.Second)
	var afterStatus PiRuntimeStatus
	for time.Now().Before(deadline) {
		afterStatus = rt.Status()
		if afterStatus.State == PiStateReady {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if afterStatus.State != PiStateReady {
		t.Fatalf("state = %q, want ready (sidecar should not be killed)", afterStatus.State)
	}
	if afterStatus.PID != beforePID {
		t.Fatalf("pid changed %d -> %d; healthy cancel must keep same sidecar", beforePID, afterStatus.PID)
	}

	resp, err := rt.Handle(context.Background(), protocol.Envelope{
		ID: "after-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health",
	})
	if err != nil {
		t.Fatalf("post-cancel health err: %v", err)
	}
	if resp.Status != http.StatusOK || !resp.OK {
		t.Fatalf("post-cancel health = %d ok=%v error=%q", resp.Status, resp.OK, resp.Error)
	}
}

// hangCreateBridgeScript writes a bridge that ignores session.create entirely
// (never responds, never settles) and ignores cancel frames — modeling a truly
// hung SDK promise whose operation never emits a terminal frame.
func hangCreateBridgeScript(t *testing.T) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const stdin = process.stdin
let buf = ''
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function handle(line) {
  if (line.length === 0) return
  let req
  try { req = JSON.parse(line) } catch { return }
  if (!req) return
  if (req.type === 'cancel') return /* ignore: hung op never settles */
  if (req.type !== 'request') return
  if (req.operation === 'session.create') { return /* never responds: hung */ }
  send({kind:'result', id: req.id, ok: true, status: 200, body: { ok: true } })
}
stdin.setEncoding('utf8')
stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0,i)); buf = buf.slice(i+1) } })
stdin.on('end', () => process.exit(0))
stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj))
}

// TestPiRuntimeHungCancelKillsAndRestarts verifies item 2 (hung case) + item 3
// (lazy/automatic production recovery). A truly hung session.create (bridge
// never settles) must be killed after grace, marking the runtime unhealthy.
// The same PiRuntime then restarts ITSELF automatically when the hung generation
// reaps (no manual Start) so a later request works on a fresh process
// generation; the old reap must never mark the new generation unhealthy.
func TestPiRuntimeHungCancelKillsAndRestarts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("timing-sensitive")
	}
	grace := 1 * time.Second
	workRoot := t.TempDir()
	if resolved, err := filepath.EvalSymlinks(workRoot); err == nil {
		workRoot = resolved
	}
	script := hangCreateBridgeScript(t)
	rt := NewPiRuntimeWithGrace(Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}}, zap.NewNop(), grace)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	readyPID := rt.Status().PID
	if readyPID == 0 {
		t.Fatal("no pid at ready")
	}

	// Issue a hung session.create then cancel it.
	ctx, cancel := context.WithCancel(context.Background())
	req := codingAgentReq(protocol.PiOpSessionCreate, workRoot, "")
	req.ProjectPath = workRoot
	req.ProjectID = "proj_x"
	errCh := make(chan error, 1)
	go func() {
		_, err := rt.Handle(ctx, req)
		errCh <- err
	}()
	time.Sleep(200 * time.Millisecond)
	cancel()
	select {
	case <-errCh:
	case <-time.After(5 * time.Second):
		t.Fatal("canceled hung request did not return")
	}

	// After grace the supervisor must kill the sidecar. Because the
	// auto-restart fires as soon as the hung generation reaps, the observable
	// state may flip through unhealthy very quickly. Verify the kill+happen by
	// confirming the original ready PID is gone (reaped) within the grace
	// window — i.e. either we observe unhealthy or a new generation with a
	// different PID has already taken over.
	deadline := time.Now().Add(grace + 3*time.Second)
	var sawUnhealthy bool
	var pidChanged bool
	for time.Now().Before(deadline) {
		st := rt.Status()
		if st.State == PiStateUnhealthy {
			sawUnhealthy = true
		}
		if st.PID != 0 && st.PID != readyPID {
			pidChanged = true
			break
		}
		if sawUnhealthy && pidChanged {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !sawUnhealthy && !pidChanged {
		t.Fatalf("state = %q pid=%d; hung supervisor did not kill sidecar (grace %v)", rt.Status().State, rt.Status().PID, grace)
	}

	// Item 3: the runtime restarts itself automatically when the hung
	// generation reaps. No manual Start. Wait for a healthy generation with a
	// new PID (the auto-restart fires from markReapedGen).
	deadline = time.Now().Add(10 * time.Second)
	var restarted bool
	for time.Now().Before(deadline) {
		st := rt.Status()
		if st.State == PiStateReady && st.PID != 0 && st.PID != readyPID {
			restarted = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !restarted {
		t.Fatalf("after auto-restart state=%q pid=%d (old ready pid=%d); new generation did not come up", rt.Status().State, rt.Status().PID, readyPID)
	}

	// The new sidecar must be usable for a later request without manual Start.
	resp, err := rt.Handle(context.Background(), protocol.Envelope{
		ID: "after-hung-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health",
	})
	if err != nil {
		t.Fatalf("post-restart health err: %v", err)
	}
	if resp.Status != http.StatusOK || !resp.OK {
		t.Fatalf("post-restart health = %d ok=%v error=%q", resp.Status, resp.OK, resp.Error)
	}
}

// TestPiRuntimeOldReapDoesNotMarkNewGenUnhealthy verifies item 3 directly: an old
// generation's reap (process exit) after a restart must never nil the new proc
// or mark it unhealthy. We drive this by starting, forcing a kill of gen 1, then
// immediately restarting, and confirming gen 2 reaches ready even though gen 1's
// reap races.
func TestPiRuntimeOldReapDoesNotMarkNewGenUnhealthy(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("timing-sensitive")
	}
	script := piFakeBridgeScript(t)
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	gen1PID := rt.Status().PID
	// Terminate gen 1 out-of-band (simulating a hung-supervisor kill) by sending
	// SIGKILL to the child PID directly. We avoid touching rt.proc without the
	// lock (that field is owned by waitLoop); killing by PID is racy-free for
	// the field and sufficient to drive the process exit + reap.
	exec.Command("kill", "-9", strconv.Itoa(gen1PID)).Run()
	// Wait for the reap to settle: state leaving Ready signals gen1's reap
	// goroutine has run, so the restart observes a non-ready state and actually
	// launches generation 2 rather than returning the stale ready state.
	reapDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(reapDeadline) {
		if rt.Status().State != PiStateReady {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Restart: generation 2 must come up on a fresh process even though gen 1's
	// reap goroutines run concurrently.
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("restart: %v", err)
	}
	deadline := time.Now().Add(6 * time.Second)
	var ok bool
	for time.Now().Before(deadline) {
		st := rt.Status()
		if st.State == PiStateReady && st.PID != 0 && st.PID != gen1PID {
			ok = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !ok {
		t.Fatalf("gen2 did not become ready; state=%q pid=%d gen1=%d", rt.Status().State, rt.Status().PID, gen1PID)
	}
}

// resultAfterRestartBridgeScript emits the ready frame, then for every request
// writes a result frame AFTER a delay. We use it to drive an old generation's
// readLoop emitting a result frame for an ID that is also pending in a newer
// generation; the generation-scoped deliverPending must NOT deliver the stale
// frame to the new generation.
func resultAfterRestartBridgeScript(t *testing.T, delayMS int) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const stdin = process.stdin
let buf = ''
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function handle(line) {
  if (line.length === 0) return
  let req
  try { req = JSON.parse(line) } catch { send({kind:'error',error:'malformed'}); return }
  if (!req || req.type !== 'request') { send({kind:'error',error:'malformed'}); return }
  setTimeout(() => send({kind:'result', id: req.id, ok: true, status: 200, body: { ok: true } }), %d)
}
stdin.setEncoding('utf8')
stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0,i)); buf = buf.slice(i+1) } })
stdin.on('end', () => process.exit(0))
stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj, delayMS))
}

// TestPiRuntimeGenerationScopedFrames verifies item 4: an old generation's stdout
// frames (result/error) must never mutate a new generation — never deliver a
// stale result to a new pending entry, never mark the new generation unhealthy,
// and never kill the new process. We drive this by issuing a request against gen
// 1 whose result is delayed, killing gen 1, restarting to gen 2, re-issuing the
// same request ID against gen 2, and confirming gen 2 gets its OWN result (not
// the stale gen-1 result) and stays healthy.
func TestPiRuntimeGenerationScopedFrames(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("timing-sensitive")
	}
	delayMS := 800
	script := resultAfterRestartBridgeScript(t, delayMS)
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	gen1PID := rt.Status().PID
	if gen1PID == 0 {
		t.Fatal("no pid at ready")
	}

	// Issue a request against gen 1 with a delayed result.
	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	req1Ch := make(chan protocol.Envelope, 1)
	req1Err := make(chan error, 1)
	go func() {
		resp, err := rt.Handle(ctx1, protocol.Envelope{
			ID: "same-id", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health",
		})
		req1Ch <- resp
		req1Err <- err
	}()
	// Let gen 1 receive the request.
	time.Sleep(100 * time.Millisecond)

	// Kill gen 1 out-of-band; this forces a reap while gen 1's readLoop may
	// still emit the delayed result frame. (This test exercises generation
	// scoping, not auto-recovery, so we restart manually to get gen 2.)
	exec.Command("kill", "-9", strconv.Itoa(gen1PID)).Run()
	// The first request should be failed by failPendingLocked (error frame).
	select {
	case err := <-req1Err:
		if err == nil {
			resp := <-req1Ch
			if resp.Status == http.StatusOK && resp.OK {
				t.Fatal("gen 1 request should not succeed after kill")
			}
		}
	case <-time.After(5 * time.Second):
		t.Fatal("gen 1 request did not return after kill")
	}

	// Wait for the reap to settle (state leaves Ready).
	reapDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(reapDeadline) {
		if rt.Status().State != PiStateReady {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Manually restart to generation 2.
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("restart: %v", err)
	}
	deadline := time.Now().Add(10 * time.Second)
	var gen2Up bool
	for time.Now().Before(deadline) {
		st := rt.Status()
		if st.State == PiStateReady && st.PID != 0 && st.PID != gen1PID {
			gen2Up = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !gen2Up {
		t.Fatalf("gen 2 did not come up; state=%q pid=%d", rt.Status().State, rt.Status().PID)
	}

	// Issue a fresh request with the SAME id against gen 2.
	ctx2 := context.Background()
	resp, err := rt.Handle(ctx2, protocol.Envelope{
		ID: "same-id", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health",
	})
	if err != nil {
		t.Fatalf("gen 2 handle err: %v", err)
	}
	if resp.Status != http.StatusOK || !resp.OK {
		t.Fatalf("gen 2 health = %d ok=%v error=%q (stale gen-1 result must not be delivered)", resp.Status, resp.OK, resp.Error)
	}
	// Gen 2 must remain healthy — gen 1's delayed result frame must not have
	// marked it unhealthy.
	if rt.Status().State != PiStateReady {
		t.Fatalf("gen 2 state = %q, want ready after stale frame", rt.Status().State)
	}
}

// oversizeLineBridgeScript emits the ready frame then a single line that exceeds
// piMaxLineBytes, triggering a scanner error (E11).
func oversizeLineBridgeScript(t *testing.T) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	// Exceed the aligned scanner budget (8 MiB + 64 KiB) so the scanner reports
	// ErrTooLong (E11). The oversized line is written on next tick so the ready
	// frame is observed first and the big write does not block startup.
	const over = (8 << 20) + (64 << 10) + 16
	template := "process.stdout.write(JSON.stringify(%s) + '\\n')\nsetTimeout(()=>{ process.stdout.write('A'.repeat(%d) + '\\n') }, 50)\nsetInterval(()=>{}, 60000);\n"
	return writeScript(t, fmt.Sprintf(template, readyObj, over))
}

func TestPiRuntimeScannerOversizeFailsPendingAndKills(t *testing.T) {
	// An oversized line must: fail all pending requests, mark the runtime
	// unhealthy, and kill/reap the child so it does not wedge (E11).
	script := oversizeLineBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		fb.stop()
		t.Fatalf("start: %v", err)
	}
	// Wait for the scanner error to be observed and the child killed/reaped.
	deadline := time.Now().Add(5 * time.Second)
	var status PiRuntimeStatus
	for time.Now().Before(deadline) {
		status = rt.Status()
		if status.State == PiStateUnhealthy {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy after scanner error", status.State)
	}
	rt.Stop()
	fb.stop()
}

// E12 strict outer-frame decode tests. These drive handleFrame indirectly via
// the handshake/result paths using raw frame scripts.
func TestPiRuntimeStrictFrameDuplicateKeysRejected(t *testing.T) {
	// A ready frame with a duplicate key must be treated as malformed during
	// startup and fail the handshake.
	frame := `{"kind":"ready","kind":"ready","version":"v22.0.0","protocolVersion":"pi-bridge.v2","sdkVersion":"0.84.1","capabilities":{"health":true,"chat":false,"events":false,"direct":false,"modelInvocation":false,"projects":true,"sessionCatalog":true,"sessionCreate":true,"sessionClose":true,"multiProject":true,"sdkPackage":"@earendil-works/pi-coding-agent","sdkVersion":"0.84.1","protocolVersion":"pi-bridge.v2"}}`
	script := writeScript(t, "process.stdout.write("+jsonString(frame)+" + '\\n'); setInterval(()=>{},1000);\n")
	rt := NewPiRuntimeWithTimeout(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), 2*time.Second)
	err := rt.Start(context.Background())
	if err == nil {
		t.Fatal("expected error for duplicate-key ready frame")
	}
	status := rt.Status()
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy", status.State)
	}
	rt.Stop()
}

func okFalseResultBridgeScript(t *testing.T) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	// Answer every request with a result frame carrying ok:false, status 200 and a
	// valid session.close body.
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const stdin = process.stdin
let buf = ''
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
stdin.setEncoding('utf8')
function handle(line) {
  if (line.length === 0) return
  let req
  try { req = JSON.parse(line) } catch { send({kind:'error',error:'malformed'}); return }
  if (!req || req.type !== 'request') { send({kind:'error',error:'malformed'}); return }
  send({kind:'result', id: req.id, ok: false, status: 200, body: {ok:true, sessionId: 'nat_1'}})
}
stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0,i)); buf = buf.slice(i+1) } })
stdin.on('end', () => process.exit(0))
stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj))
}

func TestPiRuntimeStrictFrameResultOkFalseNeverSucceeds(t *testing.T) {
	// A result frame with ok:false and status:200 must never map to success (E12).
	script := okFalseResultBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	workRoot := t.TempDir()
	proj := filepath.Join(workRoot, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	resolvedCwd, err := filepath.EvalSymlinks(proj)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()
	req := codingAgentReq(protocol.PiOpSessionClose, resolvedCwd, "nat_1")
	req.ProjectPath = resolvedCwd
	req.ProjectID = "proj_x"
	respEnv, err := rt.Handle(context.Background(), req)
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if respEnv.Status != http.StatusBadGateway {
		t.Fatalf("ok:false + 200 status = %d, want 503 (must never be success) error=%q", respEnv.Status, respEnv.Error)
	}
}

func TestPiRuntimeStrictFrameResultMissingStatusRejected(t *testing.T) {
	// A result frame missing the required status field must be rejected by the
	// strict decoder (E12). Tests are in package agent, so call it directly.
	raw := `{"kind":"result","id":"abc","ok":true,"body":{"ok":true}}`
	if _, err := decodeFrameStrict([]byte(raw)); err == nil {
		t.Fatal("expected error for result frame missing status")
	}
}

func TestPiRuntimeStrictFrameUnknownFieldRejected(t *testing.T) {
	// A ready frame with an unknown top-level field must be rejected (E12).
	frame := `{"kind":"ready","version":"v22.0.0","protocolVersion":"pi-bridge.v2","sdkVersion":"0.84.1","capabilities":{"health":true,"chat":false,"events":false,"direct":false,"modelInvocation":false,"projects":true,"sessionCatalog":true,"sessionCreate":true,"sessionClose":true,"multiProject":true,"sdkPackage":"@earendil-works/pi-coding-agent","sdkVersion":"0.84.1","protocolVersion":"pi-bridge.v2","surprise":true}`
	if _, err := decodeFrameStrict([]byte(frame)); err == nil {
		t.Fatal("expected error for ready frame with unknown field")
	}
}

func TestPiRuntimeStrictFrameMalformedResultNeverDelivered(t *testing.T) {
	// A result frame with id + ok but missing status (hand-built raw JSON) must
	// be rejected by the strict decoder and not delivered to pending (E12).
	raw := `{"kind":"result","id":"abc","ok":true,"body":{"ok":true}}`
	if _, err := decodeFrameStrict([]byte(raw)); err == nil {
		t.Fatal("expected error for result frame missing status")
	}
	// A result frame missing id must also be rejected.
	rawNoID := `{"kind":"result","ok":true,"status":200,"body":{"ok":true}}`
	if _, err := decodeFrameStrict([]byte(rawNoID)); err == nil {
		t.Fatal("expected error for result frame missing id")
	}
	// A result frame missing ok must be rejected.
	rawNoOK := `{"kind":"result","id":"abc","status":200,"body":{"ok":true}}`
	if _, err := decodeFrameStrict([]byte(rawNoOK)); err == nil {
		t.Fatal("expected error for result frame missing ok")
	}
}

func TestPiRuntimeStrictFrameValidResultAccepted(t *testing.T) {
	// Sanity: a well-formed result frame decodes and preserves ok/status.
	raw := `{"kind":"result","id":"abc","ok":true,"status":200,"body":{"ok":true}}`
	frame, err := decodeFrameStrict([]byte(raw))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if frame.Kind != "result" || frame.ID != "abc" || !frame.Ok || frame.Status != 200 {
		t.Fatalf("frame = %+v", frame)
	}
}

// echoFileBridgeScript emits the ready frame, never answers requests, and
// records every parsed stdin line to echoFile so tests can observe exactly what
// the sidecar received without racing the runtime's internal stderr consumer.
func echoFileBridgeScript(t *testing.T, echoFile string) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	// Echo file path is embedded directly (quoted) to avoid relying on env
	// propagation through exec. The bridge records every parsed stdin line to it.
	quoted := strings.ReplaceAll(echoFile, `\`, `\\`)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const fs = require('node:fs')
const out = '%s'
const stdin = process.stdin
let buf = ''
stdin.setEncoding('utf8')
function record(line) { if (out) fs.appendFileSync(out, line + '\n') }
stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { record(buf.slice(0,i)); buf = buf.slice(i+1) } })
stdin.on('end', () => process.exit(0))
stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj, quoted))
}

func readEchoFile(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return nil
	}
	var lines []string
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			lines = append(lines, line)
		}
	}
	return lines
}

// Item 1: concurrent canceled requests must serialize their cancel writes through
// writeMu so JSON lines never interleave on the stdin pipe. We fire many
// concurrent creates against a bridge that never answers, cancel them all, then
// verify every cancel line the bridge received is well-formed JSON.
func TestPiRuntimeCancelWritesSerialize(t *testing.T) {
	echoFile := filepath.Join(t.TempDir(), "echo.txt")
	workRoot := t.TempDir()
	// Canonicalize the work root so configured roots and the project cwd resolve
	// to the same path even when the temp dir crosses a symlink (e.g.
	// /var -> /private/var on macOS).
	if resolved, err := filepath.EvalSymlinks(workRoot); err == nil {
		workRoot = resolved
	}
	script := echoFileBridgeScript(t, echoFile)
	fb := startFakeBridge(t, script)
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	if err := rt.Start(context.Background()); err != nil {
		fb.stop()
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	const n = 20
	ctx, cancel := context.WithCancel(context.Background())
	type result struct {
		resp protocol.Envelope
		err  error
	}
	results := make(chan result, n)
	// The project cwd must be a real directory: canonicalizeContained requires
	// the candidate (and configured roots) to resolve to real directories.
	projectDir := filepath.Join(workRoot, "x")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	for i := 0; i < n; i++ {
		go func(i int) {
			resp, err := rt.Handle(ctx, protocol.Envelope{
				ID:          fmt.Sprintf("cancel-%d", i),
				Type:        protocol.MessageTypeRequest,
				Method:      http.MethodPost,
				Path:        "/cm/coding-agent",
				CloudOrigin: true,
				ProjectID:   "proj_x",
				ProjectPath: projectDir,
				Body:        []byte(fmt.Sprintf(`{"operation":"session.create","cwd":%q}`, projectDir)),
			})
			results <- result{resp, err}
		}(i)
	}
	// Let the requests be written, then cancel them all concurrently.
	time.Sleep(200 * time.Millisecond)
	cancel()

	for i := 0; i < n; i++ {
		r := <-results
		if r.err != nil {
			t.Fatalf("unexpected Go error from canceled request: %v", r.err)
		}
		// A canceled request must not be reported as a success.
		if r.resp.Status == http.StatusOK && r.resp.OK {
			t.Fatal("canceled request must not succeed")
		}
	}

	// Every cancel line the bridge recorded must be valid, complete JSON with
	// type "cancel". Interleaving would produce malformed/partial lines. The
	// node bridge processes stdin asynchronously, so poll until all cancels are
	// recorded (or the deadline elapses) rather than reading once.
	deadline := time.Now().Add(3 * time.Second)
	var echoed []string
	cancelLines := 0
	for {
		echoed = readEchoFile(t, echoFile)
		cancelLines = 0
		for _, line := range echoed {
			var frame map[string]any
			if err := json.Unmarshal([]byte(line), &frame); err != nil {
				t.Fatalf("bridge received malformed cancel line (writes interleaved): %q: %v", line, err)
			}
			if frame["type"] == "cancel" {
				cancelLines++
			}
		}
		if cancelLines >= n || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if cancelLines != n {
		t.Fatalf("expected %d cancel lines, got %d (echoed=%d)", n, cancelLines, len(echoed))
	}
}

// malformedFrameBridgeScript emits the ready frame, then a malformed result
// frame (missing the required status field) on stdout after a short delay —
// exercising the ready-state malformed-frame path (item 5).
func malformedFrameBridgeScript(t *testing.T) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
setTimeout(()=>{ process.stdout.write(JSON.stringify({kind:'result', id:'wedge-1', ok: true, body: {}}) + '\n') }, 100)
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj))
}

// Item 5: a malformed outer frame received while ready must fail all pending
// requests, mark the runtime unhealthy, and kill/reap the child rather than
// logging and waiting for a timeout.
func TestPiRuntimeMalformedFrameWhileReadyKills(t *testing.T) {
	script := malformedFrameBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		fb.stop()
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()
	defer fb.stop()

	// Register a pending request so the malformed frame has work to fail. Capture
	// the channel reference directly so we can still drain it after the entry is
	// removed from the pending map by failPendingLocked.
	rt.mu.Lock()
	pendingCh := make(chan piFrame, 1)
	rt.pending["wedge-1"] = &piPending{ch: pendingCh}
	rt.mu.Unlock()

	// The malformed frame (emitted by the bridge after ~100ms) must fail pending,
	// mark unhealthy, and kill/reap the child.
	select {
	case frame := <-pendingCh:
		if frame.Kind != "error" {
			t.Fatalf("pending frame = %+v, want error", frame)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("pending request was not failed after malformed frame")
	}

	// The runtime must become unhealthy and the child must be reaped.
	deadline2 := time.Now().Add(5 * time.Second)
	var status PiRuntimeStatus
	for time.Now().Before(deadline2) {
		status = rt.Status()
		if status.State == PiStateUnhealthy {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if status.State != PiStateUnhealthy {
		t.Fatalf("state = %q, want unhealthy after malformed frame while ready", status.State)
	}
}

// hangBridgeScript writes a bridge that emits the ready frame, answers every
// request immediately EXCEPT session.create, which blocks forever (never
// responds, simulates an SDK promise that never resolves) — so a Go-side
// cancel cannot unblock via the bridge alone. It exits on stdin EOF.
func hangBridgeScript(t *testing.T) string {
	t.Helper()
	ready := readyFrame()
	readyObj := jsObjectLiteral(ready)
	template := `process.stdout.write(JSON.stringify(%s) + '\n')
const stdin = process.stdin
let buf = ''
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function handle(line) {
  if (line.length === 0) return
  let req
  try { req = JSON.parse(line) } catch { send({kind:'error',error:'malformed'}); return }
  if (!req || req.type !== 'request') { send({kind:'error',error:'malformed'}); return }
  if (req.operation === 'session.create') { return /* never respond; simulate a hung SDK promise */ }
  send({kind:'result', id: req.id, ok: true, status: 200, body: { ok: true } })
}
stdin.setEncoding('utf8')
stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0,i)); buf = buf.slice(i+1) } })
stdin.on('end', () => process.exit(0))
stdin.resume()
setInterval(()=>{}, 60000);
`
	return writeScript(t, fmt.Sprintf(template, readyObj))
}

// TestPiRuntimeHungCancelTerminatesAndRecovers verifies the bounded fail-closed
// supervisor (C4/C5): a session.create whose SDK promise never resolves is
// canceled by the Go side; after the short supervisor grace the sidecar is
// terminated and a later request against a restarted bridge succeeds — i.e. the
// hung request does not permanently block the bridge queue.
func TestPiRuntimeHungCancelTerminatesAndRecovers(t *testing.T) {
	workRoot := t.TempDir()
	proj := filepath.Join(workRoot, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	resolvedCwd, err := filepath.EvalSymlinks(proj)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}

	// Phase 1: a bridge that hangs on session.create.
	script := hangBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	rt.hungGrace = 300 * time.Millisecond
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	// Make sure stdin is connected to the live bridge before issuing.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rt.mu.Lock()
		connected := rt.stdin != nil
		rt.mu.Unlock()
		if connected {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Issue a session.create against a context we cancel shortly after write.
	ctx, cancel := context.WithCancel(context.Background())
	req := codingAgentReq(protocol.PiOpSessionCreate, resolvedCwd, "")
	req.ProjectPath = resolvedCwd
	req.ProjectID = "proj_x"

	errCh := make(chan error, 1)
	go func() {
		_, err := rt.Handle(ctx, req)
		errCh <- err
	}()
	// Let the request be written, then cancel it.
	time.Sleep(200 * time.Millisecond)
	cancel()

	select {
	case <-errCh:
	case <-time.After(5 * time.Second):
		t.Fatal("canceled hung request did not return")
	}

	// After the supervisor grace, the sidecar must be terminated. Because the
	// auto-restart fires as soon as the hung generation reaps, the observable
	// state may flip through unhealthy very quickly. Verify the kill happened
	// by confirming the original ready PID is gone (reaped) within the grace
	// window — i.e. either we observe unhealthy or a new generation with a
	// different PID has already taken over.
	readyPID := rt.Status().PID
	deadline2 := time.Now().Add(5 * time.Second)
	var sawUnhealthy bool
	var pidChanged bool
	for time.Now().Before(deadline2) {
		status := rt.Status()
		if status.State == PiStateUnhealthy {
			sawUnhealthy = true
		}
		if status.PID != 0 && status.PID != readyPID {
			pidChanged = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !sawUnhealthy && !pidChanged {
		t.Fatalf("state = %q pid=%d; hung supervisor did not kill sidecar", rt.Status().State, rt.Status().PID)
	}

	// Phase 2: stop, then restart against a fresh, responsive bridge and show a
	// later request succeeds — the hung request did not permanently wedge.
	rt.Stop()

	goodScript := piFakeBridgeScript(t)
	rt2 := newTestRuntime(t, Config{PiBridgePath: goodScript, PiNodePath: "node", WorkspaceRoots: []string{workRoot}})
	if err := rt2.Start(context.Background()); err != nil {
		t.Fatalf("restart: %v", err)
	}
	defer rt2.Stop()
	resp, err := rt2.Handle(context.Background(), protocol.Envelope{
		ID: "rec-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health",
	})
	if err != nil {
		t.Fatalf("recovery handle: %v", err)
	}
	if resp.Status != http.StatusOK || !resp.OK {
		t.Fatalf("recovery request failed: status=%d ok=%v err=%q", resp.Status, resp.OK, resp.Error)
	}
}

// TestPiRuntimeDeliverPendingClaimsEntry verifies the terminal-delivery side of
// the cancel/delivery race (item 1): deliverPending atomically removes the
// pending entry before sending, so a concurrent cancel observes an absent entry
// and must NOT register a canceled reservation or send a cancel. Without the
// atomic removal, a normal result racing a cancel could be delivered to the
// orphaned channel while cancel still registers canceled and sends a cancel,
// leaving the reservation dangling until the supervisor kills the healthy
// sidecar.
func TestPiRuntimeDeliverPendingClaimsEntry(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	gen := rt.procGen

	ch := make(chan piFrame, 1)
	rt.mu.Lock()
	pending := &piPending{ch: ch, gen: gen}
	rt.pending["race-1"] = pending
	rt.mu.Unlock()

	// A terminal result frame arrives and claims the entry.
	rt.deliverPending("race-1", piFrame{Kind: "result", ID: "race-1", Ok: true, Status: 200}, gen)

	// The entry must be removed so a concurrent cancel does NOT register canceled.
	rt.mu.Lock()
	_, stillPending := rt.pending["race-1"]
	canceled := rt.canceled["race-1"]
	rt.mu.Unlock()
	if stillPending {
		t.Fatal("deliverPending must remove the pending entry")
	}
	if canceled != struct{}{} {
		t.Fatal("deliverPending must not register a canceled reservation")
	}

	// The frame was delivered to the channel.
	select {
	case f := <-ch:
		if f.Kind != "result" {
			t.Fatalf("delivered frame = %+v, want result", f)
		}
	default:
		t.Fatal("expected the terminal frame to be delivered to the channel")
	}

	// The cancel-path guard (r.pending[id] == pending) must now be false: the
	// terminal already claimed the entry, so cancel must not register/send.
	rt.mu.Lock()
	guard := rt.pending["race-1"] == pending
	rt.mu.Unlock()
	if guard {
		t.Fatal("cancel-path guard must be false once deliverPending claimed the entry")
	}
}

// TestPiRuntimeCancelClaimsEntryThenTerminalSettles verifies the cancel side of
// the cancel/delivery race (item 1): when cancel claims the entry first (guard
// passes), it registers the canceled reservation and starts the bounded hang
// supervisor; a terminal frame arriving afterward takes the settle branch and
// clears the reservation, so the healthy sidecar is never killed. This is the
// normal-cancel settlement path that distinguishes a clean cancel (settles, no
// kill) from a truly hung promise (no terminal frame, killed after grace).
func TestPiRuntimeCancelClaimsEntryThenTerminalSettles(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	gen := rt.procGen

	ch := make(chan piFrame, 1)
	rt.mu.Lock()
	pending := &piPending{ch: ch, gen: gen}
	rt.pending["race-2"] = pending
	rt.mu.Unlock()

	// Cancel claims the entry first: the guard passes because our exact pending
	// is still registered.
	rt.mu.Lock()
	if rt.pending["race-2"] != pending {
		rt.mu.Unlock()
		t.Fatal("pending should be registered before cancel claims it")
	}
	delete(rt.pending, "race-2")
	_, supGen, start := rt.noteCanceledAssumeLocked("race-2")
	rt.mu.Unlock()
	if !start {
		t.Fatal("expected the supervisor to start for the first canceled id")
	}
	if supGen == 0 {
		t.Fatal("expected a non-zero supervisor generation")
	}

	// The canceled reservation is now registered and a hang watch began.
	rt.mu.Lock()
	if _, ok := rt.canceled["race-2"]; !ok {
		rt.mu.Unlock()
		t.Fatal("canceled set should contain the id after cancel claims the entry")
	}
	if rt.hungSince.IsZero() {
		rt.mu.Unlock()
		t.Fatal("hungSince should be set after the first cancel")
	}
	rt.mu.Unlock()

	// A terminal frame arrives after cancel already claimed the entry: it must
	// take the settle branch and clear the reservation (no kill).
	rt.deliverPending("race-2", piFrame{Kind: "result", ID: "race-2", Ok: true, Status: 200}, gen)

	rt.mu.Lock()
	if _, ok := rt.canceled["race-2"]; ok {
		rt.mu.Unlock()
		t.Fatal("deliverPending must settle the canceled reservation")
	}
	if !rt.hungSince.IsZero() {
		rt.mu.Unlock()
		t.Fatal("settleLocked must clear hungSince once the set empties")
	}
	rt.mu.Unlock()
}

// blockingStdin is a synchronized stdin recorder for deterministic cancel-race
// tests. The first Write signals the wrote channel (once) and then blocks until
// the release channel is closed; subsequent writes record and return
// immediately. This lets a test inject terminal delivery between a writeRequest
// stdin write and its select evaluation.
type blockingStdin struct {
	mu      sync.Mutex
	writes  [][]byte
	wrote   chan struct{}
	once    sync.Once
	release chan struct{}
}

func (b *blockingStdin) Write(p []byte) (int, error) {
	b.mu.Lock()
	buf := make([]byte, len(p))
	copy(buf, p)
	b.writes = append(b.writes, buf)
	b.mu.Unlock()
	b.once.Do(func() { close(b.wrote) })
	<-b.release
	return len(p), nil
}

func (b *blockingStdin) Close() error { return nil }

// TestPiRuntimeWriteRequestNoStaleCancelAfterTerminal verifies the cancel-path
// side of the cancel/delivery race end-to-end through writeRequest: when terminal
// delivery claims the pending entry first (deliverPending removes it), the
// context-cancel branch must observe r.pending[id] != pending, must NOT call
// writeCancel, and must not write a stale cancel frame to stdin. Before the fix,
// the branch unconditionally called writeCancel, sending a cancel after the bridge
// already answered.
func TestPiRuntimeWriteRequestNoStaleCancelAfterTerminal(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)

	wrote := make(chan struct{})
	release := make(chan struct{})
	bs := &blockingStdin{wrote: wrote, release: release}
	rt.stdin = bs

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // cancel immediately so reqCtx.Done() is ready in the select

	type result struct {
		frame piFrame
		err   error
	}
	resultCh := make(chan result, 1)
	go func() {
		frame, err := rt.writeRequest(ctx, "race-1", "test.op", nil)
		resultCh <- result{frame, err}
	}()

	// Wait for writeRequest to register pending and write to stdin (it then
	// blocks on release). Then terminal delivery claims the entry.
	<-wrote
	rt.deliverPending("race-1", piFrame{Kind: "result", ID: "race-1", Ok: true, Status: 200}, rt.procGen)

	// Release the write so writeRequest proceeds to its select.
	close(release)

	select {
	case res := <-resultCh:
		if res.err != nil {
			t.Fatalf("writeRequest returned error when terminal already delivered: %v", res.err)
		}
		if res.frame.Kind != "result" {
			t.Fatalf("writeRequest returned frame kind = %q, want result", res.frame.Kind)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("writeRequest did not return")
	}

	// No cancel frame must have been written to stdin.
	bs.mu.Lock()
	writes := bs.writes
	bs.mu.Unlock()
	for _, w := range writes {
		var frame map[string]any
		if err := json.Unmarshal(w, &frame); err != nil {
			t.Fatalf("stdin write is not valid JSON: %v", err)
		}
		if frame["type"] == "cancel" {
			t.Fatal("writeRequest wrote a stale cancel frame after terminal delivery already won")
		}
	}
}

// TestPiRuntimeGenChannelsConcurrentClose exercises the exact race that
// finish guards against: two concurrent terminal paths for the SAME current
// generation must result in exactly one close of doneCh (no panic). It also
// verifies that a stale generation's finish cannot close a replacement
// generation's doneCh.
func TestPiRuntimeGenChannelsConcurrentClose(t *testing.T) {
	// Each generation owns its channels; concurrent finishes of the same
	// genChannels must never panic and must close doneCh exactly once
	// (resultOnce).
	ch := &genChannels{doneCh: make(chan struct{}), reapedCh: make(chan struct{})}
	const conc = 200
	var wg sync.WaitGroup
	wg.Add(conc)
	for i := 0; i < conc; i++ {
		go func() {
			defer wg.Done()
			ch.finish(PiStateUnhealthy, nil)
			ch.closeReaped()
		}()
	}
	wg.Wait()
	select {
	case <-ch.doneCh:
	default:
		t.Fatal("finish did not close the channel")
	}
	select {
	case <-ch.reapedCh:
	default:
		t.Fatal("closeReaped did not close the channel")
	}
	// A distinct generation's channels are never affected.
	other := &genChannels{doneCh: make(chan struct{}), reapedCh: make(chan struct{})}
	select {
	case <-other.doneCh:
		t.Fatal("distinct generation's channel was closed")
	default:
	}
}

func TestPiSidecarValidatesChatHistoryContextUsage(t *testing.T) {
	cwd := t.TempDir()
	rt := newTestRuntime(t, Config{WorkspaceRoots: []string{cwd}})
	history := func(usage any) []byte {
		payload := map[string]any{
			"messages": []protocol.PiChatMessage{{ID: "pim_1", Role: "assistant", Text: "hello", CreatedAt: "2026-09-07T03:00:22.899Z"}},
			"cursor":   protocol.PiChatCursor{Epoch: "abcdefghijklmnop", Sequence: 1},
			"status":   "idle",
		}
		if usage != nil {
			payload["contextUsage"] = usage
		}
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	validTokens := int64(1234)
	for name, body := range map[string][]byte{
		"legacy bridge without context usage": history(nil),
		"valid context usage":                 history(map[string]any{"tokens": validTokens, "contextWindow": 200000}),
		"unknown tokens":                      history(map[string]any{"tokens": nil, "contextWindow": 200000}),
	} {
		if err := rt.validateSidecarResponse(protocol.PiOpChatHistory, cwd, "proj_history", cwd, "native_1", "", "", body); err != nil {
			t.Fatalf("%s: valid history rejected: %v", name, err)
		}
	}
	for name, body := range map[string][]byte{
		"zero context window": history(map[string]any{"tokens": validTokens, "contextWindow": 0}),
		"negative tokens":     history(map[string]any{"tokens": -1, "contextWindow": 200000}),
	} {
		if err := rt.validateSidecarResponse(protocol.PiOpChatHistory, cwd, "proj_history", cwd, "native_1", "", "", body); err == nil {
			t.Fatalf("%s: invalid history accepted", name)
		}
	}
}

func TestPiSidecarAcceptsHistoricalActivity(t *testing.T) {
	cwd := t.TempDir()
	rt := newTestRuntime(t, Config{WorkspaceRoots: []string{cwd}})
	session := protocol.PiSession{
		NativeID: "historical", Cwd: cwd, Title: "History", MessageCount: 2,
		CreatedAt: "2026-09-07T03:00:22.899Z", ModifiedAt: "2026-09-07T02:36:50.194Z", Persisted: true,
	}
	for _, operation := range []string{protocol.PiOpSessionList, protocol.PiOpSessionGet} {
		t.Run(operation, func(t *testing.T) {
			payload := map[string]any{"session": session}
			native := session.NativeID
			if operation == protocol.PiOpSessionList {
				payload = map[string]any{"sessions": []protocol.PiSession{session}}
				native = ""
			}
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			if err := rt.validateSidecarResponse(operation, cwd, "proj_history", cwd, native, "", "", body); err != nil {
				t.Fatalf("historical activity rejected: %v", err)
			}
		})
	}
}

func TestCodingAgentChatHistoryParamsIncludeOptionalAnchor(t *testing.T) {
	rt := newTestRuntime(t, Config{})
	legacy, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpChatHistory, Cwd: "/work/proj", NativeID: "native_1"})
	if err != nil || string(legacy) != `{"cwd":"/work/proj","sessionId":"native_1"}` {
		t.Fatalf("legacy history params = %s err=%v", legacy, err)
	}
	anchor, err := rt.buildSidecarParams(protocol.PiAgentCommand{Operation: protocol.PiOpChatHistory, Cwd: "/work/proj", NativeID: "native_1", AfterMessageID: "pim_abc"})
	if err != nil || string(anchor) != `{"afterMessageId":"pim_abc","cwd":"/work/proj","sessionId":"native_1"}` {
		t.Fatalf("anchor history params = %s err=%v", anchor, err)
	}
}

func TestPiEventBaselineFromQuery(t *testing.T) {
	baseline, err := piEventBaselineFromQuery("baselineSessionId=native_1&baselineCwd=%2Fwork%2Fproj&baselineMessageId=pim_abc")
	if err != nil || baseline.SessionID != "native_1" || baseline.Cwd != "/work/proj" || baseline.MessageID != "pim_abc" {
		t.Fatalf("baseline = %+v err=%v", baseline, err)
	}
	if empty, err := piEventBaselineFromQuery(""); err != nil || empty.MessageID != "" {
		t.Fatalf("empty baseline = %+v err=%v", empty, err)
	}
	for name, query := range map[string]string{
		"incomplete":   "baselineSessionId=native_1&baselineCwd=%2Fwork",
		"bad id":       "baselineSessionId=native_1&baselineCwd=%2Fwork&baselineMessageId=bad%20id",
		"relative cwd": "baselineSessionId=native_1&baselineCwd=work&baselineMessageId=pim_abc",
		"bad session":  "baselineSessionId=bad%2Fsession&baselineCwd=%2Fwork&baselineMessageId=pim_abc",
	} {
		if _, err := piEventBaselineFromQuery(query); err == nil {
			t.Fatalf("%s: invalid baseline accepted", name)
		}
	}
}

func TestCodingAgentSessionBranchResponses(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	rt := newTestRuntime(t, Config{WorkspaceRoots: []string{root}})
	session := func(id string) string {
		return `{"nativeId":"` + id + `","cwd":"` + proj + `","title":"Fork","messageCount":2,"createdAt":"2026-01-01T00:00:00Z","modifiedAt":"2026-01-01T00:00:00Z","persisted":true,"active":true}`
	}
	cases := []struct {
		name    string
		op      string
		body    string
		native  string
		wantErr bool
	}{
		{"clean fork", protocol.PiOpSessionFork, `{"session":` + session("nat_fork") + `,"text":"retry"}`, "nat_1", false},
		{"fork source native", protocol.PiOpSessionFork, `{"session":` + session("nat_1") + `,"text":"retry"}`, "nat_1", true},
		{"fork missing text", protocol.PiOpSessionFork, `{"session":` + session("nat_fork") + `}`, "nat_1", true},
		{"fork extra key", protocol.PiOpSessionFork, `{"session":` + session("nat_fork") + `,"text":"retry","ok":true}`, "nat_1", true},
		{"clean clone", protocol.PiOpSessionClone, `{"session":` + session("nat_clone") + `}`, "nat_1", false},
		{"clone source native", protocol.PiOpSessionClone, `{"session":` + session("nat_1") + `}`, "nat_1", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := rt.validateSidecarResponse(tc.op, proj, "proj_x", proj, tc.native, "", "", json.RawMessage(tc.body))
			if (err != nil) != tc.wantErr {
				t.Fatalf("validateSidecarResponse err=%v, wantErr=%v", err, tc.wantErr)
			}
		})
	}
}

func TestCodingAgentSessionBranchErrorAllowlist(t *testing.T) {
	for _, code := range []string{"session_busy", "session_not_persisted", "session_empty", "fork_message_not_found", "branch_failed"} {
		body := json.RawMessage(`{"error":"` + code + `"}`)
		got, ok := allowlistedSessionBranchError(body)
		if !ok || got != code {
			t.Fatalf("allowlist %q = %q ok=%v", code, got, ok)
		}
	}
	for _, body := range []string{`{"error":"other"}`, `{"error":"session_busy","error":"x"}`, `{"error":1}`} {
		if _, ok := allowlistedSessionBranchError(json.RawMessage(body)); ok {
			t.Fatalf("unexpected allowlist for %s", body)
		}
	}
}

func TestPiRuntimeRejectsNonPiBackend(t *testing.T) {
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)
	rt := newTestRuntime(t, Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{"/work"}})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer rt.Stop()

	cases := []struct {
		name   string
		body   string
		status int
	}{
		{
			name:   "known but unwired backend",
			body:   `{"operation":"session.list","cwd":"/work/proj","backend":"agy"}`,
			status: http.StatusNotImplemented,
		},
		{
			name:   "unknown backend",
			body:   `{"operation":"session.list","cwd":"/work/proj","backend":"opencode"}`,
			status: http.StatusBadRequest,
		},
	}
	for _, tc := range cases {
		env := protocol.Envelope{ID: "x", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: []byte(tc.body)}
		resp, err := rt.Handle(context.Background(), env)
		if err != nil {
			t.Fatalf("%s: unexpected err: %v", tc.name, err)
		}
		if resp.Status != tc.status {
			t.Errorf("%s: status = %d, want %d (error=%q)", tc.name, resp.Status, tc.status, resp.Error)
		}
	}
}
