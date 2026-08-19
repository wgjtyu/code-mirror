package cloud

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestDevicePiEventsRequiresAuthAndCanonicalSession(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi-device", string(protocol.BackendKindPi)).Device

	for _, test := range []struct {
		name   string
		query  string
		cookie *http.Cookie
		want   int
	}{
		{name: "authentication", query: "?sessionId=pis_missing", want: http.StatusUnauthorized},
		{name: "missing canonical session", query: "?sessionId=pis_missing", cookie: adminCookie, want: http.StatusNotFound},
		{name: "native session id", query: "?sessionId=native_1", cookie: adminCookie, want: http.StatusNotFound},
		{name: "duplicate session id", query: "?sessionId=pis_a&sessionId=pis_b", cookie: adminCookie, want: http.StatusNotFound},
	} {
		t.Run(test.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodGet, "/api/devices/"+device.ID+"/coding-agent/events"+test.query, nil)
			if test.cookie != nil {
				request.AddCookie(test.cookie)
			}
			server.Handler().ServeHTTP(recorder, request)
			if recorder.Code != test.want {
				t.Fatalf("status = %d, want %d: %s", recorder.Code, test.want, recorder.Body.String())
			}
		})
	}
}

func TestDevicePiEventsAuthorizesViewerCanonicalizesAndTearsDown(t *testing.T) {
	core, logs := observer.New(zap.DebugLevel)
	previousLogger := zap.L()
	zap.ReplaceGlobals(zap.New(core))
	defer zap.ReplaceGlobals(previousLogger)

	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	viewer := createUser(t, server, adminCookie, `{"username":"viewer","password":"password123","role":"member"}`)
	viewerCookie := loginWithCredentials(t, server, "viewer", "password123", http.StatusOK)
	created := createDeviceForTestBackend(t, server, adminCookie, "pi-device", string(protocol.BackendKindPi))
	meta := insertPiEventSession(t, server, created.Device, admin.ID, "/workspace/pi", "native_session")

	denied := httptest.NewRecorder()
	deniedRequest := httptest.NewRequest(http.MethodGet, "/api/devices/"+created.Device.ID+"/coding-agent/events?sessionId="+url.QueryEscape(meta.ID), nil)
	deniedRequest.AddCookie(viewerCookie)
	server.Handler().ServeHTTP(denied, deniedRequest)
	if denied.Code != http.StatusNotFound {
		t.Fatalf("unshared viewer status = %d, want 404", denied.Code)
	}
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, meta.ID, viewer.ID, resourceRoleViewer)

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	agentCtx, cancelAgent := context.WithCancel(context.Background())
	defer cancelAgent()
	requests := make(chan protocol.Envelope, 8)
	upstreamEvents := make(chan protocol.PiChatEvent, 4)
	go runPiEventAgent(agentCtx, testServer.URL, created.Device.ID, created.Token, requests, upstreamEvents)
	waitForTunnel(t, server, created.Device.ID)

	request, err := http.NewRequest(http.MethodGet, testServer.URL+"/api/devices/"+created.Device.ID+"/coding-agent/events?sessionId="+url.QueryEscape(meta.ID), nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(viewerCookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("open Pi event stream: %v", err)
	}
	reader := bufio.NewReader(response.Body)
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		t.Fatalf("Pi event stream status = %d", response.StatusCode)
	}
	waitForSSE(t, reader, "event: connected")

	subscribe := receivePiEventRequest(t, requests, http.MethodGet)
	if subscribe.Path != "/event" || subscribe.Target != protocol.RouteTargetPi || subscribe.SubscriptionID == "" {
		t.Fatalf("unexpected Pi subscribe envelope: %#v", subscribe)
	}
	server.piEventBridges.mu.Lock()
	bridge := server.piEventBridges.bridges[created.Device.ID]
	queueCapacity := 0
	if bridge != nil {
		for _, subscriber := range bridge.subscribers {
			queueCapacity = cap(subscriber.ch)
		}
	}
	server.piEventBridges.mu.Unlock()
	if queueCapacity != 64 {
		t.Fatalf("subscriber queue capacity = %d, want 64", queueCapacity)
	}
	server.eventBridges.mu.Lock()
	opencodeBridge := server.eventBridges.bridges[created.Device.ID]
	server.eventBridges.mu.Unlock()
	if opencodeBridge != nil {
		t.Fatal("Pi stream reused the OpenCode event bridge")
	}

	upstreamEvents <- piReplacementEvent("other_native", "do-not-forward")
	upstreamEvents <- piReplacementEvent(meta.NativeID, "ephemeral-secret-transcript")
	data := readNamedSSEData(t, reader, "pi")
	var payload struct {
		Body protocol.PiChatEvent `json:"body"`
	}
	if err := json.Unmarshal([]byte(data), &payload); err != nil {
		t.Fatalf("decode Pi SSE: %v: %s", err, data)
	}
	if payload.Body.SessionID != meta.ID || len(payload.Body.Messages) != 1 || payload.Body.Messages[0].Text != "ephemeral-secret-transcript" {
		t.Fatalf("unexpected canonical Pi event: %#v", payload.Body)
	}
	var messageCount int
	if err := server.resources.db.QueryRow("SELECT message_count FROM pi_sessions WHERE id = ?", meta.ID).Scan(&messageCount); err != nil {
		t.Fatalf("read Pi session after event: %v", err)
	}
	if messageCount != 0 {
		t.Fatalf("event transcript was persisted: message_count = %d", messageCount)
	}
	for _, entry := range logs.All() {
		encodedContext, _ := json.Marshal(entry.ContextMap())
		if strings.Contains(entry.Message, "ephemeral-secret-transcript") || strings.Contains(string(encodedContext), "ephemeral-secret-transcript") {
			t.Fatal("event transcript was logged")
		}
	}

	response.Body.Close()
	unsubscribe := receivePiEventRequest(t, requests, http.MethodDelete)
	if unsubscribe.Target != protocol.RouteTargetPi || unsubscribe.SubscriptionID != subscribe.SubscriptionID {
		t.Fatalf("unexpected Pi unsubscribe envelope: %#v", unsubscribe)
	}
	waitForCondition(t, func() bool {
		server.piEventBridges.mu.Lock()
		defer server.piEventBridges.mu.Unlock()
		return server.piEventBridges.bridges[created.Device.ID] == nil
	})
}

func insertPiEventSession(t *testing.T, server *Server, device Device, ownerUserID, cwd, nativeID string) *piSessionRow {
	t.Helper()
	projectID := server.resources.projectMetadataID(device.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), cwd)
	now := time.Now().UTC()
	if _, err := server.resources.db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, string(protocol.BackendKindPi), ownerUserID, cwd, now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("insert Pi project: %v", err)
	}
	meta := &piSessionRow{
		ID: PiSessionID(device.ID, cwd, nativeID, server.resources.hmacSecret), DeviceID: device.ID, ProjectID: projectID,
		OwnerUserID: ownerUserID, NativeID: nativeID, Cwd: cwd, Title: "Pi session", CreatedAt: now, ModifiedAt: now, SeenAt: now, Active: true,
	}
	if err := server.upsertPiSession(meta); err != nil {
		t.Fatalf("insert Pi session: %v", err)
	}
	return meta
}

func piReplacementEvent(nativeID, text string) protocol.PiChatEvent {
	return protocol.PiChatEvent{
		Type: "chat.replaced", SessionID: nativeID, Epoch: "abcdefghijklmnop", Sequence: 1,
		Status:   "idle",
		Messages: []protocol.PiChatMessage{{ID: "pim_1", Role: "assistant", Text: text, CreatedAt: "2026-01-01T00:00:00Z"}},
	}
}

func runPiEventAgent(ctx context.Context, serverURL, deviceID, token string, requests chan<- protocol.Envelope, events <-chan protocol.PiChatEvent) {
	connectURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(deviceID) + "&backendKind=pi"
	conn, _, err := websocket.Dial(ctx, connectURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	var writeMu sync.Mutex
	var subscriptionID string
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case event := <-events:
				body, _ := json.Marshal(event)
				writeMu.Lock()
				_ = wsjson.Write(ctx, conn, protocol.Envelope{Type: protocol.MessageTypeEvent, SubscriptionID: subscriptionID, Event: "pi", Body: body})
				writeMu.Unlock()
			}
		}
	}()
	for {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		writeMu.Lock()
		if request.Method == http.MethodGet {
			subscriptionID = request.SubscriptionID
		}
		requests <- request
		err := wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK})
		writeMu.Unlock()
		if err != nil {
			return
		}
	}
}

func receivePiEventRequest(t *testing.T, requests <-chan protocol.Envelope, method string) protocol.Envelope {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case request := <-requests:
			if request.Method == method {
				return request
			}
		case <-deadline:
			t.Fatalf("did not receive Pi %s event request", method)
		}
	}
}

func readNamedSSEData(t *testing.T, reader *bufio.Reader, name string) string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	eventName := ""
	data := ""
	for time.Now().Before(deadline) {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read Pi SSE: %v", err)
		}
		line = strings.TrimSuffix(line, "\n")
		switch {
		case strings.HasPrefix(line, "event: "):
			eventName = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			data = strings.TrimPrefix(line, "data: ")
		case line == "" && eventName == name:
			return data
		case line == "":
			eventName, data = "", ""
		}
	}
	t.Fatalf("Pi SSE did not contain event %q", name)
	return ""
}
