package cloud

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestAgentTunnelAuthenticatesAndHeartbeats(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + device.ID
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("dial tunnel: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	if err := wsjson.Write(ctx, conn, protocol.Envelope{ID: "hb_1", Type: protocol.MessageTypeHeartbeat}); err != nil {
		t.Fatalf("write heartbeat: %v", err)
	}

	var response protocol.Envelope
	if err := wsjson.Read(ctx, conn, &response); err != nil {
		t.Fatalf("read heartbeat ack: %v", err)
	}
	if response.Type != protocol.MessageTypeHeartbeatAck || response.ID != "hb_1" {
		t.Fatalf("unexpected response %#v", response)
	}
}
