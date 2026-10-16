package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"github.com/pion/webrtc/v4"
)

// TestBackendRouterDirectControlPathsAreDeviceScoped 校验直连控制路径在目标分发
// 之前被拦截，因此只有 Pi 的设备也能协商和续期直连租约（ADR-0094）。
func TestBackendRouterDirectControlPathsAreDeviceScoped(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "pi", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	if router.opencode != nil {
		t.Fatal("this test needs a pi-only router")
	}
	// An offer without the trusted Cloud origin is rejected by the direct
	// manager itself. A Pi-only device has no OpenCode runtime, so reaching the
	// direct manager at all proves the control path is device-scoped.
	for _, path := range []string{protocol.DirectOfferPath, protocol.DirectRenewPath, protocol.DirectClosePath} {
		response, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: path, Target: protocol.RouteTargetOpencode, Body: []byte("{}")})
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if response.Status != http.StatusForbidden {
			t.Fatalf("%s on a pi-only device = %d %q, want 403 from the direct manager", path, response.Status, response.Error)
		}
	}
	// A stamped target must not matter for control paths: Cloud stamps the
	// OpenCode target for wire compatibility with older agents.
	response, err := router.Handle(context.Background(), protocol.Envelope{ID: "2", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: protocol.DirectRenewPath, Target: protocol.RouteTargetPi, Body: []byte(`{"leaseId":"lease"}`)})
	if err != nil || response.Status != http.StatusForbidden {
		t.Fatalf("pi-targeted renew = %d %q, %v", response.Status, response.Error, err)
	}
}

// TestBackendRouterHandleDirectDispatchesByTarget 校验直连数据面请求按目标分发，
// 并且不会重新进入 direct manager（否则会递归）。
func TestBackendRouterHandleDirectDispatchesByTarget(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)

	// Pi is configured but no sidecar runs, so the dispatch proves the target
	// was routed to Pi rather than to OpenCode.
	response, err := router.HandleDirect(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Target: protocol.RouteTargetPi, Method: http.MethodPost, Path: protocol.PiCodingAgentPath, Body: []byte(`{"operation":"chat.history","sessionId":"pis_1"}`)})
	if err != nil {
		t.Fatalf("pi direct dispatch: %v", err)
	}
	if response.Status != http.StatusServiceUnavailable || response.OK {
		t.Fatalf("pi direct dispatch = %d %q, want 503", response.Status, response.Error)
	}

	// An OpenCode read reaches the proxy. No OpenCode serve is configured here,
	// so the backend fails, but the failure must not be an unsupported target.
	response, err = router.HandleDirect(context.Background(), protocol.Envelope{ID: "2", Type: protocol.MessageTypeRequest, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/global/health"})
	message := response.Error
	if err != nil {
		message = err.Error()
	}
	if message == "unsupported direct target" {
		t.Fatalf("opencode direct dispatch was rejected: %#v %v", response, err)
	}

	for _, target := range []protocol.RouteTarget{"", protocol.RouteTargetAgent, "unknown"} {
		response, err := router.HandleDirect(context.Background(), protocol.Envelope{ID: "3", Type: protocol.MessageTypeRequest, Target: target, Method: http.MethodGet, Path: "/global/health"})
		if err != nil {
			t.Fatalf("target %q: %v", target, err)
		}
		if response.Status != http.StatusBadRequest {
			t.Fatalf("target %q = %d %q, want 400", target, response.Status, response.Error)
		}
	}
}

// TestBackendRouterSubscribeDirectEventsDispatchesByTarget 校验直连事件订阅跟随
// 订阅目标，并且不支持的订阅目标失败关闭。
func TestBackendRouterSubscribeDirectEventsDispatchesByTarget(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "hybrid", DeviceID: "dev_1", PiBridgePath: "/opt/cm/pi-bridge/dist/main.js"}, nil)
	subscription := func(target protocol.RouteTarget) protocol.Envelope {
		return protocol.Envelope{ID: "sub", Type: protocol.MessageTypeRequest, Target: target, Method: http.MethodGet, Path: "/event", SubscriptionID: "direct:lease"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	emit := func(protocol.Envelope) error { return nil }

	if err := router.SubscribeDirectEvents(ctx, subscription(protocol.RouteTargetAgent), emit); err == nil {
		t.Fatal("the aggregate target must not open a direct event subscription")
	}
	if err := router.SubscribeDirectEvents(ctx, subscription(""), emit); err == nil {
		t.Fatal("an empty target must not open a direct event subscription")
	}
	// Pi is configured but unready, so a Pi subscription fails closed on the
	// runtime rather than being served by OpenCode.
	if err := router.SubscribeDirectEvents(ctx, subscription(protocol.RouteTargetPi), emit); err == nil {
		t.Fatal("an unready pi runtime must not open a direct event subscription")
	}
}

// TestBackendRouterDirectRenewsPeerDeadline 校验 Cloud 的续期请求能从隧道进入
// direct manager 并把 peer 截止时间往后推。
func TestBackendRouterDirectRenewsPeerDeadline(t *testing.T) {
	router := NewBackendRouter(Config{BackendKind: "opencode", DeviceID: "dev_1"}, nil)
	if router.direct == nil {
		t.Fatal("expected a device-scoped direct manager")
	}
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	peer := &directPeer{manager: router.direct, leaseID: "lease_renew", expires: time.Now().Add(time.Minute), pc: pc, ctx: ctx, cancel: cancel, requests: make(map[uint64]context.CancelFunc), subscribers: make(map[string]protocol.RouteTarget), eventCancels: make(map[protocol.RouteTarget]context.CancelFunc), eventQueue: make(chan queuedDirectEvent, directEventQueue)}
	router.direct.peers[peer.leaseID] = peer
	defer peer.close()

	deadline := time.Now().Add(30 * time.Minute)
	body, _ := json.Marshal(protocol.DirectRenewRequest{LeaseID: peer.leaseID, ExpiresAt: deadline})
	response, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: protocol.DirectRenewPath, Target: protocol.RouteTargetOpencode, Body: body, CloudOrigin: true})
	if err != nil || response.Status != http.StatusOK {
		t.Fatalf("renew = %d %q, %v", response.Status, response.Error, err)
	}
	var answer protocol.DirectRenewResponse
	if err := json.Unmarshal(response.Body, &answer); err != nil || answer.LeaseID != peer.leaseID || !answer.ExpiresAt.Equal(deadline) {
		t.Fatalf("renew answer = %#v, %v", answer, err)
	}
	peer.mu.Lock()
	expires := peer.expires
	peer.mu.Unlock()
	if !expires.Equal(deadline) {
		t.Fatalf("peer deadline = %v, want %v", expires, deadline)
	}

	// A repeated renewal keeps the deadline instead of shortening it.
	earlier, _ := json.Marshal(protocol.DirectRenewRequest{LeaseID: peer.leaseID, ExpiresAt: time.Now().Add(time.Minute)})
	response, err = router.Handle(context.Background(), protocol.Envelope{ID: "2", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: protocol.DirectRenewPath, Body: earlier, CloudOrigin: true})
	if err != nil || response.Status != http.StatusOK {
		t.Fatalf("second renew = %d %q, %v", response.Status, response.Error, err)
	}
	if err := json.Unmarshal(response.Body, &answer); err != nil || !answer.ExpiresAt.Equal(deadline) {
		t.Fatalf("second renew answer = %#v, %v", answer, err)
	}
}

// TestBackendRouterOpencodeRelayErrorStaysAnEnvelope 校验中继路径上的后端 Go
// 错误仍然是错误信封，而不是隧道级错误。
func TestBackendRouterOpencodeRelayErrorStaysAnEnvelope(t *testing.T) {
	// A configured workspace root without a running serve makes the proxy return
	// a Go error rather than an upstream envelope.
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{t.TempDir()}})
	proxy := &OpencodeProxy{Manager: manager}
	router := &BackendRouter{config: Config{DeviceID: "dev_1"}, opencode: &opencodeBackend{manager: manager, proxy: proxy}}

	response, err := router.Handle(context.Background(), protocol.Envelope{ID: "1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Target: protocol.RouteTargetOpencode})
	if err != nil {
		t.Fatalf("relay opencode error became a transport error: %v", err)
	}
	if response.OK || response.Status != http.StatusInternalServerError || response.Error != "opencode request failed" {
		t.Fatalf("relay error envelope = %#v", response)
	}
	if response.Headers[protocol.DirectFallbackHeader] != "" {
		t.Fatalf("relay error envelope must not carry the direct fallback header: %#v", response.Headers)
	}

	// An upstream error envelope is passed through unchanged.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "upstream failure", http.StatusBadGateway)
	}))
	defer upstream.Close()
	setServeInstanceForTest(t, manager, manager.config.WorkspaceRoots[0], upstream.URL)
	response, err = router.Handle(context.Background(), protocol.Envelope{ID: "2", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Target: protocol.RouteTargetOpencode})
	if err != nil {
		t.Fatalf("upstream error became a transport error: %v", err)
	}
	if response.OK || response.Status != http.StatusBadGateway {
		t.Fatalf("upstream error envelope = %#v", response)
	}
	if response.Headers[protocol.DirectFallbackHeader] != "" {
		t.Fatalf("upstream error envelope was marked for direct fallback: %#v", response.Headers)
	}
}
