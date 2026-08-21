package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestValidateConfigHybrid(t *testing.T) {
	if err := ValidateConfig(Config{BackendKind: "hybrid"}); err != nil {
		t.Fatalf("hybrid should be valid: %v", err)
	}
}

func TestSaveConfigRoundTripsHybrid(t *testing.T) {
	setConfigHome(t)
	config := Config{
		CloudURL:    "https://cloud.example.com",
		DeviceID:    "dev_hybrid",
		DeviceToken: "token_hybrid",
		BackendKind: "hybrid",
	}
	if err := SaveConfig(config); err != nil {
		t.Fatalf("save config: %v", err)
	}
	loaded := LoadConfig()
	if loaded.BackendKind != "hybrid" {
		t.Fatalf("loaded backendKind = %q, want hybrid", loaded.BackendKind)
	}
}

func TestBackendRouterHybridSupportsBoth(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	if !router.SupportsOpencode() {
		t.Fatal("hybrid should support opencode")
	}
	if !router.SupportsPi() {
		t.Fatal("hybrid should support pi")
	}
	if router.OpencodeManager() == nil {
		t.Fatal("hybrid should have opencode manager")
	}
	if router.PiRuntime() == nil {
		t.Fatal("hybrid should have pi runtime")
	}
}

func TestBackendRouterOpencodeOnly(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)
	if !router.SupportsOpencode() {
		t.Fatal("opencode should support opencode")
	}
	if router.SupportsPi() {
		t.Fatal("opencode should not support pi")
	}
	if router.EventHandler() == nil {
		t.Fatal("opencode should have event handler")
	}
}

func TestBackendRouterPiOnly(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "pi", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	if router.SupportsOpencode() {
		t.Fatal("pi should not support opencode")
	}
	if !router.SupportsPi() {
		t.Fatal("pi should support pi")
	}
	if router.EventHandler() == nil {
		t.Fatal("pi should have an event handler")
	}
}

func TestBackendRouterTargetMatrix(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	pi, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", Target: protocol.RouteTargetPi})
	if err != nil {
		t.Fatalf("TargetPi route: %v", err)
	}
	if pi.OK || pi.Status != http.StatusServiceUnavailable {
		// Pi not ready (no sidecar in test) -> 503, which is the expected fail-closed.
		if pi.Status != http.StatusServiceUnavailable {
			t.Fatalf("TargetPi expected 503 (pi unready), got status=%d ok=%v err=%q", pi.Status, pi.OK, pi.Error)
		}
	}

	// TargetOpencode for an allowlisted path should reach the proxy (and fail
	// closed because no serve is running, but it must NOT be routed to Pi).
	opencode, err := router.Handle(context.Background(), protocol.Envelope{ID: "2", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Target: protocol.RouteTargetOpencode})
	if err != nil {
		t.Fatalf("TargetOpencode route: %v", err)
	}
	if opencode.Status == http.StatusBadRequest && opencode.Error == "pi backend is not available" {
		t.Fatal("TargetOpencode must not be routed to Pi")
	}

	// TargetAgent -> aggregate diagnostics.
	caps, err := router.Handle(context.Background(), protocol.Envelope{ID: "3", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/cm/backend-capabilities", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("TargetAgent route: %v", err)
	}
	if !caps.OK {
		t.Fatalf("TargetAgent capabilities should be OK, got %q", caps.Error)
	}
	var got hybridCapabilities
	if err := json.Unmarshal(caps.Body, &got); err != nil {
		t.Fatalf("unmarshal capabilities: %v", err)
	}
	if len(got.Backends) != 2 {
		t.Fatalf("expected 2 backends, got %d (%v)", len(got.Backends), got.Backends)
	}
	if got.Opencode == nil || !got.Opencode.Health {
		t.Fatal("opencode capabilities should report health=true")
	}
}

func TestBackendRouterInvalidTargetFailsClosed(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1"}, nil)
	resp, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Target: "bogus"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if resp.OK {
		t.Fatal("invalid target should fail closed")
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("invalid target expected 400, got %d", resp.Status)
	}
}

func TestBackendRouterEmptyTargetCompat(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	// POST /cm/coding-agent with empty target -> Pi (fail closed, unready).
	pi, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent"})
	if err != nil {
		t.Fatalf("empty-target coding-agent: %v", err)
	}
	if pi.Status != http.StatusServiceUnavailable {
		t.Fatalf("empty-target coding-agent expected 503, got %d", pi.Status)
	}

	// Ambiguous diagnostics with empty target -> aggregate.
	health, err := router.Handle(context.Background(), protocol.Envelope{ID: "2", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health"})
	if err != nil {
		t.Fatalf("empty-target health: %v", err)
	}
	if !health.OK {
		t.Fatalf("empty-target health should be OK, got %q", health.Error)
	}
	var got hybridHealth
	if err := json.Unmarshal(health.Body, &got); err != nil {
		t.Fatalf("unmarshal health: %v", err)
	}
	if got.Opencode == nil || got.Pi == nil {
		t.Fatal("hybrid health should report both backends")
	}

	// OpenCode-shaped path with empty target -> OpenCode.
	oc, err := router.Handle(context.Background(), protocol.Envelope{ID: "3", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/agent"})
	if err != nil {
		t.Fatalf("empty-target opencode path: %v", err)
	}
	if oc.Status == http.StatusBadRequest {
		t.Fatalf("empty-target opencode path should route to opencode, got 400 %q", oc.Error)
	}
}

func TestBackendRouterEmptyTargetUnknownPathFailsClosed(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1"}, nil)
	resp, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/not-a-real-path"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if resp.OK || resp.Status != http.StatusBadRequest {
		t.Fatalf("unknown empty-target path should fail closed 400, got ok=%v status=%d", resp.OK, resp.Status)
	}
}

func TestBackendRouterStopDetachesPiExactlyOnce(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	pi := router.PiRuntime()
	if pi == nil {
		t.Fatal("expected pi runtime")
	}
	detached := router.Stop()
	if detached != pi {
		t.Fatal("Stop should detach the pi runtime")
	}
	if router.PiRuntime() != nil {
		t.Fatal("router pi should be nil after Stop")
	}
	// Second Stop returns nil (already detached) and must not panic.
	if again := router.Stop(); again != nil {
		t.Fatal("second Stop should return nil")
	}
}

func TestBackendRouterOnDisconnectNoOpWithoutOpencode(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "pi", DeviceID: "dev_1"}, nil)
	// Must not panic when OpenCode is absent.
	router.OnDisconnect()
}

func TestBackendRouterHybridOneTunnelServesBothBackends(t *testing.T) {
	// One router, one device: a hybrid request to an OpenCode-shaped path and a
	// Pi catalog/diagnostics request must both be dispatchable through the same
	// Handle without cross-routing.
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	// OpenCode-shaped GET /agent (allowlisted) must route to OpenCode, not Pi.
	opencode, err := router.Handle(context.Background(), protocol.Envelope{ID: "oc", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/agent"})
	if err != nil {
		t.Fatalf("opencode path: %v", err)
	}
	if opencode.Status == http.StatusBadRequest && opencode.Error == "pi backend is not available" {
		t.Fatal("OpenCode path must not be routed to Pi")
	}

	// Pi diagnostics with stamped target -> aggregate (hybrid).
	health, err := router.Handle(context.Background(), protocol.Envelope{ID: "pi", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("pi diagnostics: %v", err)
	}
	if !health.OK {
		t.Fatalf("aggregate health should be OK: %q", health.Error)
	}
	var got hybridHealth
	if err := json.Unmarshal(health.Body, &got); err != nil {
		t.Fatalf("unmarshal health: %v", err)
	}
	if got.Opencode == nil || got.Pi == nil {
		t.Fatal("hybrid health must report both backends")
	}
}

func TestBackendRouterEventsAndDirectNeverRoutePi(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	// Direct offer path with empty target must route to OpenCode, never Pi.
	direct, err := router.Handle(context.Background(), protocol.Envelope{ID: "d", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: protocol.DirectOfferPath})
	if err != nil {
		t.Fatalf("direct offer: %v", err)
	}
	if direct.Status == http.StatusBadRequest && direct.Error == "pi backend is not available" {
		t.Fatal("direct offer must not be routed to Pi")
	}

	// Event subscription path with empty target must route to OpenCode.
	ev, err := router.Handle(context.Background(), protocol.Envelope{ID: "e", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/event"})
	if err != nil {
		t.Fatalf("event path: %v", err)
	}
	if ev.Status == http.StatusBadRequest && ev.Error == "pi backend is not available" {
		t.Fatal("event path must not be routed to Pi")
	}
}

func TestBackendRouterAggregateCapabilitiesWhenPiUnready(t *testing.T) {
	// Hybrid with Pi configured but not running: aggregate still reports both
	// backends as enabled; Pi capabilities are nil (not ready).
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	resp, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/cm/backend-capabilities", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("capabilities: %v", err)
	}
	if !resp.OK {
		t.Fatalf("capabilities should be OK: %q", resp.Error)
	}
	var got hybridCapabilities
	if err := json.Unmarshal(resp.Body, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(got.Backends) != 2 {
		t.Fatalf("expected 2 backends, got %d", len(got.Backends))
	}
	if got.Pi != nil {
		t.Fatal("unready pi should report nil capabilities")
	}
}

func TestHandleAgentRequiresExactBareGet(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	// POST must be rejected.
	post, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/global/health", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	if post.Status != http.StatusMethodNotAllowed {
		t.Fatalf("POST expected 405, got %d (%q)", post.Status, post.Error)
	}

	// Body must be rejected.
	body, err := router.Handle(context.Background(), protocol.Envelope{ID: "2", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Body: json.RawMessage(`{}`), Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("body: %v", err)
	}
	if body.Status != http.StatusBadRequest {
		t.Fatalf("body expected 400, got %d (%q)", body.Status, body.Error)
	}

	// Query must be rejected.
	query, err := router.Handle(context.Background(), protocol.Envelope{ID: "3", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Query: "x=y", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("query: %v", err)
	}
	if query.Status != http.StatusBadRequest {
		t.Fatalf("query expected 400, got %d (%q)", query.Status, query.Error)
	}

	// Project claims must be rejected.
	proj, err := router.Handle(context.Background(), protocol.Envelope{ID: "4", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/cm/backend-capabilities", ProjectPath: "/work", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("project: %v", err)
	}
	if proj.Status != http.StatusBadRequest {
		t.Fatalf("project expected 400, got %d (%q)", proj.Status, proj.Error)
	}

	// Unknown path fails closed.
	unknown, err := router.Handle(context.Background(), protocol.Envelope{ID: "5", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/nope", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("unknown: %v", err)
	}
	if unknown.Status != http.StatusNotImplemented {
		t.Fatalf("unknown path expected 501, got %d (%q)", unknown.Status, unknown.Error)
	}
}

func TestOpencodeHealthAvailableBeforeServe(t *testing.T) {
	// Opencode-only router with no serve started: OpenCode must report available
	// (the manager exists) but not running/healthy, and must NOT mark degraded.
	// This isolates lazy OpenCode availability from Pi-side readiness.
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)
	resp, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Target: protocol.RouteTargetAgent})
	if err != nil {
		t.Fatalf("health: %v", err)
	}
	if !resp.OK {
		t.Fatalf("health should be OK: %q", resp.Error)
	}
	var got hybridHealth
	if err := json.Unmarshal(resp.Body, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got.Opencode == nil {
		t.Fatal("expected opencode health")
	}
	if !got.Opencode.Available {
		t.Fatal("opencode should be available (manager exists)")
	}
	if got.Opencode.Running {
		t.Fatal("opencode should not report running before a serve starts")
	}
	if got.Opencode.Healthy {
		t.Fatal("opencode should not report healthy before a serve starts")
	}
	if got.Degraded {
		t.Fatal("lazy opencode with no serve must not be degraded")
	}
}

func TestTargetOpencodeCodingAgentFailsClosed(t *testing.T) {
	// /cm/coding-agent is not on the OpenCode allowlist, so a stamped
	// TargetOpencode must fail through the proxy (403), never reach Pi.
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	resp, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", Target: protocol.RouteTargetOpencode})
	if err != nil {
		t.Fatalf("route: %v", err)
	}
	if resp.OK {
		t.Fatal("TargetOpencode /cm/coding-agent must fail closed")
	}
	if resp.Status != http.StatusForbidden {
		t.Fatalf("expected 403 from opencode allowlist, got %d (%q)", resp.Status, resp.Error)
	}
}

func TestEmptyTargetCodingAgentFailsClosedWithoutPi(t *testing.T) {
	// Without Pi, an empty-target /cm/coding-agent must fail closed rather than
	// route to an absent backend.
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)
	resp, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent"})
	if err != nil {
		t.Fatalf("route: %v", err)
	}
	if resp.OK || resp.Status != http.StatusBadRequest {
		t.Fatalf("expected 400 fail-closed, got ok=%v status=%d (%q)", resp.OK, resp.Status, resp.Error)
	}
}

func TestBackendRouterPiLifecycle(t *testing.T) {
	// End-to-end lifecycle: StartPi launches the sidecar, Stop detaches it,
	// and the detached runtime can be stopped exactly once.
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: script, PiNodePath: "node"}, nil)
	if !router.SupportsPi() {
		t.Fatal("hybrid should support pi")
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	doneCh, err := router.StartPi(ctx)
	if err != nil {
		t.Fatalf("StartPi: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close within 5s")
	}
	if !router.PiRuntime().IsReady() {
		t.Fatal("pi runtime should be ready after doneCh")
	}

	// Stop detaches Pi from the router; the returned runtime is stoppable.
	detached := router.Stop()
	if detached == nil {
		t.Fatal("Stop should return the detached pi runtime")
	}
	if router.PiRuntime() != nil {
		t.Fatal("router pi should be nil after Stop")
	}
	detached.Stop()

	// A second router Stop returns nil and must not panic.
	if again := router.Stop(); again != nil {
		t.Fatal("second Stop should return nil")
	}
}

func TestHandleAgentAllowsTrustedTimeoutMS(t *testing.T) {
	// Cloud's agentTunnel stamps TimeoutMS from the context deadline after
	// public validation. The aggregate diagnostics path must allow this
	// trusted nonzero TimeoutMS while still rejecting caller-like claims.
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	// TimeoutMS set (as Cloud does) must succeed.
	timeout, err := router.Handle(context.Background(), protocol.Envelope{
		ID:        "1",
		Type:      protocol.MessageTypeRequest,
		Method:    http.MethodGet,
		Path:      "/global/health",
		Target:    protocol.RouteTargetAgent,
		TimeoutMS: 30000,
	})
	if err != nil {
		t.Fatalf("TimeoutMS: %v", err)
	}
	if !timeout.OK {
		t.Fatalf("TimeoutMS should succeed, got %q", timeout.Error)
	}

	// Forbidden fields must still be rejected.
	forbidden, err := router.Handle(context.Background(), protocol.Envelope{
		ID:        "2",
		Type:      protocol.MessageTypeRequest,
		Method:    http.MethodGet,
		Path:      "/global/health",
		Target:    protocol.RouteTargetAgent,
		TimeoutMS: 30000,
		Body:      json.RawMessage(`{}`),
	})
	if err != nil {
		t.Fatalf("forbidden: %v", err)
	}
	if forbidden.Status != http.StatusBadRequest {
		t.Fatalf("body expected 400, got %d (%q)", forbidden.Status, forbidden.Error)
	}
}

func TestPiStateReadyReportsAvailableAndRunning(t *testing.T) {
	// Aggregate health must report Available=true and Running=true when the
	// sidecar is ready, so the aggregate reflects a live backend.
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: script, PiNodePath: "node"}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh, err := router.StartPi(ctx)
	if err != nil {
		t.Fatalf("StartPi: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close within 5s")
	}

	resp, err := router.Handle(context.Background(), protocol.Envelope{
		ID:     "1",
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTargetAgent,
	})
	if err != nil {
		t.Fatalf("health: %v", err)
	}
	if !resp.OK {
		t.Fatalf("health should be OK: %q", resp.Error)
	}
	var got hybridHealth
	if err := json.Unmarshal(resp.Body, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got.Pi == nil {
		t.Fatal("expected pi health")
	}
	if !got.Pi.Available {
		t.Fatal("ready pi should report available=true")
	}
	if !got.Pi.Running {
		t.Fatal("ready pi should report running=true")
	}
	if !got.Pi.Healthy {
		t.Fatal("ready pi should report healthy=true")
	}
	if got.Pi.Status != "ready" {
		t.Fatalf("ready pi status = %q, want ready", got.Pi.Status)
	}

	capsResp, err := router.Handle(context.Background(), protocol.Envelope{
		ID:     "2",
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/cm/backend-capabilities",
		Target: protocol.RouteTargetAgent,
	})
	if err != nil || !capsResp.OK {
		t.Fatalf("capabilities: ok=%v err=%v response=%q", capsResp.OK, err, capsResp.Error)
	}
	var caps hybridCapabilities
	if err := json.Unmarshal(capsResp.Body, &caps); err != nil {
		t.Fatalf("unmarshal capabilities: %v", err)
	}
	if caps.Pi == nil || !caps.Pi.ModelCatalog || !caps.Pi.ModelSelection || caps.Pi.ModelInvocation || !caps.Pi.ReadOnlyTools {
		t.Fatalf("pi model capabilities = %+v", caps.Pi)
	}
}

// piSlowBridgeScript writes a Node bridge that sends the ready frame and
// delays its response to every request by delayMS milliseconds, so tests can
// observe a Pi handler in-flight.
func piSlowBridgeScript(t *testing.T, delayMS int) string {
	t.Helper()
	body := fmt.Sprintf(`import * as r from 'node:readline';
const rl = r.createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
function writeFrame(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
writeFrame({kind:"ready",version:process.version,sdkVersion:"0.84.1",protocolVersion:"pi-bridge.v7",capabilities:{health:true,chat:true,events:true,direct:false,modelCatalog:true,modelSelection:true,modelInvocation:false,readOnlyTools:true,projects:true,sessionCatalog:true,sessionCreate:true,sessionClose:true,multiProject:true,sdkPackage:"@earendil-works/pi-coding-agent",sdkVersion:"0.84.1",protocolVersion:"pi-bridge.v7"}});
for await (const line of rl) {
  let p; try { p = JSON.parse(line); } catch { continue; }
  if (p && p.type === 'request') {
    setTimeout(() => { writeFrame({kind:"result",id:p.id,ok:true,status:200,body:{projects:[]}}); }, %d);
  }
}
`, delayMS)
	path := t.TempDir() + "/slow-bridge.js"
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatalf("write slow bridge: %v", err)
	}
	return path
}

func TestBackendRouterStopWaitsForActiveHandlers(t *testing.T) {
	// Stop must wait for an in-flight Pi handler to complete before detaching
	// the runtime, and later requests must fail unavailable.
	script := piSlowBridgeScript(t, 300)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: script, PiNodePath: "node"}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	doneCh, err := router.StartPi(ctx)
	if err != nil {
		t.Fatalf("StartPi: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close within 5s")
	}

	// Kick off a handler that blocks on the sidecar, then call Stop
	// concurrently. Stop must not return until the handler finishes.
	handlerStarted := make(chan struct{})
	handlerDone := make(chan struct{})
	go func() {
		close(handlerStarted)
		// coding-agent path goes through Pi and blocks on the sidecar.
		router.Handle(ctx, protocol.Envelope{
			ID:          "cg",
			Type:        protocol.MessageTypeRequest,
			Method:      http.MethodPost,
			Path:        "/cm/coding-agent",
			Target:      protocol.RouteTargetPi,
			CloudOrigin: true,
			Body:        json.RawMessage(`{"operation":"project.list"}`),
		})
		close(handlerDone)
	}()

	<-handlerStarted
	time.Sleep(50 * time.Millisecond)

	stopDone := make(chan *PiRuntime, 1)
	go func() {
		stopDone <- router.Stop()
	}()

	// Stop should be waiting for the handler to drain.
	select {
	case <-stopDone:
		t.Fatal("Stop returned before handler completed")
	case <-time.After(200 * time.Millisecond):
	}

	// After the handler finishes, Stop should complete and return the pi runtime.
	select {
	case <-handlerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("handler did not complete after drain wait")
	}
	select {
	case detached := <-stopDone:
		if detached == nil {
			t.Fatal("Stop should return the detached pi runtime")
		}
		detached.Stop()
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not complete after handler drained")
	}

	// Later requests must fail unavailable.
	resp, err := router.Handle(context.Background(), protocol.Envelope{
		ID:     "late",
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTargetAgent,
	})
	if err != nil {
		t.Fatalf("late: %v", err)
	}
	if resp.Status != http.StatusServiceUnavailable {
		t.Fatalf("after Stop, expected 503, got %d (%q)", resp.Status, resp.Error)
	}
}

func TestBackendRouterStopOverlapsOpenCodeHandler(t *testing.T) {
	// Stop must not race with an in-flight OpenCode handler either. The
	// OpenCode direct path returns quickly when no serve is running, but the
	// router must still serialize Stop behind the active call.
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		router.Handle(context.Background(), protocol.Envelope{
			ID:     "oc",
			Type:   protocol.MessageTypeRequest,
			Method: http.MethodGet,
			Path:   "/global/health",
			Target: protocol.RouteTargetOpencode,
		})
	}()

	detached := router.Stop()
	if detached != nil {
		detached.Stop()
	}
	wg.Wait()

	if router.PiRuntime() != nil {
		t.Fatal("router pi should be nil after Stop")
	}
	// Second Stop returns nil and must not panic.
	if again := router.Stop(); again != nil {
		t.Fatal("second Stop should return nil")
	}
}

func TestSingleModeTargetPathsReturnNativeBehavior(t *testing.T) {
	// Cloud must be able to target Pi/OpenCode directly for atomic
	// diagnostics; the router should route stamped targets to the native
	// backend rather than aggregating. Single-backend modes route empty-target
	// diagnostics to the available backend.
	piOnly := NewBackendRouter(Config{BackendKind: "pi", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	// Pi-only with empty target: diagnostics route to Pi (native behavior).
	pi, err := piOnly.Handle(context.Background(), protocol.Envelope{
		ID:     "1",
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
	})
	if err != nil {
		t.Fatalf("pi route: %v", err)
	}
	// Pi not ready (no sidecar) -> 503, which is the native Pi fail-closed.
	if pi.Status != http.StatusServiceUnavailable {
		t.Fatalf("pi-only empty-target health expected 503 (native), got %d (%q)", pi.Status, pi.Error)
	}

	// Pi-only with stamped Target=agent: aggregate only Pi (single backend).
	agent, err := piOnly.Handle(context.Background(), protocol.Envelope{
		ID:     "2",
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTargetAgent,
	})
	if err != nil {
		t.Fatalf("agent route: %v", err)
	}
	if !agent.OK {
		t.Fatalf("pi-only agent health should be OK: %q", agent.Error)
	}
	var piOnlyHealth hybridHealth
	if err := json.Unmarshal(agent.Body, &piOnlyHealth); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if piOnlyHealth.Pi == nil {
		t.Fatal("pi-only agent health should report pi")
	}
	if piOnlyHealth.Opencode != nil {
		t.Fatal("pi-only agent health should not report opencode")
	}
}

func TestStartPiParticipatesInLifecycle(t *testing.T) {
	// StartPi must active-count the StartAsync call so Stop waits for it to
	// return before detaching the runtime. Otherwise Stop could detach a
	// runtime that StartPi is concurrently starting.
	script := piFakeBridgeScript(t)
	fb := startFakeBridge(t, script, "PI_OFFLINE=1")
	defer fb.stop()
	readFirstFrame(t, fb)

	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: script, PiNodePath: "node"}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh, err := router.StartPi(ctx)
	if err != nil {
		t.Fatalf("StartPi: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("doneCh did not close within 5s")
	}

	// Start a second StartPi (no-op since already started) and Stop concurrently.
	startDone := make(chan struct{})
	go func() {
		router.StartPi(ctx)
		close(startDone)
	}()

	stopDone := make(chan *PiRuntime, 1)
	go func() {
		stopDone <- router.Stop()
	}()

	<-startDone
	select {
	case detached := <-stopDone:
		if detached == nil {
			t.Fatal("Stop should return the detached pi runtime")
		}
		detached.Stop()
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not complete after StartPi drained")
	}
}

func TestStartPiAfterStopIsNoOp(t *testing.T) {
	// After Stop, StartPi must be a no-op and not restart a detached runtime.
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	detached := router.Stop()
	if detached != nil {
		detached.Stop()
	}

	ch, err := router.StartPi(context.Background())
	if err != nil {
		t.Fatalf("StartPi after Stop: %v", err)
	}
	if ch != nil {
		t.Fatal("StartPi after Stop should return nil channel")
	}
}

func TestEventHandlerInvokeAfterStop(t *testing.T) {
	// A handler obtained before Stop but invoked after Stop must return nil
	// without touching the backend.
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)
	handler := router.EventHandler()
	if handler == nil {
		t.Fatal("expected event handler")
	}

	detached := router.Stop()
	if detached != nil {
		detached.Stop()
	}

	// Invoking the handler after Stop must be a no-op.
	emit := func(env protocol.Envelope) error { return nil }
	if err := handler(context.Background(), protocol.Envelope{}, emit); err != nil {
		t.Fatalf("handler after Stop should return nil, got %v", err)
	}
}

func TestEventHandlerWrapperDelegatesAndChecksStopped(t *testing.T) {
	// The EventHandler wrapper must (1) return nil without touching the backend
	// when the router is stopped, and (2) delegate to the real handler when not
	// stopped. We verify both paths using a mock server.
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flush", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher.Flush()
		<-r.Context().Done()
	}))
	defer opencode.Close()

	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	setServeInstanceForTest(t, manager, workspace, opencode.URL)
	proxy := &OpencodeProxy{Manager: manager}
	direct := NewDirectManager("dev_1", proxy)
	router := &BackendRouter{opencode: &opencodeBackend{manager: manager, proxy: proxy, direct: direct}}

	handler := router.EventHandler()
	if handler == nil {
		t.Fatal("expected event handler")
	}

	// Invoke the handler before Stop - it should delegate to the real handler
	// and return nil (the stream connects successfully).
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	emit := func(env protocol.Envelope) error { return nil }
	if err := handler(ctx, protocol.Envelope{SubscriptionID: "sub_test", Path: "/event", ProjectPath: workspace}, emit); err != nil {
		t.Fatalf("handler before Stop should succeed: %v", err)
	}

	// After Stop, the handler must return nil without touching the backend.
	detached := router.Stop()
	if detached != nil {
		detached.Stop()
	}
	if err := handler(ctx, protocol.Envelope{SubscriptionID: "sub_test", Path: "/event", ProjectPath: workspace}, emit); err != nil {
		t.Fatalf("handler after Stop should return nil: %v", err)
	}
}

func TestOnDisconnectAndStopConcurrent(t *testing.T) {
	// OnDisconnect must active-count CloseAll so it does not race with StopAll.
	// We verify that calling OnDisconnect concurrently with Stop is safe and
	// that both complete without panic.
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		router.OnDisconnect()
	}()
	go func() {
		defer wg.Done()
		detached := router.Stop()
		if detached != nil {
			detached.Stop()
		}
	}()
	wg.Wait()

	// After both complete, PiRuntime should be nil and second Stop returns nil.
	if router.PiRuntime() != nil {
		t.Fatal("router pi should be nil after Stop")
	}
	if again := router.Stop(); again != nil {
		t.Fatal("second Stop should return nil")
	}
}

func TestOnDisconnectAfterStopIsNoOp(t *testing.T) {
	// After Stop, OnDisconnect must be a no-op and not touch the backend.
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)
	detached := router.Stop()
	if detached != nil {
		detached.Stop()
	}
	// Must not panic or touch the stopped backend.
	router.OnDisconnect()
}

func TestPiStatusSnapshotSafeAfterStop(t *testing.T) {
	// PiStatus must return a safe snapshot even after Stop, without exposing
	// the runtime pointer.
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	detached := router.Stop()
	if detached != nil {
		detached.Stop()
	}

	status := router.PiStatus()
	if status.State != PiStateStopped {
		t.Fatalf("PiStatus after Stop should be stopped, got %q", status.State)
	}
}

// TestStopDoesNotDeadlockWhenHandlerInvokesStatusCallback verifies that an
// in-flight backend handler invoking the status callback does not deadlock
// BackendRouter.Stop. This recreates the production scenario where
// DesktopApp.restartLocked holds DesktopApp.mu while calling Stop, and an
// active handler synchronously triggers OnStatusChange. With the desktop
// installing a non-blocking callback (emitStatusAsync), the handler returns
// immediately and Stop completes. We simulate the non-blocking callback with
// one that signals without acquiring any lock held by Stop.
func TestStopDoesNotDeadlockWhenHandlerInvokesStatusCallback(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)

	// Install a callback that records invocation without blocking on any lock
	// that Stop might hold. This mirrors the desktop's emitStatusAsync which
	// schedules emission without acquiring DesktopApp.mu.
	callbackInvoked := make(chan struct{}, 1)
	if mgr := router.OpencodeManager(); mgr != nil {
		mgr.SetStatusChange(func() {
			select {
			case callbackInvoked <- struct{}{}:
			default:
			}
		})
	}

	// Start an in-flight handler that invokes the status callback, mirroring
	// how an active OpenCode handler can synchronously trigger OnStatusChange.
	handlerStarted := make(chan struct{})
	handlerReady := make(chan struct{})
	go func() {
		close(handlerStarted)
		// Enter the router's active-call lifecycle, then invoke the callback
		// synchronously as a backend handler would.
		router.mu.Lock()
		if router.stopped {
			router.mu.Unlock()
			return
		}
		router.active++
		router.mu.Unlock()
		defer router.decrementActive()
		close(handlerReady)
		if mgr := router.OpencodeManager(); mgr != nil {
			mgr.InvokeStatusChange()
		}
	}()
	<-handlerStarted
	<-handlerReady

	// Stop must wait for the active handler; the handler returns immediately
	// because the callback is non-blocking. With the fix, this completes
	// without deadlock.
	stopDone := make(chan struct{})
	go func() {
		detached := router.Stop()
		if detached != nil {
			detached.Stop()
		}
		close(stopDone)
	}()

	select {
	case <-stopDone:
		// Handler returned, Stop completed.
	case <-time.After(5 * time.Second):
		t.Fatal("Stop deadlocked waiting for handler that invokes status callback")
	}
}
