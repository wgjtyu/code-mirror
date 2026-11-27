package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestDeviceRPC(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go runTestAgent(t, ctx, testServer.URL, device.ID, token)
	waitForTunnel(t, server, device.ID)

	cookie := login(t, server)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/rpc", bytes.NewBufferString(`{"id":"caller_123","method":"GET","path":"/global/health"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected rpc status %d, got %d", http.StatusOK, recorder.Code)
	}

	var response protocol.Envelope
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode rpc response: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected rpc response %#v", response)
	}
	if response.ID != "caller_123" {
		t.Fatalf("response ID = %q, want caller_123", response.ID)
	}
}

func TestClosePendingReturnsPromptly(t *testing.T) {
	tunnel := newAgentTunnel(nil)
	ch := make(chan tunnelResult, 1)
	tunnel.pending["pending"] = ch
	done := make(chan struct{})
	go func() { tunnel.closePending(ErrTunnelClosed); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("closePending blocked")
	}
	if result := <-ch; result.err != ErrTunnelClosed {
		t.Fatalf("closePending error = %v", result.err)
	}
}

func TestPendingRequestCap(t *testing.T) {
	tunnel := newAgentTunnel(nil)
	tunnel.mu.Lock()
	for i := 0; i < 32; i++ {
		tunnel.pending[string(rune(i))] = make(chan tunnelResult, 1)
	}
	tunnel.mu.Unlock()
	// Provide a valid Target so the request passes the route-target check
	// and reaches the pending-cap check.
	if _, err := tunnel.request(context.Background(), protocol.Envelope{Target: protocol.RouteTargetAgent}); err != ErrTunnelSaturated {
		t.Fatalf("request error = %v, want %v", err, ErrTunnelSaturated)
	}
}

func runTestAgent(t *testing.T, ctx context.Context, serverURL string, deviceID string, token string) {
	t.Helper()

	url := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + deviceID
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	for {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		if request.CloudOrigin {
			t.Errorf("client RPC envelope retained forged CloudOrigin")
		}
		if request.Target != protocol.RouteTargetAgent {
			t.Errorf("diagnostics target = %q, want %q", request.Target, protocol.RouteTargetAgent)
		}
		response := protocol.Envelope{
			ID:     request.ID,
			Type:   protocol.MessageTypeResponse,
			OK:     true,
			Status: http.StatusOK,
			Body:   json.RawMessage(`{"healthy":true}`),
		}
		if err := wsjson.Write(ctx, conn, response); err != nil {
			return
		}
	}
}

func TestRPCRouteRejectsForgedCloudOrigin(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	// A caller claiming cloudOrigin:true must be rejected by the route before
	// the value is cleared; otherwise a client could forge cloud-originated
	// diagnostics requests.
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/rpc", strings.NewReader(`{"id":"rpc-1","method":"GET","path":"/global/health","cloudOrigin":true}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestRPCRouteRejectsDuplicateKeys(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	cases := []string{
		`{"id":"rpc-1","method":"GET","method":"GET","path":"/global/health"}`,
		`{"id":"rpc-1","method":"GET","path":"/global/health","path":"/cm/backend-capabilities"}`,
	}
	for _, body := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/rpc", strings.NewReader(body))
		req.AddCookie(cookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("duplicate keys %q: status = %d, want 400 (body: %s)", body, rec.Code, rec.Body.String())
		}
	}
}

func TestRPCRouteRejectsCaseAliasedKeys(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	cases := []string{
		`{"Id":"rpc-1","method":"GET","path":"/global/health"}`,
		`{"id":"rpc-1","Method":"GET","path":"/global/health"}`,
		`{"id":"rpc-1","method":"GET","Path":"/global/health"}`,
		`{"id":"rpc-1","method":"GET","path":"/global/health","CloudOrigin":true}`,
		`{"id":"rpc-1","method":"GET","path":"/global/health","ProjectId":"p1"}`,
	}
	for _, body := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/rpc", strings.NewReader(body))
		req.AddCookie(cookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("case alias %q: status = %d, want 400 (body: %s)", body, rec.Code, rec.Body.String())
		}
	}
}

func TestRPCRouteRejectsTrailingData(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	cases := []string{
		`{"id":"rpc-1","method":"GET","path":"/global/health"}{}`,
		`{"id":"rpc-1","method":"GET","path":"/global/health"}garbage`,
		`{"id":"rpc-1","method":"GET","path":"/global/health"} {"extra":true}`,
	}
	for _, body := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/rpc", strings.NewReader(body))
		req.AddCookie(cookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("trailing data %q: status = %d, want 400 (body: %s)", body, rec.Code, rec.Body.String())
		}
	}
}

func waitForTunnel(t *testing.T, server *Server, deviceID string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if server.tunnels.get(deviceID) != nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("agent tunnel did not connect")
}
