package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

// TestInteractionPushSourceKeyMatchesClientKeys pins the Cloud key port to
// values produced by the web client's own implementation, so Cloud and an open
// page always converge on one durable notification (ADR-0082).
func TestInteractionPushSourceKeyMatchesClientKeys(t *testing.T) {
	cases := []struct {
		name        string
		backend     string
		deviceID    string
		projectPath string
		sessionID   string
		kind        string
		id          string
		want        string
	}{
		{
			name: "posix path hashed", backend: "opencode", deviceID: "dev_abc123",
			projectPath: "/Users/alice/work/app", sessionID: "ses_abc123456789", kind: "permission", id: "per_1",
			want: "opencode:dev_abc123:_2FUsers_2Falice_2Fwork_2Fapp:ses_abc123456789:permission:per_1-1axozdp",
		},
		{
			name: "empty path stays raw", backend: "opencode", deviceID: "dev_abc123",
			projectPath: "", sessionID: "ses_1", kind: "question", id: "q_1",
			want: "opencode:dev_abc123:_:ses_1:question:q_1",
		},
		{
			name: "unicode path and session", backend: "opencode", deviceID: "dev_abc123",
			projectPath: "/Users/alice/工作/项目", sessionID: "ses_中文会话", kind: "permission", id: "per_中文",
			want: "opencode:dev_abc123:_2FUsers_2Falice_2F_E5_B7_A5_E4_BD_9C_2F_E9_A1_B9_E7_9B_AE:ses__E4_B8_AD_E6_96_87_E4_BC_9A_E8_AF_9D:-06xpzku",
		},
		{
			name: "space and bang normalized", backend: "opencode", deviceID: "dev_abc123",
			projectPath: "/tmp/a b", sessionID: "ses_1", kind: "permission", id: "per id!",
			want: "opencode:dev_abc123:_2Ftmp_2Fa_20b:ses_1:permission:per_20id_-0q40caf",
		},
		{
			name: "long id truncated", backend: "opencode", deviceID: "dev_abc123",
			projectPath: "/tmp/a", sessionID: "ses_1", kind: "permission", id: strings.Repeat("P", 120),
			want: "opencode:dev_abc123:_2Ftmp_2Fa:ses_1:permission:" + strings.Repeat("P", 72) + "-0p1mwg8",
		},
		{
			name: "over limit id truncated", backend: "opencode", deviceID: "dev_1",
			projectPath: "/p", sessionID: "s", kind: "permission", id: strings.Repeat("x", 200),
			want: "opencode:dev_1:_2Fp:s:permission:" + strings.Repeat("x", 87) + "-0emrsme",
		},
		{
			name: "pi backend", backend: "pi", deviceID: "dev_pi_1",
			projectPath: "pi-project:proj_9", sessionID: "pis_1", kind: "pi-approval", id: "pia_1",
			want: "pi:dev_pi_1:pi-project_3Aproj_9:pis_1:pi-approval:pia_1-1ked609",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := interactionPushSourceKey(interactionPushCompositeKey(tc.backend, tc.deviceID, tc.projectPath, tc.sessionID, tc.kind, tc.id))
			if got != tc.want {
				t.Fatalf("source key = %q, want %q", got, tc.want)
			}
			if !notificationKeyPattern.MatchString(got) {
				t.Fatalf("source key does not match the notification pattern: %q", got)
			}
		})
	}
}

func newServerChanInteractionEnvelope(t *testing.T, eventType, field, id, sessionID string) protocol.Envelope {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"type": eventType,
		"properties": map[string]any{
			field: map[string]any{
				"id":          id,
				"sessionID":   sessionID,
				"title":       "Bash command",
				"questions":   []map[string]any{{"header": "Pick one", "question": "Which?", "options": []map[string]string{}}},
				"description": "run a command",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return protocol.Envelope{Event: "opencode", Body: body}
}

func primeServerChanInteractionScopes(t *testing.T, server *Server) *serverChanInteractionCoordinator {
	t.Helper()
	coordinator := server.serverChanInteractions
	if coordinator == nil {
		t.Fatal("serverchan interaction coordinator is not configured")
	}
	coordinator.mu.Lock()
	coordinator.scopes = coordinator.buildScopes()
	coordinator.mu.Unlock()
	return coordinator
}

func serverChanNotifications(t *testing.T, server *Server, userID string) []Notification {
	t.Helper()
	notifications, _, _, err := server.notifications.snapshot(userID)
	if err != nil {
		t.Fatal(err)
	}
	return notifications
}

func serverChanOutboxCount(t *testing.T, server *Server, userID string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM serverchan_push_outbox WHERE user_id = ?", userID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestServerChanInteractionCreatesOneNotificationAndPush(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	enableServerChan(t, server, cookie)
	coordinator := primeServerChanInteractionScopes(t, server)
	key := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}
	envelope := newServerChanInteractionEnvelope(t, "permission.asked", "permission", "per_1", "ses_1")

	coordinator.handleEnvelope(key, envelope)

	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 {
		t.Fatalf("notifications = %#v", notifications)
	}
	wantKey := interactionPushSourceKey(interactionPushCompositeKey("opencode", device.ID, "", "ses_1", "permission", "per_1"))
	notification := notifications[0]
	if notification.SourceKey != wantKey {
		t.Fatalf("sourceKey = %q, want %q", notification.SourceKey, wantKey)
	}
	if notification.Title != "opencode needs approval" || notification.Kind != "warning" || notification.Color != "orange" {
		t.Fatalf("notification = %#v", notification)
	}
	if notification.Message != "Session ses_1: Bash command needs approval." {
		t.Fatalf("message = %q", notification.Message)
	}
	if notification.Target == nil || notification.Target.DeviceID != device.ID || notification.Target.SessionID != "ses_1" {
		t.Fatalf("target = %#v", notification.Target)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("outbox rows = %d, want 1", count)
	}

	// The same interaction observed twice must not create a second row or a
	// second phone push.
	coordinator.handleEnvelope(key, envelope)
	coordinator.handleEnvelope(key, newServerChanInteractionEnvelope(t, "permission.updated", "permission", "per_1", "ses_1"))
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 1 {
		t.Fatalf("duplicate notifications = %#v", notifications)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("duplicate outbox rows = %d, want 1", count)
	}
}

func TestServerChanInteractionNotificationPreservesClientRow(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	enableServerChan(t, server, cookie)
	coordinator := primeServerChanInteractionScopes(t, server)

	// A page posts the same interaction first. Cloud must keep that row and
	// must not enqueue a second push.
	sourceKey := interactionPushSourceKey(interactionPushCompositeKey("opencode", device.ID, "", "ses_1", "permission", "per_1"))
	if _, created, _, err := server.notifications.create(admin.ID, createNotificationRequest{SourceKey: sourceKey, Kind: "warning", Title: "opencode needs approval", Message: "page row", Color: "orange"}, createNotificationOptions{}); err != nil || !created {
		t.Fatalf("client notification create = %v created=%t", err, created)
	}
	coordinator.handleEnvelope(accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}, newServerChanInteractionEnvelope(t, "permission.asked", "permission", "per_1", "ses_1"))

	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 || notifications[0].Message != "page row" {
		t.Fatalf("notifications = %#v", notifications)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("outbox rows = %d, want 1", count)
	}
}

func TestServerChanInteractionRequiresEnabledPush(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	coordinator := primeServerChanInteractionScopes(t, server)
	if sources := coordinator.currentScopes().sources; len(sources) != 0 {
		t.Fatalf("sources without enabled push = %#v", sources)
	}
	coordinator.handleEnvelope(accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}, newServerChanInteractionEnvelope(t, "permission.asked", "permission", "per_1", "ses_1"))
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 0 {
		t.Fatalf("notifications without enabled push = %#v", notifications)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 0 {
		t.Fatalf("outbox rows without enabled push = %d", count)
	}
}

func TestServerChanInteractionSkipsUsersWithoutDeviceAccess(t *testing.T) {
	server := newServerChanTestServer(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTestBackend(t, server, adminCookie, "opencode", string(protocol.BackendKindOpencode)).Device
	createUser(t, server, adminCookie, `{"username":"outsider","password":"password123","role":"member"}`)
	outsiderCookie := loginWithCredentials(t, server, "outsider", "password123", http.StatusOK)
	outsider := currentUser(t, server, outsiderCookie)
	enableServerChan(t, server, adminCookie)
	enableServerChan(t, server, outsiderCookie)
	coordinator := primeServerChanInteractionScopes(t, server)

	coordinator.handleEnvelope(accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}, newServerChanInteractionEnvelope(t, "permission.asked", "permission", "per_1", "ses_1"))

	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 1 {
		t.Fatalf("owner notifications = %#v", notifications)
	}
	if notifications := serverChanNotifications(t, server, outsider.ID); len(notifications) != 0 {
		t.Fatalf("outsider notifications = %#v", notifications)
	}
}

// TestServerChanInteractionScopeSkipsPiSources 固定推送与浏览器流的边界
// （ADR-0099、ADR-0105）：账户交互 scope 仍为 Pi 建立观察源，供浏览器收件箱
// 发现审批与会话状态；手机推送协调器必须跳过这些源，避免与 Agent 主动上报
// 重复推送。
func TestServerChanInteractionScopeSkipsPiSources(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", string(protocol.BackendKindPi)).Device
	enableServerChan(t, server, cookie)

	browserStream := server.accountInteractionScope(admin)
	if !browserStream.sources[accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}] {
		t.Fatalf("browser inbox stream needs the Pi source: %#v", browserStream.sources)
	}

	scopes := primeServerChanInteractionScopes(t, server).buildScopes()
	if scopes == nil {
		t.Fatal("serverchan scopes unavailable")
	}
	for key := range scopes.sources {
		if key.Backend == accountInteractionPi {
			t.Fatalf("serverchan must not observe Pi sources: %#v", key)
		}
	}
	if _, ok := scopes.projectPaths[accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}]; ok {
		t.Fatal("serverchan must not track Pi project paths")
	}
}

func TestServerChanInteractionPiApprovalNotifies(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", string(protocol.BackendKindPi)).Device
	session := insertPiEventSession(t, server, device, admin.ID, "/native/project", "native_1")
	enableServerChan(t, server, cookie)

	// ADR-0099：审批通知由 Agent 主动上报，Cloud 在用户不在场时推送。
	server.handlePiNotifyApproval(device.ID, protocol.PiNotifyEvent{
		Kind:            protocol.PiNotifyApprovalPending,
		NativeSessionID: session.NativeID,
		Cwd:             session.Cwd,
		ApprovalID:      "pia_1",
	})

	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 {
		t.Fatalf("notifications = %#v", notifications)
	}
	wantKey := interactionPushSourceKey(interactionPushCompositeKey("pi", device.ID, "pi-project:"+session.ProjectID, session.ID, "pi-approval", "pia_1"))
	if notifications[0].SourceKey != wantKey || notifications[0].Title != "Pi needs approval" {
		t.Fatalf("notification = %#v want sourceKey %q", notifications[0], wantKey)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("outbox rows = %d, want 1", count)
	}

	// 用户在场时同一事件不产生新推送。
	server.piPresenceAdd(admin.ID, device.ID)
	defer server.piPresenceRemove(admin.ID, device.ID)
	server.handlePiNotifyApproval(device.ID, protocol.PiNotifyEvent{
		Kind:            protocol.PiNotifyApprovalPending,
		NativeSessionID: session.NativeID,
		Cwd:             session.Cwd,
		ApprovalID:      "pia_2",
	})
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 1 {
		t.Fatalf("notifications while present = %#v", notifications)
	}
}

// TestServerChanInteractionSweepsPendingPiApprovals 覆盖断开补扫（ADR-0099）：
// 用户最后一个客户端断开后，Cloud 逐会话查询待审批，把未推送的补推给该用户。
func TestServerChanInteractionSweepsPendingPiApprovals(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	created := createDeviceForTestBackend(t, server, cookie, "pi", string(protocol.BackendKindPi))
	session := insertPiEventSession(t, server, created.Device, admin.ID, "/native/project", "native_1")
	enableServerChan(t, server, cookie)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runServerChanPiApprovalAgent(ctx, testServer.URL, created.Device.ID, created.Token, []protocol.PiApproval{{
		ID: "pia_1", SessionID: session.NativeID, Tool: protocol.PiApprovalToolRead, Path: "/approval/path",
		CreatedAt: "2026-01-01T00:00:00Z", ExpiresAt: "2026-01-01T00:05:00Z",
	}})
	waitForTunnel(t, server, created.Device.ID)

	server.sweepPendingPiApprovals(admin.ID, created.Device.ID)

	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 {
		t.Fatalf("notifications = %#v", notifications)
	}
	wantKey := interactionPushSourceKey(interactionPushCompositeKey("pi", created.Device.ID, "pi-project:"+session.ProjectID, session.ID, "pi-approval", "pia_1"))
	if notifications[0].SourceKey != wantKey || notifications[0].Title != "Pi needs approval" {
		t.Fatalf("notification = %#v want sourceKey %q", notifications[0], wantKey)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("outbox rows = %d, want 1", count)
	}

	// 重复补扫不重复建行也不重复推送。
	server.sweepPendingPiApprovals(admin.ID, created.Device.ID)
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 1 {
		t.Fatalf("duplicate sweep notifications = %#v", notifications)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("duplicate sweep outbox rows = %d", count)
	}
}

func TestServerChanInteractionRecyclesClosedObservers(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	device := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	enableServerChan(t, server, cookie)
	coordinator := primeServerChanInteractionScopes(t, server)
	key := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}
	if !coordinator.currentScopes().sources[key] {
		t.Fatalf("enabled source missing: %#v", coordinator.currentScopes().sources)
	}

	// No tunnel is connected, so reconcile must not start an observer and must
	// not panic.
	coordinator.reconcile()
	coordinator.mu.Lock()
	observers := len(coordinator.observers)
	coordinator.mu.Unlock()
	if observers != 0 {
		t.Fatalf("observers without tunnel = %d", observers)
	}
}

// runStreamingServerChanAgent connects a fake agent that answers the event
// subscription and then streams the supplied envelopes, so the observer can be
// tested end to end without a browser.
func runStreamingServerChanAgent(ctx context.Context, serverURL, deviceID, token, backendKind string, events []protocol.Envelope) {
	connectURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(deviceID) + "&backendKind=" + url.QueryEscape(backendKind)
	conn, _, err := websocket.Dial(ctx, connectURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	var writeMu sync.Mutex
	for {
		var request protocol.Envelope
		if wsjson.Read(ctx, conn, &request) != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		response := protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
		switch request.Path {
		case "/permission", "/question":
			response.Body = json.RawMessage("[]")
		case "/event":
			response.Body = json.RawMessage("{}")
		}
		writeMu.Lock()
		err := wsjson.Write(ctx, conn, response)
		if err == nil && request.Path == "/event" {
			for _, event := range events {
				event.Type = protocol.MessageTypeEvent
				event.SubscriptionID = request.SubscriptionID
				if err = wsjson.Write(ctx, conn, event); err != nil {
					break
				}
			}
		}
		writeMu.Unlock()
		if err != nil {
			return
		}
	}
}

func TestServerChanInteractionStreamsWithoutBrowserPage(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	created := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode))
	enableServerChan(t, server, cookie)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runStreamingServerChanAgent(ctx, testServer.URL, created.Device.ID, created.Token, string(protocol.BackendKindOpencode), []protocol.Envelope{
		newServerChanInteractionEnvelope(t, "question.asked", "question", "q_1", "ses_9"),
	})
	waitForTunnel(t, server, created.Device.ID)

	// The test helper stops the server-owned coordinator, so this test uses a
	// fresh instance it can start and stop itself.
	coordinator := newServerChanInteractionCoordinator(server)
	server.serverChanInteractions = coordinator
	coordinator.start()
	defer coordinator.stopCoordinator()
	primeServerChanInteractionScopes(t, server)
	coordinator.wakeCoordinator()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if len(serverChanNotifications(t, server, admin.ID)) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 || notifications[0].Title != "opencode needs input" {
		t.Fatalf("streamed notifications = %#v", notifications)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("outbox rows = %d, want 1", count)
	}
}

// runServerChanPiApprovalAgent serves the approval.list tunnel request the Pi
// interaction observer issues for sessions with pending approvals.
func runServerChanPiApprovalAgent(ctx context.Context, serverURL, deviceID, token string, approvals []protocol.PiApproval) {
	connectURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(deviceID) + "&backendKind=pi"
	conn, _, err := websocket.Dial(ctx, connectURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	var writeMu sync.Mutex
	for {
		var request protocol.Envelope
		if wsjson.Read(ctx, conn, &request) != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		response := protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
		if request.Path == "/cm/coding-agent" {
			result := protocol.PiApprovalListResult{
				Approvals: approvals,
				Cursor:    protocol.PiApprovalCursor{Epoch: "abcdefghijklmnop", Sequence: 1},
			}
			response.Body, _ = json.Marshal(result)
		}
		writeMu.Lock()
		err := wsjson.Write(ctx, conn, response)
		writeMu.Unlock()
		if err != nil {
			return
		}
	}
}

func TestServerChanInteractionReleasesDisabledSources(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	device := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	enableServerChan(t, server, cookie)
	coordinator := primeServerChanInteractionScopes(t, server)
	key := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}
	if !coordinator.currentScopes().sources[key] {
		t.Fatalf("enabled source missing: %#v", coordinator.currentScopes().sources)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/api/notifications/serverchan", bytes.NewBufferString(`{"enabled":false}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("disable status = %d: %s", recorder.Code, recorder.Body.String())
	}
	coordinator = primeServerChanInteractionScopes(t, server)
	if sources := coordinator.currentScopes().sources; len(sources) != 0 {
		t.Fatalf("sources after disable = %#v", sources)
	}
}

// TestInteractionPushObservesWebPushOnlyUsers pins ADR-0083: a user whose only
// push channel is a browser subscription must be observed, and the interaction
// notification must enqueue one Web Push outbox row per subscription with the
// interaction kind and no initiating watch.
func TestInteractionPushObservesWebPushOnlyUsers(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopServerChanDispatcherForTest(t, server)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	seedDispatchedSubscription(t, server, admin, cookie.Value, "https://push.example.com/sub/interaction")

	userIDs, err := server.interactionObservedUserIDs()
	if err != nil || len(userIDs) != 1 || userIDs[0] != admin.ID {
		t.Fatalf("observed users = %#v err=%v", userIDs, err)
	}
	coordinator := primeServerChanInteractionScopes(t, server)
	key := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}
	if !coordinator.currentScopes().sources[key] {
		t.Fatalf("web push only source missing: %#v", coordinator.currentScopes().sources)
	}

	coordinator.handleEnvelope(key, newServerChanInteractionEnvelope(t, "permission.asked", "permission", "per_1", "ses_1"))

	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 {
		t.Fatalf("notifications = %#v", notifications)
	}
	var kind, watchID, sourceKey string
	if err := server.pushDB.QueryRow("SELECT kind, watch_id, substr(payload_json, instr(payload_json, '\"sourceKey\"')) FROM push_outbox WHERE user_id = ?", admin.ID).Scan(&kind, &watchID, &sourceKey); err != nil {
		t.Fatalf("read web push outbox: %v", err)
	}
	if kind != pushOutboxKindInteraction || watchID != "" {
		t.Fatalf("outbox kind=%q watch=%q", kind, watchID)
	}
	if !strings.Contains(sourceKey, notifications[0].SourceKey) {
		t.Fatalf("payload sourceKey = %q, want %q", sourceKey, notifications[0].SourceKey)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 0 {
		t.Fatalf("serverchan outbox rows = %d, want 0", count)
	}
}

// TestInteractionPushIgnoresLegacyUnopenedCounter pins ADR-0102: the ADR-0040
// unopened-push cutoff is gone, so a legacy counter value has no effect.
// Interaction notifications always enqueue and deliver, and a foreground
// activity acknowledgement no longer resets a budget.
func TestInteractionPushIgnoresLegacyUnopenedCounter(t *testing.T) {
	config := vapidConfig(t)
	server := newTestCloudServer(t, config)
	stopServerChanDispatcherForTest(t, server)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	endpoint := "https://push.example.com/sub/unified"
	subscription := seedDispatchedSubscription(t, server, admin, cookie.Value, endpoint)
	// Simulate a counter left at the old threshold by an older Cloud.
	if _, err := server.pushDB.Exec("UPDATE web_push_subscriptions SET accepted_since_last_activity = 3 WHERE id = ?", subscription.ID); err != nil {
		t.Fatal(err)
	}
	sends := 0
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sends++
		return http.StatusCreated, nil
	})
	interactionRequest := func(sourceKey string) createNotificationRequest {
		return createNotificationRequest{
			SourceKey: sourceKey,
			Kind:      "warning",
			Title:     "opencode needs approval",
			Message:   "Session ses_1: Bash command needs approval.",
		}
	}

	// The notification enqueues and delivers even though the legacy counter is
	// at the old threshold.
	notification, created, _, err := server.notifications.create(admin.ID, interactionRequest("opencode:dev_abc123:ses_1:permission:per_1"), createNotificationOptions{interactionWebPush: true})
	if err != nil || !created {
		t.Fatalf("interaction notification = %v created=%t", err, created)
	}
	var outboxID string
	if err := server.pushDB.QueryRow("SELECT id FROM push_outbox WHERE notification_id = ?", notification.ID).Scan(&outboxID); err != nil {
		t.Fatalf("interaction outbox: %v", err)
	}
	server.pushDispatcher.dispatchOnce()
	if sends != 1 {
		t.Fatalf("sender calls = %d, want 1", sends)
	}
	if state := outboxState(t, server, outboxID); state != string(pushOutboxDelivered) {
		t.Fatalf("interaction state = %q", state)
	}

	// A foreground acknowledgement records last_activity_at only; it neither
	// resets the legacy counter nor gates later pushes.
	if err := server.acknowledgeWebPushActivity(admin.ID, cookie.Value, endpoint); err != nil {
		t.Fatalf("acknowledge activity: %v", err)
	}
	if accepted := subscriptionAcceptedCount(t, server, subscription.ID); accepted != 3 {
		t.Fatalf("activity changed the legacy counter to %d", accepted)
	}
	second, created, _, err := server.notifications.create(admin.ID, interactionRequest("pi:dev_abc123:pi-approval:appr_1"), createNotificationOptions{interactionWebPush: true})
	if err != nil || !created {
		t.Fatalf("second interaction notification = %v created=%t", err, created)
	}
	server.pushDispatcher.dispatchOnce()
	if sends != 2 {
		t.Fatalf("sender calls = %d, want 2", sends)
	}
	var secondID string
	if err := server.pushDB.QueryRow("SELECT id FROM push_outbox WHERE notification_id = ?", second.ID).Scan(&secondID); err != nil {
		t.Fatalf("second interaction outbox: %v", err)
	}
	if state := outboxState(t, server, secondID); state != string(pushOutboxDelivered) {
		t.Fatalf("second interaction state = %q", state)
	}
}

// TestInteractionPushFromClientNotificationAPI 固定 ADR-0099 的浏览器建行行为：
// 在线浏览器创建的交互通知只建行、不附带推送；推送由 Cloud 侧路径（协调器或
// Agent 上报）在用户不在场时补发。非交互键保持原行为。
func TestInteractionPushFromClientNotificationAPI(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopServerChanDispatcherForTest(t, server)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	seedDispatchedSubscription(t, server, admin, cookie.Value, "https://push.example.com/sub/client")

	notification := createTestNotification(t, server, cookie, "opencode:dev_1:ses_1:permission:per_1")
	// 浏览器在线即在场（ADR-0099）：交互行不附带推送。
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE user_id = ?", admin.ID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("browser interaction outbox rows = %d err=%v, want 0", count, err)
	}

	// Cloud 侧路径补推已存在但未推送的行。
	server.ensureNotificationPushEnqueued(admin.ID, notification, false)
	var kind string
	if err := server.pushDB.QueryRow("SELECT kind FROM push_outbox WHERE user_id = ?", admin.ID).Scan(&kind); err != nil {
		t.Fatalf("interaction outbox after fix-up: %v", err)
	}
	if kind != pushOutboxKindInteraction {
		t.Fatalf("interaction kind = %q", kind)
	}

	// Share and restart notifications still use only the durable history.
	createTestNotification(t, server, cookie, "share:bundle_1")
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE user_id = ?", admin.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("outbox rows = %d err=%v, want 1", count, err)
	}
}
