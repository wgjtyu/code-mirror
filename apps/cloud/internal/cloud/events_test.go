package cloud

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestDeviceOpencodeEventsWaitsForAgentWhenOffline(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, _, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	cookie := login(t, server)

	response, reader := openEventStream(t, testServer.URL, device.ID, cookie, "?projectPath=/tmp/project")
	defer response.Body.Close()

	waitForSSE(t, reader, "event: connected")
	waitForSSE(t, reader, `"event":"agent_offline"`)
}

func TestDeviceOpencodeEventsSubscribesAfterOfflineAgentReconnects(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	cookie := login(t, server)

	response, reader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer response.Body.Close()
	waitForSSE(t, reader, "event: connected")
	waitForSSE(t, reader, `"event":"agent_offline"`)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var eventRequests int32
	sendEvent := make(chan struct{})
	go runEventAgent(t, ctx, testServer.URL, device.ID, token, &eventRequests, sendEvent)
	waitForTunnel(t, server, device.ID)
	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })
	close(sendEvent)
	waitForSSE(t, reader, "event: opencode")
}

func TestDeviceOpencodeEventsSharesAgentSubscriptionPerDevice(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var eventRequests int32
	sendEvent := make(chan struct{})
	go runEventAgent(t, ctx, testServer.URL, device.ID, token, &eventRequests, sendEvent)
	waitForTunnel(t, server, device.ID)

	cookie := login(t, server)
	firstResponse, firstReader := openEventStream(t, testServer.URL, device.ID, cookie, "?projectPath=/workspace/other")
	defer firstResponse.Body.Close()
	waitForSSE(t, firstReader, "event: connected")
	secondResponse, secondReader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer secondResponse.Body.Close()
	waitForSSE(t, secondReader, "event: connected")

	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })
	close(sendEvent)
	waitForSSE(t, firstReader, "event: opencode")
	waitForSSE(t, secondReader, "event: opencode")
	if got := atomic.LoadInt32(&eventRequests); got != 1 {
		t.Fatalf("expected one Agent /event subscription, got %d", got)
	}
}

func runEventAgent(t *testing.T, ctx context.Context, serverURL string, deviceID string, token string, eventRequests *int32, sendEvent <-chan struct{}) {
	t.Helper()
	url := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + deviceID
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	var writeMu sync.Mutex
	for {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		response := protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
		if request.Path == "/event" && request.Method == http.MethodGet {
			atomic.AddInt32(eventRequests, 1)
			subscriptionID := request.SubscriptionID
			go func() {
				select {
				case <-ctx.Done():
					return
				case <-sendEvent:
				}
				writeMu.Lock()
				_ = wsjson.Write(ctx, conn, protocol.Envelope{Type: protocol.MessageTypeEvent, SubscriptionID: subscriptionID, Event: "opencode", ProjectPath: "/workspace/project", Body: []byte(`{"type":"session.status","sessionID":"ses_123","status":"idle"}`)})
				writeMu.Unlock()
			}()
		}
		writeMu.Lock()
		err := wsjson.Write(ctx, conn, response)
		writeMu.Unlock()
		if err != nil {
			return
		}
	}
}

func openEventStream(t *testing.T, serverURL string, deviceID string, cookie *http.Cookie, query string) (*http.Response, *bufio.Reader) {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, serverURL+"/api/devices/"+deviceID+"/opencode/events"+query, nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("open event stream: %v", err)
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		t.Fatalf("expected event stream status %d, got %d", http.StatusOK, response.StatusCode)
	}
	return response, bufio.NewReader(response.Body)
}

func waitForSSE(t *testing.T, reader *bufio.Reader, text string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read event stream: %v", err)
		}
		if strings.Contains(line, text) {
			return
		}
	}
	t.Fatalf("event stream did not contain %q before timeout", text)
}

func waitForCondition(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}
