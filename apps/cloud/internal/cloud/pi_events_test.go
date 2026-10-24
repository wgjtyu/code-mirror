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
	device := createDeviceForTestBackend(t, server, adminCookie, "pi-device", "").Device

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

func TestCanonicalPiEventAcceptsCompactionSummary(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi-device", "").Device
	meta := insertPiEventSession(t, server, device, admin.ID, "/workspace/pi", "native_session")

	tokensBefore := int64(12_000)
	event := piReplacementEvent(meta.NativeID, "ignored")
	event.Messages = []protocol.PiChatMessage{{
		ID: "pim_compact", Role: "compaction", Text: "Earlier work", TokensBefore: &tokensBefore,
		CreatedAt: "2026-01-01T00:00:00Z",
	}}
	canonical, ok, _ := server.canonicalPiEvent(meta, piEventEnvelope("pi", event))
	if !ok || len(canonical.Messages) != 1 || canonical.Messages[0].Role != "compaction" || canonical.Messages[0].TokensBefore == nil || *canonical.Messages[0].TokensBefore != tokensBefore {
		t.Fatalf("canonical compaction event = %#v, ok=%t", canonical, ok)
	}
}

func TestCanonicalPiApprovalEventIsStrictAndSessionScoped(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi-device", "").Device
	meta := insertPiEventSession(t, server, device, admin.ID, "/workspace/pi", "native_session")

	validEnvelope := piEventEnvelope("pi-approval", piApprovalReplacementEvent(meta.NativeID, "pia_valid", "/outside/file.txt"))
	canonical, ok, _ := server.canonicalPiApprovalEvent(meta, validEnvelope)
	if !ok || canonical.SessionID != meta.ID || len(canonical.Approvals) != 1 || canonical.Approvals[0].SessionID != meta.ID {
		t.Fatalf("canonical approval event = %#v, ok=%t", canonical, ok)
	}
	encodedCanonical, err := json.Marshal(canonical)
	if err != nil || strings.Contains(string(encodedCanonical), meta.NativeID) {
		t.Fatalf("canonical approval event leaks native ID: %s err=%v", encodedCanonical, err)
	}

	wrongSession := piEventEnvelope("pi-approval", piApprovalReplacementEvent("wrong_native", "pia_wrong", "/outside/file.txt"))
	duplicateApprovals := piApprovalReplacementEvent(meta.NativeID, "pia_duplicate", "/outside/a")
	duplicateApprovals.Approvals = append(duplicateApprovals.Approvals, protocol.PiApproval{
		ID: "pia_duplicate", SessionID: meta.NativeID, Tool: protocol.PiApprovalToolRead, Path: "/outside/b",
		CreatedAt: "2026-01-01T00:00:00Z", ExpiresAt: "2026-01-01T00:05:00Z",
	})
	invalid := []protocol.Envelope{
		{Type: protocol.MessageTypeEvent, Event: "pi", Body: validEnvelope.Body},
		{Type: protocol.MessageTypeEvent, Event: "pi-approval", Body: nil},
		{Type: protocol.MessageTypeEvent, Event: "pi-approval", Body: json.RawMessage(`{"type":"approval.replaced","sessionId":"native_session","epoch":"abcdefghijklmnop","sequence":1,"approvals":null}`)},
		{Type: protocol.MessageTypeEvent, Event: "pi-approval", Body: json.RawMessage(`{"type":"approval.replaced","sessionId":"native_session","epoch":"abcdefghijklmnop","sequence":1,"approvals":[],"unknown":true}`)},
		{Type: protocol.MessageTypeEvent, Event: "pi-approval", Body: json.RawMessage(`{"type":"approval.replaced","sessionId":"native_session","epoch":"abcdefghijklmnop","sequence":1,"sequence":2,"approvals":[]}`)},
		wrongSession,
		piEventEnvelope("pi-approval", duplicateApprovals),
		{Type: protocol.MessageTypeEvent, Event: "pi-approval", Body: json.RawMessage(`{"type":"approval.replaced","sessionId":"native_session","epoch":"abcdefghijklmnop","sequence":1,"approvals":[{"id":"pia_nested","sessionId":"native_session","tool":"read","path":"/outside/file","createdAt":"2026-01-01T00:00:00Z","expiresAt":"2026-01-01T00:05:00Z","unknown":true}]}`)},
		{Type: protocol.MessageTypeEvent, Event: "pi-approval", Body: json.RawMessage(strings.Repeat("x", protocol.MaxPiEventBytes+1))},
	}
	for i, envelope := range invalid {
		if event, ok, _ := server.canonicalPiApprovalEvent(meta, envelope); ok {
			t.Errorf("invalid approval event %d accepted: %#v", i, event)
		}
	}

	insertPiEventSession(t, server, device, admin.ID, "/workspace/pi-other", meta.NativeID)
	if event, ok, _ := server.canonicalPiApprovalEvent(meta, validEnvelope); ok {
		t.Fatalf("ambiguous native session accepted: %#v", event)
	}
	scoped := piApprovalReplacementEvent(meta.NativeID, "pia_scoped", "/outside/file.txt")
	scoped.Cwd = meta.Cwd
	if event, ok, _ := server.canonicalPiApprovalEvent(meta, piEventEnvelope("pi-approval", scoped)); !ok || event.SessionID != meta.ID || event.Cwd != "" {
		t.Fatalf("tuple-scoped approval event rejected: %#v ok=%t", event, ok)
	}
	envelopeScoped := piEventEnvelope("pi-approval", piApprovalReplacementEvent(meta.NativeID, "pia_envelope", "/outside/file.txt"))
	envelopeScoped.ProjectPath = meta.Cwd
	if event, ok, _ := server.canonicalPiApprovalEvent(meta, envelopeScoped); !ok || event.SessionID != meta.ID || event.Cwd != "" {
		t.Fatalf("envelope-scoped approval event rejected: %#v ok=%t", event, ok)
	}
	envelopeScoped.ProjectPath = "/workspace/pi-other"
	if event, ok, _ := server.canonicalPiApprovalEvent(meta, envelopeScoped); ok {
		t.Fatalf("wrong envelope cwd approval event accepted: %#v", event)
	}
	scoped.Cwd = "/workspace/pi-other"
	if event, ok, _ := server.canonicalPiApprovalEvent(meta, piEventEnvelope("pi-approval", scoped)); ok {
		t.Fatalf("wrong-cwd approval event accepted: %#v", event)
	}
	scoped.Cwd = meta.Cwd
	conflictingScope := piEventEnvelope("pi-approval", scoped)
	conflictingScope.ProjectPath = "/workspace/pi-other"
	if event, ok, _ := server.canonicalPiApprovalEvent(meta, conflictingScope); ok {
		t.Fatalf("conflicting body and envelope cwd accepted: %#v", event)
	}
}

func TestCanonicalPiChatEventUsesTupleScope(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi-device", "").Device
	meta := insertPiEventSession(t, server, device, admin.ID, "/workspace/pi", "native_session")
	insertPiEventSession(t, server, device, admin.ID, "/workspace/pi-other", meta.NativeID)

	legacy := piEventEnvelope("pi", piReplacementEvent(meta.NativeID, "legacy"))
	if event, ok, _ := server.canonicalPiEvent(meta, legacy); ok {
		t.Fatalf("ambiguous legacy chat event accepted: %#v", event)
	}
	scoped := piReplacementEvent(meta.NativeID, "scoped")
	scoped.Cwd = meta.Cwd
	scopedTokens := int64(2048)
	scoped.ContextUsage = &protocol.PiContextUsage{Tokens: &scopedTokens, ContextWindow: 200_000}
	if event, ok, _ := server.canonicalPiEvent(meta, piEventEnvelope("pi", scoped)); !ok || event.SessionID != meta.ID || event.Cwd != "" || event.ContextUsage == nil || event.ContextUsage.Tokens == nil || *event.ContextUsage.Tokens != scopedTokens {
		t.Fatalf("tuple-scoped chat event rejected: %#v ok=%t", event, ok)
	}
	invalid := piReplacementEvent(meta.NativeID, "invalid")
	invalid.Cwd = meta.Cwd
	invalid.ContextUsage = &protocol.PiContextUsage{ContextWindow: 0}
	if event, ok, _ := server.canonicalPiEvent(meta, piEventEnvelope("pi", invalid)); ok {
		t.Fatalf("invalid context usage accepted: %#v", event)
	}
	envelopeScoped := legacy
	envelopeScoped.ProjectPath = meta.Cwd
	if event, ok, _ := server.canonicalPiEvent(meta, envelopeScoped); !ok || event.SessionID != meta.ID || event.Cwd != "" {
		t.Fatalf("envelope-scoped chat event rejected: %#v ok=%t", event, ok)
	}
	conflicting := piEventEnvelope("pi", scoped)
	conflicting.ProjectPath = "/workspace/pi-other"
	if event, ok, _ := server.canonicalPiEvent(meta, conflicting); ok {
		t.Fatalf("conflicting chat cwd accepted: %#v", event)
	}
}

func TestPiEventBridgeReplaysLatestIndexesToNewSubscriber(t *testing.T) {
	index := protocol.PiApprovalIndexEvent{Type: protocol.PiApprovalIndexEventReplaced, Epoch: "abcdefghijklmnop", Sequence: 3, Refs: []protocol.PiApprovalIndexRef{}}
	body, _ := json.Marshal(index)
	approvalSnapshot := protocol.Envelope{Event: "pi-approval-index", Body: body}
	statusIndex := protocol.PiSessionStatusIndexEvent{Type: protocol.PiSessionStatusIndexEventReplaced, Epoch: "abcdefghijklmnop", Sequence: 4, Refs: []protocol.PiSessionStatusIndexRef{}}
	statusBody, _ := json.Marshal(statusIndex)
	statusSnapshot := protocol.Envelope{Event: "pi-session-status-index", Body: statusBody}
	bridges := newPiEventBridges()
	tunnel := &agentTunnel{}
	bridge := &deviceEventBridge{
		deviceID: "dev_replay", tunnel: tunnel, target: protocol.RouteTargetPi, name: "pi",
		subscribers: map[string]deviceEventSubscriber{},
		latestSnapshots: map[string]protocol.Envelope{
			approvalSnapshot.Event: approvalSnapshot,
			statusSnapshot.Event:   statusSnapshot,
		},
	}
	bridges.bridges[bridge.deviceID] = bridge
	ch, _, err := bridges.subscribe(context.Background(), bridge.deviceID, tunnel, newEventHub())
	if err != nil {
		t.Fatal(err)
	}
	for _, snapshot := range []protocol.Envelope{approvalSnapshot, statusSnapshot} {
		select {
		case replayed := <-ch:
			if replayed.Event != snapshot.Event || string(replayed.Body) != string(snapshot.Body) {
				t.Fatalf("unexpected replayed snapshot: %#v", replayed)
			}
		case <-time.After(time.Second):
			t.Fatalf("latest Pi snapshot %q was not replayed", snapshot.Event)
		}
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
	created := createDeviceForTestBackend(t, server, adminCookie, "pi-device", "")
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
	upstreamEvents := make(chan protocol.Envelope, 8)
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
	upstreamEvents <- piEventEnvelope("pi", piReplacementEvent("other_native", "do-not-forward"))
	upstreamEvents <- piEventEnvelope("pi", piReplacementEvent(meta.NativeID, "ephemeral-secret-transcript"))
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

	upstreamEvents <- piEventEnvelope("pi-approval", piApprovalReplacementEvent("other_native", "pia_other", "/outside/do-not-forward"))
	upstreamEvents <- piEventEnvelope("pi-approval", piApprovalReplacementEvent(meta.NativeID, "pia_secret", "/outside/ephemeral-secret-path"))
	approvalData := readNamedSSEData(t, reader, "pi-approval")
	if strings.Contains(approvalData, meta.NativeID) {
		t.Fatalf("Pi approval SSE exposed native session ID: %s", approvalData)
	}
	var approvalPayload struct {
		Body protocol.PiApprovalEvent `json:"body"`
	}
	if err := json.Unmarshal([]byte(approvalData), &approvalPayload); err != nil {
		t.Fatalf("decode Pi approval SSE: %v: %s", err, approvalData)
	}
	if approvalPayload.Body.SessionID != meta.ID || len(approvalPayload.Body.Approvals) != 1 || approvalPayload.Body.Approvals[0].SessionID != meta.ID || approvalPayload.Body.Approvals[0].Path != "/outside/ephemeral-secret-path" {
		t.Fatalf("unexpected canonical Pi approval event: %#v", approvalPayload.Body)
	}
	var unchangedMessageCount int
	if err := server.resources.db.QueryRow("SELECT message_count FROM pi_sessions WHERE id = ?", meta.ID).Scan(&unchangedMessageCount); err != nil || unchangedMessageCount != 0 {
		t.Fatalf("approval event changed Cloud persistence: message_count=%d err=%v", unchangedMessageCount, err)
	}
	for _, entry := range logs.All() {
		encodedContext, _ := json.Marshal(entry.ContextMap())
		logged := entry.Message + string(encodedContext)
		if strings.Contains(logged, "ephemeral-secret-transcript") || strings.Contains(logged, "ephemeral-secret-path") {
			t.Fatal("Pi event details were logged")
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
	projectID := server.resources.projectMetadataID(device.ID, cwd)
	now := time.Now().UTC()
	if _, err := server.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, ownerUserID, cwd, now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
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

func piApprovalReplacementEvent(nativeID, approvalID, path string) protocol.PiApprovalEvent {
	return protocol.PiApprovalEvent{
		Type: protocol.PiApprovalEventReplaced, SessionID: nativeID, Epoch: "abcdefghijklmnop", Sequence: 1,
		Approvals: []protocol.PiApproval{{
			ID: approvalID, SessionID: nativeID, Tool: protocol.PiApprovalToolRead, Path: path,
			CreatedAt: "2026-01-01T00:00:00Z", ExpiresAt: "2026-01-01T00:05:00Z",
		}},
	}
}

func piEventEnvelope(name string, event any) protocol.Envelope {
	body, _ := json.Marshal(event)
	return protocol.Envelope{Type: protocol.MessageTypeEvent, Event: name, Body: body}
}

func runPiEventAgent(ctx context.Context, serverURL, deviceID, token string, requests chan<- protocol.Envelope, events <-chan protocol.Envelope) {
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
				event.SubscriptionID = subscriptionID
				writeMu.Lock()
				_ = wsjson.Write(ctx, conn, event)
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

// TestCanonicalPiEventReportsDropReason 证明丢弃事件时会带出稳定原因，
// Cloud 日志可以据此区分身份不匹配和目录不匹配。
func TestCanonicalPiEventReportsDropReason(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi-device", "").Device
	meta := insertPiEventSession(t, server, device, admin.ID, "/workspace/pi", "native_session")

	good := piReplacementEvent(meta.NativeID, "text")
	if _, ok, reason := server.canonicalPiEvent(meta, piEventEnvelope("pi", good)); !ok || reason != "" {
		t.Fatalf("valid event ok=%t reason=%q", ok, reason)
	}

	nativeMismatch := piReplacementEvent("other_native", "text")
	if _, ok, reason := server.canonicalPiEvent(meta, piEventEnvelope("pi", nativeMismatch)); ok || reason != "native_session_mismatch" {
		t.Fatalf("native mismatch ok=%t reason=%q", ok, reason)
	}

	cwdMismatch := piReplacementEvent(meta.NativeID, "text")
	cwdMismatch.Cwd = "/workspace/other"
	if _, ok, reason := server.canonicalPiEvent(meta, piEventEnvelope("pi", cwdMismatch)); ok || reason != "cwd_mismatch" {
		t.Fatalf("cwd mismatch ok=%t reason=%q", ok, reason)
	}
}

// TestSinglePiEventSessionIDAllowsClientID 证明事件流地址可以携带 clientId。
// 浏览器总是追加该参数；如果白名单不接受它，中继 SSE 会一直 404，
// 客户端就只剩直连一条路径。
func TestSinglePiEventSessionIDAllowsClientID(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/api/devices/dev_x/coding-agent/events?sessionId=pis_abcdefghijklmnop&clientId=client-1", nil)
	sessionID, ok := singlePiEventSessionID(request)
	if !ok || sessionID != "pis_abcdefghijklmnop" {
		t.Fatalf("session id = %q ok = %t", sessionID, ok)
	}

	unknown := httptest.NewRequest(http.MethodGet, "/api/devices/dev_x/coding-agent/events?sessionId=pis_abcdefghijklmnop&unexpected=1", nil)
	if _, ok := singlePiEventSessionID(unknown); ok {
		t.Fatalf("unknown query key must be rejected")
	}
}
