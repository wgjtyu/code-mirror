package cloud

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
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

	waitForSSE(t, reader, `"event":"agent_offline"`)
}

func TestOpencodeEventWrappersIncludeOnlyStrictAgentCursor(t *testing.T) {
	cursor := opencodeEventCursor(protocol.Envelope{Headers: map[string]string{"x-code-mirror-event-sequence": "42", "x-code-mirror-event-epoch": "abcdefghijklmnop"}})
	if cursor == nil || cursor.Sequence != 42 || cursor.Epoch != "abcdefghijklmnop" {
		t.Fatalf("cursor = %#v", cursor)
	}
	for _, value := range []string{"", "0", " 42", "+42", "42x"} {
		if got := opencodeEventCursor(protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventSequenceHeader: value, protocol.OpencodeEventEpochHeader: "abcdefghijklmnop"}}); got != nil {
			t.Fatalf("invalid sequence %q = %#v", value, got)
		}
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(mustJSON(opencodeEventPayload("message", "", "", map[string]string{}, cursor))), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["sequence"] != float64(42) {
		t.Fatalf("payload = %#v", payload)
	}
	if payload["epoch"] != "abcdefghijklmnop" {
		t.Fatalf("payload = %#v", payload)
	}
	if _, ok := opencodeEventPayload("resource_grants_changed", "", "", map[string]string{})["sequence"]; ok {
		t.Fatal("control payload unexpectedly has a sequence")
	}
}

func TestEventHubClosesOverflowedSubscriber(t *testing.T) {
	hub := newEventHub()
	ch := hub.subscribe("slow")
	for i := 0; i < 200; i++ {
		hub.send(protocol.Envelope{SubscriptionID: "slow", Event: "message"})
	}
	closed := make(chan struct{})
	go func() {
		for range ch {
		}
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("overflowed event subscriber remained open")
	}
}

func TestProjectShareCanOpenOpencodeEventsWhenAgentOffline(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: t.TempDir() + "/code-mirror.db"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	projectID := projectMetadataIDWithSecret(device.ID, projectDir, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleViewer)

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	response, reader := openEventStream(t, testServer.URL, device.ID, memberCookie, "")
	defer response.Body.Close()

	waitForSSE(t, reader, `"event":"agent_offline"`)
}

func TestOpencodeEventScopeFiltersProjectShare(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: t.TempDir() + "/code-mirror.db"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	otherDir := "/workspace/other"
	projectID := projectMetadataIDWithSecret(device.ID, projectDir, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_app","worktree":"/workspace/app","vcs":"git"},{"id":"proj_other","worktree":"/workspace/other","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_app","title":"App","directory":"/workspace/app"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: otherDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_other","title":"Other","directory":"/workspace/other"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice {
		t.Fatalf("expected scoped project access, got %#v", scope)
	}
	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"session.status","sessionID":"ses_app"}`)}) {
		t.Fatal("expected project share to receive project session event")
	}
	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "proj_app", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("expected project share to receive opencode project id event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "proj_other", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("expected project share to reject other opencode project id event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: otherDir, Body: []byte(`{"type":"session.status","sessionID":"ses_other"}`)}) {
		t.Fatal("expected project share to reject other project session event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{Body: []byte(`{"type":"global"}`)}) {
		t.Fatal("expected project share to reject global event without resource reference")
	}
}

func TestOpencodeEventScopeFiltersSessionShare(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: t.TempDir() + "/code-mirror.db"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_app","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared","title":"Shared","directory":"/workspace/app"},{"id":"ses_private","title":"Private","directory":"/workspace/app"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, "ses_shared", member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice || len(scope.ProjectIDs) != 0 || len(scope.ProjectPaths) != 0 {
		t.Fatalf("expected session-only access, got %#v", scope)
	}
	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"session.status","sessionID":"ses_shared"}`)}) {
		t.Fatal("expected session share to receive shared session event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"session.status","sessionID":"ses_private"}`)}) {
		t.Fatal("expected session share to reject other session in same project")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("expected session share to reject project-level event")
	}
}

func TestGrantEventHubPublishesOnlyToTargetUser(t *testing.T) {
	hub := newGrantEventHub()
	targetCh, releaseTarget := hub.subscribe("usr_target")
	defer releaseTarget()
	otherCh, releaseOther := hub.subscribe("usr_other")
	defer releaseOther()

	hub.send(grantEvent{TargetUserID: "usr_target", ResourceType: resourceTypeSession, ResourceID: "ses_1", Role: resourceRoleOperator, Action: "upsert"})

	select {
	case event := <-targetCh:
		if event.ResourceID != "ses_1" || event.Role != resourceRoleOperator {
			t.Fatalf("unexpected grant event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("expected target user to receive grant event")
	}
	select {
	case event := <-otherCh:
		t.Fatalf("expected other user not to receive grant event, got %#v", event)
	case <-time.After(20 * time.Millisecond):
	}
}

func TestSessionPreferenceEventHubPublishesOnlyMinimalPayloadToTargetUser(t *testing.T) {
	hub := newSessionPreferenceEventHub()
	targetCh, releaseTarget := hub.subscribe("usr_target")
	defer releaseTarget()
	otherCh, releaseOther := hub.subscribe("usr_other")
	defer releaseOther()

	hub.send(sessionPreferenceEvent{TargetUserID: "usr_target", DeviceID: "dev_1", ProjectID: "proj_1", Revision: 3})

	select {
	case event := <-targetCh:
		if event.DeviceID != "dev_1" || event.ProjectID != "proj_1" || event.Revision != 3 {
			t.Fatalf("unexpected preference event: %#v", event)
		}
		body, err := json.Marshal(event)
		if err != nil {
			t.Fatalf("marshal preference event: %v", err)
		}
		if string(body) != `{"deviceId":"dev_1","projectId":"proj_1","revision":3}` {
			t.Fatalf("unexpected preference event payload: %s", body)
		}
	case <-time.After(time.Second):
		t.Fatal("expected target user to receive preference event")
	}
	select {
	case event := <-otherCh:
		t.Fatalf("expected other user not to receive preference event, got %#v", event)
	case <-time.After(20 * time.Millisecond):
	}
}

func TestDeviceControlEventsWSForwardsOnlyDeviceControlEvents(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: t.TempDir() + "/cloud.db", DirectSTUNURLs: []string{"stun:stun.example.com:3478"}})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var agentEventSubscriptions int32
	go runEventAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, &agentEventSubscriptions, make(chan struct{}))
	waitForTunnel(t, server, device.Device.ID)

	conn := openControlEventsWS(t, testServer.URL, device.Device.ID, cookie)
	defer conn.Close(websocket.StatusNormalClosure, "")
	if event := readControlEvent(t, ctx, conn); event.Event != "connected" {
		t.Fatalf("first event = %#v", event)
	}
	if got := atomic.LoadInt32(&agentEventSubscriptions); got != 0 {
		t.Fatalf("control stream created %d Agent event subscriptions", got)
	}
	server.eventBridges.mu.Lock()
	bridgeCount := len(server.eventBridges.bridges)
	server.eventBridges.mu.Unlock()
	if bridgeCount != 0 {
		t.Fatalf("control stream created %d Agent event bridges", bridgeCount)
	}
	user := currentUser(t, server, cookie)
	server.grantEvents.send(grantEvent{TargetUserID: user.ID, DeviceID: device.Device.ID, ResourceType: resourceTypeDevice, ResourceID: device.Device.ID, Action: "upsert"})
	if event := readControlEvent(t, ctx, conn); event.Event != "resource_grants_changed" || event.Body.(map[string]any)["deviceId"] != device.Device.ID {
		t.Fatalf("grant event = %#v", event)
	}
	server.preferenceEvents.send(sessionPreferenceEvent{TargetUserID: user.ID, DeviceID: "other-device", ProjectID: "other", Revision: 1})
	server.preferenceEvents.send(sessionPreferenceEvent{TargetUserID: user.ID, DeviceID: device.Device.ID, ProjectID: "project", Revision: 2})
	if event := readControlEvent(t, ctx, conn); event.Event != "session_preferences_changed" || event.ProjectID != "project" {
		t.Fatalf("preference event = %#v", event)
	}
	if got := atomic.LoadInt32(&agentEventSubscriptions); got != 0 {
		t.Fatalf("control stream created %d Agent event subscriptions", got)
	}
}

type controlEvent struct {
	Event     string `json:"event"`
	ProjectID string `json:"projectId"`
	Body      any    `json:"body"`
}

func openControlEventsWS(t *testing.T, serverURL string, deviceID string, cookie *http.Cookie) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(serverURL, "http") + "/api/devices/" + deviceID + "/control/events/ws"
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": []string{cookie.String()}}})
	if err != nil {
		t.Fatalf("open control events websocket: %v", err)
	}
	return conn
}

func readControlEvent(t *testing.T, ctx context.Context, conn *websocket.Conn) controlEvent {
	t.Helper()
	readCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, body, err := conn.Read(readCtx)
	if err != nil {
		t.Fatalf("read control event: %v", err)
	}
	reader, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("open control event gzip: %v", err)
	}
	defer reader.Close()
	var event controlEvent
	if err := json.NewDecoder(reader).Decode(&event); err != nil {
		t.Fatalf("decode control event: %v", err)
	}
	return event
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
	waitForSSE(t, reader, `"event":"agent_offline"`)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var eventRequests int32
	sendEvent := make(chan struct{})
	go runEventAgent(t, ctx, testServer.URL, device.ID, token, &eventRequests, sendEvent)
	waitForTunnel(t, server, device.ID)
	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })
	waitForSSE(t, reader, `"event":"connected"`)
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
	secondResponse, secondReader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer secondResponse.Body.Close()
	waitForSSE(t, firstReader, `"event":"connected"`)
	waitForSSE(t, secondReader, `"event":"connected"`)

	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })
	close(sendEvent)
	waitForSSE(t, firstReader, "event: opencode")
	waitForSSE(t, secondReader, "event: opencode")
	if got := atomic.LoadInt32(&eventRequests); got != 1 {
		t.Fatalf("expected one Agent /event subscription, got %d", got)
	}
}

func TestDeviceOpencodeEventsResubscribesAfterTunnelReplacement(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	firstCtx, firstCancel := context.WithCancel(context.Background())
	defer firstCancel()
	var eventRequests int32
	firstEvent := make(chan struct{})
	go runEventAgent(t, firstCtx, testServer.URL, device.ID, token, &eventRequests, firstEvent)
	waitForTunnel(t, server, device.ID)

	cookie := login(t, server)
	response, reader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer response.Body.Close()
	waitForSSE(t, reader, `"event":"connected"`)
	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })

	secondCtx, secondCancel := context.WithCancel(context.Background())
	defer secondCancel()
	secondEvent := make(chan struct{})
	go runEventAgent(t, secondCtx, testServer.URL, device.ID, token, &eventRequests, secondEvent)
	waitForTunnel(t, server, device.ID)
	firstCancel()
	waitForSSE(t, reader, `"event":"event_subscribe_failed"`)
	secondResponse, secondReader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer secondResponse.Body.Close()
	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 2 })
	waitForSSE(t, secondReader, `"event":"connected"`)
	close(secondEvent)
	waitForSSE(t, secondReader, "event: opencode")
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
