package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os/exec"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type fakeBridge struct {
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser
	cmd    *exec.Cmd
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
	return `{"kind":"ready","protocolVersion":"pi-bridge.v1","sdkVersion":"0.84.1","capabilities":{"health":true,"chat":false,"events":false,"direct":false,"sdkPackage":"@earendil-works/pi-coding-agent","sdkVersion":"0.84.1","protocolVersion":"pi-bridge.v1"}}`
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
	if frame.Capabilities == nil || !frame.Capabilities.Health || frame.Capabilities.Chat || frame.Capabilities.Events || frame.Capabilities.Direct {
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
	if !strings.Contains(string(resp.Body), "\"health\":true") || !strings.Contains(string(resp.Body), "\"chat\":false") {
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

func TestPiRuntimeNotConfigured(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "", PiNodePath: "node"})
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	status := rt.Status()
	if status.State != PiStateNotConfigured {
		t.Fatalf("state = %q, want not_configured", status.State)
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

func TestPiRuntimeReadyMismatchVersion(t *testing.T) {
	frame := piFrame{
		Kind:            "ready",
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
		ProtocolVersion: piProtocolVersion,
		SDKVersion:      piExpectedSDKVersion,
		Capabilities: &PiRuntimeCapabilities{
			Health: true, Chat: true, Events: false, Direct: false,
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
	case <-time.After(piStopTimeout + 2*time.Second):
		t.Fatal("Stop did not complete within reap timeout")
	}
	fb.stop()
	status := rt.Status()
	if status.State != PiStateStopped {
		t.Fatalf("state = %q, want stopped", status.State)
	}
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
