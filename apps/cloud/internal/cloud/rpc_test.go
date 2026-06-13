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
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/rpc", bytes.NewBufferString(`{"method":"GET","path":"/global/health"}`))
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
