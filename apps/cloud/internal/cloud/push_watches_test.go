package cloud

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

type idlePushAgent struct {
	conn            *websocket.Conn
	ctx             context.Context
	writeMu         sync.Mutex
	mu              sync.Mutex
	subscriptionID  string
	subscriptionIDs map[protocol.RouteTarget]string
	respond         func(protocol.Envelope) protocol.Envelope
}

func runIdlePushAgent(t *testing.T, ctx context.Context, serverURL string, deviceID string, token string, respond func(protocol.Envelope) protocol.Envelope) *idlePushAgent {
	t.Helper()
	return runIdlePushAgentBackend(t, ctx, serverURL, deviceID, token, "", respond)
}

func runIdlePushAgentBackend(t *testing.T, ctx context.Context, serverURL string, deviceID string, token string, backendKind string, respond func(protocol.Envelope) protocol.Envelope) *idlePushAgent {
	t.Helper()
	address := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(deviceID)
	if backendKind != "" {
		address += "&backendKind=" + url.QueryEscape(backendKind)
	}
	headers := http.Header{"Authorization": []string{"Bearer " + token}}
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("dial idle push agent: %v", err)
	}
	agent := &idlePushAgent{conn: conn, ctx: ctx, respond: respond, subscriptionIDs: make(map[protocol.RouteTarget]string)}
	go agent.loop()
	return agent
}

func (a *idlePushAgent) loop() {
	for {
		var request protocol.Envelope
		if err := wsjson.Read(a.ctx, a.conn, &request); err != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		if request.Path == "/event" && request.Method == http.MethodGet {
			a.mu.Lock()
			a.subscriptionIDs[request.Target] = request.SubscriptionID
			if request.Target == protocol.RouteTargetOpencode {
				a.subscriptionID = request.SubscriptionID
			}
			a.mu.Unlock()
		}
		var response protocol.Envelope
		if a.respond != nil {
			response = a.respond(request)
		} else {
			response = defaultIdlePushAgentResponse(request)
		}
		response.ID = request.ID
		response.Type = protocol.MessageTypeResponse
		a.writeMu.Lock()
		_ = wsjson.Write(a.ctx, a.conn, response)
		a.writeMu.Unlock()
	}
}

func defaultIdlePushAgentResponse(request protocol.Envelope) protocol.Envelope {
	if request.Path == "/session/status" {
		// Empty object: no watched session reports idle, so reconciliation stays
		// pending without completing any watch.
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
}

func (a *idlePushAgent) sendIdleEvent(sessionID string) error {
	a.mu.Lock()
	subscriptionID := a.subscriptionID
	a.mu.Unlock()
	if subscriptionID == "" {
		return nil
	}
	body, _ := json.Marshal(map[string]any{"type": "session.idle", "sessionID": sessionID})
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	return wsjson.Write(a.ctx, a.conn, protocol.Envelope{
		Type:           protocol.MessageTypeEvent,
		SubscriptionID: subscriptionID,
		Event:          "opencode",
		ProjectPath:    "/workspace/app",
		Body:           body,
	})
}

func (a *idlePushAgent) hasEventSubscription() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.subscriptionID != ""
}

func (a *idlePushAgent) hasTargetSubscription(target protocol.RouteTarget) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.subscriptionIDs[target] != ""
}

func randomWatchID(t *testing.T) string {
	t.Helper()
	token, err := randomToken()
	if err != nil {
		t.Fatal(err)
	}
	return "watch_" + token[:16]
}

// stopTestCloudServer shuts down a standalone test server's live background
// work in a safe order: the idle-watch coordinator, then the push dispatcher,
// then the durable DB, so no background goroutine outlives the DB. It is
// idempotent and is used both from cleanup and mid-test before another process
// opens the same DB (restart tests).
func stopTestCloudServer(t *testing.T, server *Server) {
	t.Helper()
	if server == nil {
		return
	}
	if server.promptWatchCoordinator != nil {
		server.promptWatchCoordinator.stopCoordinator()
	}
	if server.serverChanInteractions != nil {
		server.serverChanInteractions.stopCoordinator()
	}
	stopDispatcherForTest(t, server)
	if server.pushDB != nil {
		_ = server.pushDB.Close()
	}
}

// newTestCloudServer creates a standalone Cloud server without the direct-close
// worker pool (these tests do not exercise direct leases) and registers a
// cleanup that stops its coordinator and dispatcher before closing the DB.
// t.Cleanup runs after the test's defers, so httptest servers and agent
// contexts (and the goroutines holding websockets to them) exit before the DB
// is closed.
func newTestCloudServer(t *testing.T, config Config) *Server {
	t.Helper()
	if config.DBPath == "" {
		config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	}
	server := newServer(config, 0)
	t.Cleanup(func() { stopTestCloudServer(t, server) })
	return server
}

func insertWatchForTest(t *testing.T, server *Server, userID string, sessionToken string, deviceID string, sessionID string, confirmed bool) promptWatch {
	t.Helper()
	return insertWatchWithTitleForTest(t, server, userID, sessionToken, deviceID, sessionID, confirmed, "")
}

func insertWatchWithTitleForTest(t *testing.T, server *Server, userID string, sessionToken string, deviceID string, sessionID string, confirmed bool, sessionTitle string) promptWatch {
	t.Helper()
	watchID := randomWatchID(t)
	now := time.Now().UTC()
	watch := promptWatch{
		ID:                watchID,
		UserID:            userID,
		AuthSessionID:     sessionToken,
		DeviceID:          deviceID,
		ProjectID:         "/workspace/app",
		SessionID:         sessionID,
		OpencodeSessionID: sessionID,
		SessionTitle:      sessionTitle,
		CreatedAt:         now,
		ExpiresAt:         now.Add(promptWatchTTL),
		SourceKey:         "task:" + watchID,
	}
	if err := server.promptWatchStore.insert(watch); err != nil {
		t.Fatalf("insert watch: %v", err)
	}
	if confirmed {
		if err := server.promptWatchStore.confirm(watch.ID); err != nil {
			t.Fatalf("confirm watch: %v", err)
		}
		watch.Confirmed = true
	}
	return watch
}

func watchNotificationCount(t *testing.T, server *Server, userID string, sourceKey string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM notifications WHERE user_id = ? AND source_key = ?", userID, sourceKey).Scan(&count); err != nil {
		t.Fatalf("count notifications: %v", err)
	}
	return count
}

func watchOutboxCount(t *testing.T, server *Server, userID string, watchID string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE user_id = ? AND watch_id = ?", userID, watchID).Scan(&count); err != nil {
		t.Fatalf("count outbox: %v", err)
	}
	return count
}

func piStatusIndexForWatch(t *testing.T, nativeID, cwd, status string, sequence uint64) protocol.Envelope {
	t.Helper()
	body, err := json.Marshal(protocol.PiSessionStatusIndexEvent{
		Type:     protocol.PiSessionStatusIndexEventReplaced,
		Epoch:    "abcdefghijklmnop",
		Sequence: sequence,
		Refs: []protocol.PiSessionStatusIndexRef{{
			SessionID: nativeID,
			Cwd:       cwd,
			Status:    status,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return protocol.Envelope{Event: "pi-session-status-index", Body: body}
}

func TestPiPromptWatchRetainsBusyIdleRaceUntilConfirmation(t *testing.T) {
	server, cookie, user, device := newCompletionTestServer(t)
	server.promptWatchCoordinator.stopCoordinator()
	now := time.Now().UTC()
	watch := promptWatch{
		ID:                 randomWatchID(t),
		UserID:             user.ID,
		AuthSessionID:      cookie.Value,
		DeviceID:           device.ID,
		ProjectID:          "pi-project:proj_pi",
		SessionID:          "pis_completion",
		OpencodeSessionID:  "native_completion",
		BackendKind:        protocol.BackendKindPi,
		RuntimeProjectPath: "/workspace/pi-app",
		SessionTitle:       "Pi task",
		CreatedAt:          now,
		ExpiresAt:          now.Add(promptWatchTTL),
	}
	watch.SourceKey = "task:" + watch.ID
	if err := server.promptWatchStore.insert(watch); err != nil {
		t.Fatal(err)
	}

	// The observer's pre-prompt idle baseline cannot complete an unconfirmed
	// watch until a matching busy state proves this run was observed.
	server.observePiStatusIndex(device.ID, piStatusIndexForWatch(t, watch.OpencodeSessionID, watch.RuntimeProjectPath, "idle", 1))
	baseline, ok, err := server.promptWatchStore.findByID(watch.ID)
	if err != nil || !ok || baseline.IdleObserved {
		t.Fatalf("baseline idle retained as completion: %+v ok=%v err=%v", baseline, ok, err)
	}

	server.observePiStatusIndex(device.ID, piStatusIndexForWatch(t, watch.OpencodeSessionID, watch.RuntimeProjectPath, "busy", 2))
	server.observePiStatusIndex(device.ID, piStatusIndexForWatch(t, watch.OpencodeSessionID, watch.RuntimeProjectPath, "idle", 3))
	observed, ok, err := server.promptWatchStore.findByID(watch.ID)
	if err != nil || !ok || !observed.RunObserved || !observed.IdleObserved || observed.Confirmed {
		t.Fatalf("Pi race state = %+v ok=%v err=%v", observed, ok, err)
	}
	if got := watchNotificationCount(t, server, user.ID, watch.SourceKey); got != 0 {
		t.Fatalf("unconfirmed Pi watch created %d notifications", got)
	}

	if err := server.promptWatchStore.confirm(watch.ID); err != nil {
		t.Fatal(err)
	}
	confirmed, ok, err := server.promptWatchStore.findByID(watch.ID)
	if err != nil || !ok || !confirmed.Confirmed {
		t.Fatalf("confirmed Pi watch = %+v ok=%v err=%v", confirmed, ok, err)
	}
	if !server.promptWatchCoordinator.reconcileWatch(confirmed, "test-pi-confirm") {
		t.Fatal("confirmed Pi idle watch did not reconcile")
	}
	if got := watchNotificationCount(t, server, user.ID, watch.SourceKey); got != 1 {
		t.Fatalf("confirmed Pi watch notifications = %d, want 1", got)
	}
	var notificationTitle, projectPath, sessionID string
	if err := server.pushDB.QueryRow("SELECT title, project_path, session_id FROM notifications WHERE user_id = ? AND source_key = ?", user.ID, watch.SourceKey).Scan(&notificationTitle, &projectPath, &sessionID); err != nil {
		t.Fatal(err)
	}
	if notificationTitle != "pi-app / Pi task is idle" {
		t.Fatalf("Pi notification title = %q", notificationTitle)
	}
	if projectPath != "pi-project:proj_pi" || sessionID != watch.SessionID || projectPath == watch.RuntimeProjectPath || sessionID == watch.OpencodeSessionID {
		t.Fatalf("Pi notification target = project %q session %q", projectPath, sessionID)
	}

	// The subscription baseline may arrive only after chat.prompt has returned
	// and the watch is confirmed. That delayed idle is still pre-prompt state,
	// so it must not consume the watch; the later busy-to-idle transition does.
	delayed := watch
	delayed.ID = randomWatchID(t)
	delayed.SourceKey = "task:" + delayed.ID
	delayed.SessionID = "pis_delayed_baseline"
	delayed.OpencodeSessionID = "native_delayed_baseline"
	server.promptWatchCoordinator.armPiWatchBaseline(delayed.ID)
	if err := server.promptWatchStore.insert(delayed); err != nil {
		t.Fatal(err)
	}
	if err := server.promptWatchStore.confirm(delayed.ID); err != nil {
		t.Fatal(err)
	}
	server.observePiStatusIndex(device.ID, piStatusIndexForWatch(t, delayed.OpencodeSessionID, delayed.RuntimeProjectPath, "idle", 4))
	if got := watchNotificationCount(t, server, user.ID, delayed.SourceKey); got != 0 {
		t.Fatalf("delayed Pi baseline created %d notifications", got)
	}
	pending, ok, err := server.promptWatchStore.findByID(delayed.ID)
	if err != nil || !ok || pending.IdleObserved || !pending.Confirmed {
		t.Fatalf("watch consumed by delayed Pi baseline: %+v ok=%v err=%v", pending, ok, err)
	}
	server.observePiStatusIndex(device.ID, piStatusIndexForWatch(t, delayed.OpencodeSessionID, delayed.RuntimeProjectPath, "busy", 5))
	server.observePiStatusIndex(device.ID, piStatusIndexForWatch(t, delayed.OpencodeSessionID, delayed.RuntimeProjectPath, "idle", 6))
	if got := watchNotificationCount(t, server, user.ID, delayed.SourceKey); got != 1 {
		t.Fatalf("delayed-baseline Pi watch notifications = %d, want 1", got)
	}

	// A confirmed watch recovered after restart can trust the first fresh full
	// status replacement. It does not require the pre-crash busy transition to
	// have survived in memory.
	recovered := watch
	recovered.ID = randomWatchID(t)
	recovered.SourceKey = "task:" + recovered.ID
	recovered.SessionID = "pis_recovered"
	recovered.OpencodeSessionID = "native_recovered"
	recovered.RunObserved = false
	recovered.IdleObserved = false
	if err := server.promptWatchStore.insert(recovered); err != nil {
		t.Fatal(err)
	}
	if err := server.promptWatchStore.confirm(recovered.ID); err != nil {
		t.Fatal(err)
	}
	server.observePiStatusIndex(device.ID, piStatusIndexForWatch(t, recovered.OpencodeSessionID, recovered.RuntimeProjectPath, "idle", 7))
	if got := watchNotificationCount(t, server, user.ID, recovered.SourceKey); got != 1 {
		t.Fatalf("recovered confirmed Pi watch notifications = %d, want 1", got)
	}
}

func TestNewServerDiscardsUnconfirmedWatchesAndKeepsConfirmed(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	first := newTestCloudServer(t, Config{Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, first)
	user := currentUser(t, first, cookie)
	device := createDeviceForTest(t, first, cookie, "macbook").Device

	confirmed := insertWatchForTest(t, first, user.ID, cookie.Value, device.ID, "ses_confirmed", true)
	insertWatchForTest(t, first, user.ID, cookie.Value, device.ID, "ses_unconfirmed", false)

	// Stop the first server's coordinator and dispatcher and close its DB
	// before a fresh process on the same durable store opens, so no two live
	// coordinators ever share the DB at the same time.
	stopTestCloudServer(t, first)

	// A fresh process on the same durable store discards unconfirmed watches and
	// retains confirmed ones.
	second := newTestCloudServer(t, Config{Username: "admin", Password: "secret", DBPath: dbPath})
	if found, ok, err := second.promptWatchStore.findByID(confirmed.ID); err != nil || !ok || !found.Confirmed {
		t.Fatalf("confirmed watch lost on restart: %+v ok=%v err=%v", found, ok, err)
	}
	var unconfirmed int
	if err := second.promptWatchStore.db.QueryRow("SELECT COUNT(*) FROM prompt_watches WHERE confirmed = 0").Scan(&unconfirmed); err != nil || unconfirmed != 0 {
		t.Fatalf("unconfirmed watches survived restart: %d err=%v", unconfirmed, err)
	}
}

func TestTunnelConnectWithoutWatchesCreatesNoAgentSubscriptions(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	created := createDeviceForTest(t, server, login(t, server), "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	var eventSubscriptions int
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, func(request protocol.Envelope) protocol.Envelope {
		if request.Path == "/event" && request.Method == http.MethodGet {
			mu.Lock()
			eventSubscriptions++
			mu.Unlock()
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	})
	waitForTunnel(t, server, created.Device.ID)

	// Give the coordinator a bounded window to (incorrectly) act before asserting
	// that connecting a tunnel with no watches establishes nothing.
	time.Sleep(300 * time.Millisecond)
	mu.Lock()
	count := eventSubscriptions
	mu.Unlock()
	if count != 0 {
		t.Fatalf("tunnel connect without watches created %d Agent event subscriptions", count)
	}
	server.eventBridges.mu.Lock()
	bridgeCount := len(server.eventBridges.bridges)
	server.eventBridges.mu.Unlock()
	if bridgeCount != 0 {
		t.Fatalf("tunnel connect without watches created %d Agent event bridges", bridgeCount)
	}
}

func TestHybridDeviceMaintainsIndependentPromptWatchObservers(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	created := createDeviceForTestBackend(t, server, cookie, "hybrid", string(protocol.BackendKindHybrid))
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	agent := runIdlePushAgentBackend(t, ctx, testServer.URL, created.Device.ID, created.Token, string(protocol.BackendKindHybrid), nil)
	waitForTunnel(t, server, created.Device.ID)

	insertWatchForTest(t, server, currentUser(t, server, cookie).ID, cookie.Value, created.Device.ID, "ses_hybrid", true)
	now := time.Now().UTC()
	piWatch := promptWatch{
		ID: randomWatchID(t), UserID: currentUser(t, server, cookie).ID, AuthSessionID: cookie.Value,
		DeviceID: created.Device.ID, ProjectID: "pi-project:proj_hybrid", SessionID: "pis_hybrid",
		OpencodeSessionID: "native_hybrid", BackendKind: protocol.BackendKindPi, RuntimeProjectPath: "/workspace/hybrid",
		CreatedAt: now, ExpiresAt: now.Add(promptWatchTTL),
	}
	piWatch.SourceKey = "task:" + piWatch.ID
	if err := server.promptWatchStore.insert(piWatch); err != nil {
		t.Fatal(err)
	}
	if err := server.promptWatchStore.confirm(piWatch.ID); err != nil {
		t.Fatal(err)
	}
	server.schedulePromptWatchReconciliation(created.Device.ID)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if agent.hasTargetSubscription(protocol.RouteTargetOpencode) && agent.hasTargetSubscription(protocol.RouteTargetPi) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("hybrid observers = opencode %v Pi %v", agent.hasTargetSubscription(protocol.RouteTargetOpencode), agent.hasTargetSubscription(protocol.RouteTargetPi))
}

func TestPromptAsyncWatchOrderingConfirmsOnlyOnOK(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	var requestOrder []string
	var promptOK bool
	respond := func(request protocol.Envelope) protocol.Envelope {
		mu.Lock()
		requestOrder = append(requestOrder, request.Path)
		mu.Unlock()
		switch {
		case request.Path == "/event" && request.Method == http.MethodGet:
			return protocol.Envelope{OK: true, Status: http.StatusOK}
		case request.Path == "/session/status":
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_ok":"running"}`)}
		case request.Path == "/session/ses_ok/prompt_async":
			if promptOK {
				return protocol.Envelope{OK: true, Status: http.StatusOK}
			}
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "rejected"}
		default:
			return protocol.Envelope{OK: true, Status: http.StatusOK}
		}
	}
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, respond)
	waitForTunnel(t, server, created.Device.ID)

	promptAsync := func() *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		body := strings.NewReader(`{"method":"POST","path":"/session/ses_ok/prompt_async","projectPath":"/workspace/app"}`)
		request := httptest.NewRequest(http.MethodPost, "/api/devices/"+created.Device.ID+"/opencode", body)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		return recorder
	}

	// A non-OK prompt response fails closed: the unconfirmed watch is cancelled.
	if recorder := promptAsync(); recorder.Code != http.StatusOK {
		t.Fatalf("failed prompt status = %d: %s", recorder.Code, recorder.Body.String())
	}
	watches, err := server.promptWatchStore.confirmed(created.Device.ID)
	if err != nil || len(watches) != 0 {
		t.Fatalf("non-OK prompt left a confirmed watch: %#v err=%v", watches, err)
	}
	var unconfirmed int
	if err := server.promptWatchStore.db.QueryRow("SELECT COUNT(*) FROM prompt_watches WHERE confirmed = 0 AND device_id = ?", created.Device.ID).Scan(&unconfirmed); err != nil || unconfirmed != 0 {
		t.Fatalf("non-OK prompt left an unconfirmed watch: %d err=%v", unconfirmed, err)
	}

	// An OK prompt response confirms the watch.
	mu.Lock()
	promptOK = true
	mu.Unlock()
	if recorder := promptAsync(); recorder.Code != http.StatusOK {
		t.Fatalf("ok prompt status = %d: %s", recorder.Code, recorder.Body.String())
	}
	watches, err = server.promptWatchStore.confirmed(created.Device.ID)
	if err != nil || len(watches) != 1 || !watches[0].Confirmed || watches[0].OpencodeSessionID != "ses_ok" {
		t.Fatalf("ok prompt did not confirm exactly one watch: %#v err=%v", watches, err)
	}

	// Event observation precedes prompt forwarding for the confirmed prompt.
	mu.Lock()
	firstEvent := len(requestOrder) > 0 && requestOrder[0] == "/event"
	mu.Unlock()
	if !firstEvent {
		t.Fatalf("event subscription was not established before prompt forwarding: %#v", requestOrder)
	}
}

func TestIdleEventCompletesWatchIdempotentlyAndIsolatesUsers(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := newTestCloudServer(t, config)
	stopDispatcherForTest(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	created := createDeviceForTest(t, server, adminCookie, "macbook")
	shareDeviceForTest(t, server, adminCookie, created.Device.ID, member.ID, resourceRoleOperator)

	// Each user owns a distinct push subscription for this device's session.
	if err := server.upsertWebPushSubscription(admin.ID, adminCookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	memberRequest := validPushSubscriptionRequest()
	memberRequest.Endpoint = "https://push.example.com/sub/member"
	if err := server.upsertWebPushSubscription(member.ID, memberCookie.Value, memberRequest); err != nil {
		t.Fatal(err)
	}

	adminWatch := insertWatchForTest(t, server, admin.ID, adminCookie.Value, created.Device.ID, "ses_shared", true)
	memberWatch := insertWatchForTest(t, server, member.ID, memberCookie.Value, created.Device.ID, "ses_shared", true)

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	agent := runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, nil)
	waitForTunnel(t, server, created.Device.ID)

	// Establish the Cloud-owned per-device observer so the live idle event is seen.
	tunnel := server.tunnels.get(created.Device.ID)
	ensureCtx, ensureCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer ensureCancel()
	if err := server.promptWatchCoordinator.ensureDevice(ensureCtx, created.Device.ID, tunnel); err != nil {
		t.Fatalf("ensure observer: %v", err)
	}
	waitForCondition(t, func() bool { return agent.hasEventSubscription() })
	if err := agent.sendIdleEvent("ses_shared"); err != nil {
		t.Fatal(err)
	}

	// Both watches complete; each user gets exactly one notification and an
	// outbox item for their own subscription.
	waitForCondition(t, func() bool {
		_, ok1, _ := server.promptWatchStore.findByID(adminWatch.ID)
		_, ok2, _ := server.promptWatchStore.findByID(memberWatch.ID)
		return !ok1 && !ok2
	})
	if count := watchNotificationCount(t, server, admin.ID, "task:"+adminWatch.ID); count != 1 {
		t.Fatalf("admin notification count = %d", count)
	}
	if count := watchNotificationCount(t, server, member.ID, "task:"+memberWatch.ID); count != 1 {
		t.Fatalf("member notification count = %d", count)
	}
	if count := watchOutboxCount(t, server, admin.ID, adminWatch.ID); count != 1 {
		t.Fatalf("admin outbox count = %d", count)
	}
	if count := watchOutboxCount(t, server, member.ID, memberWatch.ID); count != 1 {
		t.Fatalf("member outbox count = %d", count)
	}
	var cross int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE user_id = ? AND watch_id = ?", admin.ID, memberWatch.ID).Scan(&cross); err != nil || cross != 0 {
		t.Fatalf("cross-user outbox rows: %d err=%v", cross, err)
	}

	// Idempotency: a duplicate idle event creates no second notification or outbox.
	if err := agent.sendIdleEvent("ses_shared"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	if count := watchNotificationCount(t, server, admin.ID, "task:"+adminWatch.ID); count != 1 {
		t.Fatalf("duplicate idle created extra admin notification, count=%d", count)
	}
	if count := watchOutboxCount(t, server, admin.ID, adminWatch.ID); count != 1 {
		t.Fatalf("duplicate idle created extra admin outbox, count=%d", count)
	}
}

func TestCoordinatorReconcilesConfirmedWatchStatus(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, func(request protocol.Envelope) protocol.Envelope {
		if request.Path == "/session/status" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_rec":"idle"}`)}
		}
		if request.Path == "/event" && request.Method == http.MethodGet {
			return protocol.Envelope{OK: true, Status: http.StatusOK}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	})
	waitForTunnel(t, server, created.Device.ID)

	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_rec", true)
	server.promptWatchCoordinator.reconcileDevice(created.Device.ID, "test-reconnect")

	waitForCondition(t, func() bool {
		_, ok, _ := server.promptWatchStore.findByID(watch.ID)
		return !ok
	})
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("reconcile did not create one notification, count=%d", count)
	}
}

func TestCompleteWatchDeniedAccessRemovesWithoutNotification(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	created := createDeviceForTest(t, server, adminCookie, "macbook")
	device := Device{ID: created.Device.ID, Token: created.Token}

	// The member has no access to the device; a denied completion must not notify.
	watch := insertWatchForTest(t, server, member.ID, memberCookie.Value, device.ID, "ses_denied", true)
	if err := server.upsertWebPushSubscription(member.ID, memberCookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	server.completeMatchingWatches(device.ID, "ses_denied", "test-denied")
	_, ok, err := server.promptWatchStore.findByID(watch.ID)
	if err != nil || ok {
		t.Fatalf("denied watch should be removed: ok=%v err=%v", ok, err)
	}
	if count := watchNotificationCount(t, server, member.ID, "task:"+watch.ID); count != 0 {
		t.Fatalf("denied watch created a notification, count=%d", count)
	}
	if count := watchOutboxCount(t, server, member.ID, watch.ID); count != 0 {
		t.Fatalf("denied watch created outbox rows, count=%d", count)
	}
}

func TestNonPromptAsyncRequestCreatesNoWatch(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, nil)
	waitForTunnel(t, server, created.Device.ID)

	recorder := httptest.NewRecorder()
	body := strings.NewReader(`{"method":"GET","path":"/session/ses_no_watch"}`)
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+created.Device.ID+"/opencode", body)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("non-prompt request status = %d", recorder.Code)
	}
	watches, err := server.promptWatchStore.allActive()
	if err != nil || len(watches) != 0 {
		t.Fatalf("non-prompt request created watches: %#v err=%v", watches, err)
	}
}

func TestCompletionSkipsWatchWithInvalidatedSession(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_late", true)
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	// The session is removed but the watch survives (for example a cleanup that
	// could not complete before the task finished).
	if !server.auth.deleteSessionOnly(cookie.Value) {
		t.Fatal("session not deleted")
	}
	server.completeMatchingWatches(created.Device.ID, "ses_late", "test-late")
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); ok {
		t.Fatal("watch with invalidated session was not removed")
	}
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 0 {
		t.Fatalf("invalid-session completion created a notification, count=%d", count)
	}
	if count := watchOutboxCount(t, server, user.ID, watch.ID); count != 0 {
		t.Fatalf("invalid-session completion created outbox rows, count=%d", count)
	}
}

func TestIdleWatchNotificationTitleSemantics(t *testing.T) {
	now := time.Now().UTC()
	watch := promptWatch{
		ID:        "watch_title",
		UserID:    "usr_1",
		DeviceID:  "dev_1",
		ProjectID: "/workspace/app",
		SessionID: "ses_123",
		CreatedAt: now,
		ExpiresAt: now.Add(time.Hour),
	}
	// An untitled watch falls back to the shortened session ID while keeping
	// the established project-basename prefix.
	if title := idleWatchNotificationTitle(watch, ""); title != "app / Session ses_123 is idle" {
		t.Fatalf("untitled fallback title = %q", title)
	}
	// A whitespace-only snapshot is treated as absent and falls back.
	watch.SessionTitle = "  \n  "
	if title := idleWatchNotificationTitle(watch, ""); title != "app / Session ses_123 is idle" {
		t.Fatalf("empty snapshot title = %q", title)
	}
	// The persisted snapshot is preferred over the fallback.
	watch.SessionTitle = "Build checkout flow"
	if title := idleWatchNotificationTitle(watch, ""); title != "app / Build checkout flow is idle" {
		t.Fatalf("snapshot title = %q", title)
	}
	// The latest durable resource title is preferred over the snapshot.
	if title := idleWatchNotificationTitle(watch, "Refactor payment module"); title != "app / Refactor payment module is idle" {
		t.Fatalf("latest title = %q", title)
	}
	// A long session ID falls back to the frontend shortSessionID semantics.
	watch.SessionID = "ses_abcdefghijklmnop"
	watch.SessionTitle = ""
	if title := idleWatchNotificationTitle(watch, ""); title != "app / Session ses_abcd...mnop is idle" {
		t.Fatalf("shortened ID title = %q", title)
	}
	// An empty session ID renders as "unknown".
	watch.SessionID = ""
	if title := idleWatchNotificationTitle(watch, ""); title != "app / Session unknown is idle" {
		t.Fatalf("empty ID title = %q", title)
	}
	// A rooted project path yields no project label: `sessionName is idle`.
	watch.SessionID = "ses_123"
	watch.ProjectID = "/"
	if title := idleWatchNotificationTitle(watch, "Solo task"); title != "Solo task is idle" {
		t.Fatalf("no-project title = %q", title)
	}
	// Nested project paths keep the basename semantics unchanged.
	watch.ProjectID = "/workspace/deep/nested/project"
	if title := idleWatchNotificationTitle(watch, "Nested title"); title != "project / Nested title is idle" {
		t.Fatalf("nested project title = %q", title)
	}
	// Pi keeps its opaque project key for navigation but renders only the
	// sanitized runtime-path basename as the user-facing project label.
	watch.BackendKind = protocol.BackendKindPi
	watch.ProjectID = "pi-project:projmeta_52a05bd42c7f48f2f3a4ed676bb8f2f6"
	watch.RuntimeProjectPath = "/workspace/code-mirror"
	if title := idleWatchNotificationTitle(watch, "Pi task"); title != "code-mirror / Pi task is idle" {
		t.Fatalf("Pi project title = %q", title)
	}
}

func TestIdleTitleSanitizationKeepsUnicodeSingleLineAndBounded(t *testing.T) {
	now := time.Now().UTC()
	build := func(snapshot string) promptWatch {
		return promptWatch{
			ID: "watch_san", UserID: "usr_1", DeviceID: "dev_1", ProjectID: "/workspace/app",
			SessionID: "ses_san", SessionTitle: snapshot, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
		}
	}
	// Both title sources (latest resource and snapshot) must sanitize to a
	// single line, preserve Unicode, stay valid UTF-8 within 200 bytes, and
	// keep the ` is idle` suffix.
	for _, latest := range []string{
		"Fix\n\r\tpayments\x00\x1f",
		"部署 🚀 流水线",
		"修复支付模块 的 超长标题\n续行",
		strings.Repeat("a", 300),
		"100% emoji🎉test",
		strings.Repeat("🚀", 200),
	} {
		assertValidIdleTitle(t, idleWatchNotificationTitle(build(""), latest))
	}
	for _, snapshot := range []string{
		"单行\n快照标题",
		"snapshot\twith\x00controls",
		"🚀🚀🚀🚀🚀",
		strings.Repeat("字", 200),
	} {
		assertValidIdleTitle(t, idleWatchNotificationTitle(build(snapshot), ""))
	}
}

// assertSanitizedLabel asserts the value is valid UTF-8 without any C0/C1
// control or Unicode format characters.
func assertSanitizedLabel(t *testing.T, value string) {
	t.Helper()
	if !utf8.ValidString(value) {
		t.Fatalf("value is not valid UTF-8: %q", value)
	}
	for _, r := range value {
		if unicode.IsControl(r) {
			t.Fatalf("value contains control character %U: %q", r, value)
		}
		if unicode.Is(unicode.Cf, r) {
			t.Fatalf("value contains format control %U: %q", r, value)
		}
	}
}

func assertValidIdleTitle(t *testing.T, title string) {
	t.Helper()
	if len(title) > 200 {
		t.Fatalf("title exceeds 200 bytes: %d", len(title))
	}
	assertSanitizedLabel(t, title)
	if !strings.HasSuffix(title, " is idle") {
		t.Fatalf("title lost the ` is idle` suffix: %q", title)
	}
}

func TestCompletionAccessAndTitleMatrix(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	created := createDeviceForTest(t, server, adminCookie, "macbook")
	other := createDeviceForTest(t, server, adminCookie, "other")
	deviceID := created.Device.ID

	// Seed a project and an authorized session resource on the watched device.
	server.cacheOpencodeMetadata(admin.ID, deviceID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj","worktree":"/workspace/app"}]`)})
	projectID := server.resources.projectMetadataID(deviceID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/workspace/app")

	owner := createUser(t, server, adminCookie, `{"username":"owner","password":"password123","role":"member"}`)
	devViewer := createUser(t, server, adminCookie, `{"username":"devviewer","password":"password123","role":"member"}`)
	projViewer := createUser(t, server, adminCookie, `{"username":"projviewer","password":"password123","role":"member"}`)
	sessViewer := createUser(t, server, adminCookie, `{"username":"sessviewer","password":"password123","role":"member"}`)
	denied := createUser(t, server, adminCookie, `{"username":"denied","password":"password123","role":"member"}`)

	// The session is owned by a member (not the device owner), so every access
	// path below must be carried by the exact resource fields or a grant. It
	// must exist before it can be shared.
	server.resources.upsertSessions(owner.ID, deviceID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_auth","title":"Auth session title","directory":"/workspace/app"}]`))

	shareDeviceForTest(t, server, adminCookie, deviceID, devViewer.ID, resourceRoleViewer)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, projViewer.ID, resourceRoleViewer)
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, "ses_auth", sessViewer.ID, resourceRoleViewer)

	watch := promptWatch{DeviceID: deviceID, SessionID: "ses_auth"}
	assert := func(name string, watch promptWatch, user User, wantAllowed bool, wantTitle string) {
		t.Helper()
		allowed, title := server.completionAccessAndTitle(user, watch)
		if allowed != wantAllowed {
			t.Fatalf("%s: allowed=%v, want %v", name, allowed, wantAllowed)
		}
		if allowed && title != wantTitle {
			t.Fatalf("%s: title=%q, want %q", name, title, wantTitle)
		}
		if !allowed && title != "" {
			t.Fatalf("%s: denied but returned title %q", name, title)
		}
	}

	// Session owner and admin authorize with the session title.
	assert("session-owner", watch, owner, true, "Auth session title")
	assert("admin", watch, admin, true, "Auth session title")
	// Device, project, and session viewer grants authorize with the title.
	assert("device-viewer", watch, devViewer, true, "Auth session title")
	assert("project-viewer", watch, projViewer, true, "Auth session title")
	assert("session-viewer", watch, sessViewer, true, "Auth session title")
	// A member with no grant is denied without a title.
	assert("denied-member", watch, denied, false, "")

	// A resource on a different device is denied even for the device owner and
	// admin, and yields no title.
	assert("wrong-device", promptWatch{DeviceID: other.Device.ID, SessionID: "ses_auth"}, admin, false, "")

	// A missing resource keeps the device-access fallback with an empty latest
	// title.
	assert("missing-resource", promptWatch{DeviceID: deviceID, SessionID: "ses_missing"}, admin, true, "")

	// A metadata upsert replaces the title atomically with the scope: the one
	// fetch supplies both the authorization decision and the title, so the
	// returned title always matches the scope it was authorized against.
	server.resources.upsertSessions(owner.ID, deviceID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_auth","title":"Renamed title","directory":"/workspace/app"}]`))
	assert("after-upsert", watch, owner, true, "Renamed title")
	assert("denied-after-upsert", watch, denied, false, "")

	// A revoked device fails closed even for an admin or the session owner.
	if err := server.devices.revoke(admin, deviceID); err != nil {
		t.Fatal(err)
	}
	assert("revoked-device", watch, owner, false, "")
}

func TestWatchScopeFailsClosedOnSessionLookupError(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")

	// Seed a session so the lookup path resolves on a healthy DB, then break
	// the durable DB so the next lookup fails with a non-ErrNoRows error. The
	// admin would pass the device-access fallback on a healthy DB; a broken
	// lookup must deny instead of falling back.
	server.resources.upsertSessions(user.ID, created.Device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_err","title":"Title","directory":"/workspace/app"}]`))
	if err := server.pushDB.Close(); err != nil {
		t.Fatal(err)
	}
	if allowed, title := server.watchNavigationScope(user, created.Device.ID, "ses_err", "/workspace/app"); allowed || title != "" {
		t.Fatalf("watch scope on lookup error: allowed=%v title=%q", allowed, title)
	}
}

func TestCompletionFailsClosedOnSessionLookupError(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")

	// Seed a session so the lookup path resolves on a healthy DB, then break
	// the durable DB so the next lookup fails with a non-ErrNoRows error. The
	// admin would pass the device-access fallback on a healthy DB; a broken
	// lookup must deny instead of falling back.
	server.resources.upsertSessions(user.ID, created.Device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_err","title":"Title","directory":"/workspace/app"}]`))
	if err := server.pushDB.Close(); err != nil {
		t.Fatal(err)
	}
	watch := promptWatch{DeviceID: created.Device.ID, SessionID: "ses_err"}
	if allowed, title := server.completionAccessAndTitle(user, watch); allowed || title != "" {
		t.Fatalf("completion on lookup error: allowed=%v title=%q", allowed, title)
	}
}

func TestShortSessionIDRuneSafeUnicode(t *testing.T) {
	// ASCII IDs keep the frontend shortSessionID semantics exactly.
	if got := shortSessionID(""); got != "unknown" {
		t.Fatalf("empty id = %q", got)
	}
	if got := shortSessionID("ses_123"); got != "ses_123" {
		t.Fatalf("short id changed = %q", got)
	}
	if got := shortSessionID("ses_abcdefghijklmnop"); got != "ses_abcd...mnop" {
		t.Fatalf("ascii short = %q", got)
	}
	// Unicode IDs truncate by rune, never splitting a multi-byte character.
	long := strings.Repeat("会话", 10)
	runes := []rune(long)
	if got, want := shortSessionID(long), string(runes[:8])+"..."+string(runes[len(runes)-4:]); got != want {
		t.Fatalf("unicode short = %q, want %q", got, want)
	}
	if !utf8.ValidString(shortSessionID(long)) {
		t.Fatalf("unicode short is not valid UTF-8: %q", shortSessionID(long))
	}
	// Four-byte emoji runes stay valid too.
	emoji := strings.Repeat("🚀", 14)
	emojiRunes := []rune(emoji)
	got := shortSessionID(emoji)
	if !utf8.ValidString(got) || got != string(emojiRunes[:8])+"..."+string(emojiRunes[len(emojiRunes)-4:]) {
		t.Fatalf("emoji short = %q", got)
	}
	// The rune-safe fallback renders correctly through the title builder.
	watch := promptWatch{ID: "watch_u", UserID: "usr", DeviceID: "dev", ProjectID: "/workspace/app", SessionID: long}
	title := idleWatchNotificationTitle(watch, "")
	assertValidIdleTitle(t, title)
	if !strings.HasSuffix(title, " is idle") {
		t.Fatalf("unicode fallback title = %q", title)
	}
}

func TestIdleTitleRemovesUnicodeFormatControls(t *testing.T) {
	now := time.Now().UTC()
	watch := promptWatch{ID: "watch_fmt", UserID: "usr", DeviceID: "dev", ProjectID: "/workspace/app", SessionID: "ses_fmt", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}
	for _, source := range []string{
		"Clean task \u202e is idle",      // right-to-left override
		"Clean \u2066task\u2069 is idle", // isolate start/end
		"Clean \u2068task\u2069 is idle", // isolate
		"Clean\u200b task is idle",       // zero-width space
		"Clean \u200ftask is idle",       // right-to-left mark
		"Clean \u2060 task is idle",      // word joiner
		"\ufeffClean task is idle",       // BOM / zero-width no-break space
	} {
		title := idleWatchNotificationTitle(watch, source)
		assertValidIdleTitle(t, title)
		for _, r := range title {
			if unicode.Is(unicode.Cf, r) {
				t.Fatalf("format control %U survived in %q", r, title)
			}
		}
		// No bidi control can visually reorder the suffix.
		if !strings.HasSuffix(title, " is idle") {
			t.Fatalf("suffix lost in %q", title)
		}
	}
	// Normal Unicode content (CJK, emoji, marks) is preserved.
	preserved := idleWatchNotificationTitle(watch, "部署 🚀 流水线 ✅")
	assertValidIdleTitle(t, preserved)
	if !strings.Contains(preserved, "部署 🚀 流水线 ✅") {
		t.Fatalf("normal unicode not preserved: %q", preserved)
	}
}

func TestIdleTitleTruncationTrimsBoundaryWhitespace(t *testing.T) {
	now := time.Now().UTC()
	build := func(project string) promptWatch {
		return promptWatch{ID: "watch_ws", UserID: "usr", DeviceID: "dev", ProjectID: project, SessionID: "ses_ws", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}
	}

	// A session label truncated exactly at a boundary space must not produce a
	// doubled space before the suffix, and the suffix stays intact.
	sessionTitle := idleWatchNotificationTitle(build("/workspace/app"), strings.Repeat("ab ", 40))
	assertValidIdleTitle(t, sessionTitle)
	if strings.Contains(sessionTitle, "  ") {
		t.Fatalf("session truncation produced doubled spaces: %q", sessionTitle)
	}

	// A long project basename truncated at a boundary space must not produce a
	// doubled separator.
	projectTitle := idleWatchNotificationTitle(build("/workspace/"+strings.Repeat("ab ", 40)), "Task title")
	assertValidIdleTitle(t, projectTitle)
	if strings.Contains(projectTitle, "  ") || strings.Contains(projectTitle, "  / ") || strings.Contains(projectTitle, " /  ") {
		t.Fatalf("project truncation produced doubled spaces: %q", projectTitle)
	}

	// An exactly-budgeted snapshot is preserved verbatim.
	exact := strings.Repeat("字", idleSessionLabelMaxBytes/3)
	exactTitle := idleWatchNotificationTitle(build("/workspace/app"), exact)
	assertValidIdleTitle(t, exactTitle)
	if !strings.Contains(exactTitle, exact) {
		t.Fatalf("exact-bound snapshot was truncated: %q", exactTitle)
	}

	// One rune over the budget truncates to exactly the budget.
	overTitle := idleWatchNotificationTitle(build("/workspace/app"), exact+"字")
	assertValidIdleTitle(t, overTitle)
	label := strings.TrimSuffix(strings.TrimPrefix(overTitle, "app / "), " is idle")
	if len(label) > idleSessionLabelMaxBytes {
		t.Fatalf("over-bound label = %d bytes, want <= %d: %q", len(label), idleSessionLabelMaxBytes, label)
	}
}

func TestWatchSnapshotBoundHugeAgentTitle(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, nil)
	waitForTunnel(t, server, created.Device.ID)

	// The Agent-controlled session title is huge, multi-byte, and
	// control-laden. It is seeded with valid JSON (never string
	// interpolation), so the resource must actually hold the full title.
	huge := strings.Repeat("超长🚀标题", 500) + "\n\r\x1f\u202e" + strings.Repeat("x", 5000)
	seededBody, err := json.Marshal([]map[string]any{{"id": "ses_huge", "title": huge, "directory": "/workspace/app"}})
	if err != nil {
		t.Fatal(err)
	}
	server.resources.upsertSessions(user.ID, created.Device.ID, string(protocol.BackendKindOpencode), "/workspace/app", seededBody)
	seeded, err := server.resources.sessionByID("ses_huge")
	if err != nil {
		t.Fatalf("seeded session not readable: %v", err)
	}
	if seeded.Title != huge {
		t.Fatalf("seeded resource lost the huge title: got %d bytes, want %d", len(seeded.Title), len(huge))
	}

	watch, err := server.beginPromptAsyncWatch(ctx, user, cookie.Value, created.Device.ID, protocol.Envelope{
		Method:      http.MethodPost,
		Path:        "/session/ses_huge/prompt_async",
		ProjectPath: "/workspace/app",
	}, server.tunnels.get(created.Device.ID))
	if err != nil {
		t.Fatalf("begin watch: %v", err)
	}
	want := boundedTitleSnapshot(huge)
	if watch.SessionTitle == "" {
		t.Fatal("snapshot unexpectedly empty")
	}
	if watch.SessionTitle != want {
		t.Fatalf("snapshot = %q, want boundedTitleSnapshot(huge) = %q", watch.SessionTitle, want)
	}
	assertBoundedSnapshot(t, watch.SessionTitle)

	// The durable row holds the same bounded, valid-UTF-8 snapshot.
	var stored string
	if err := server.pushDB.QueryRow("SELECT session_title FROM prompt_watches WHERE id = ?", watch.ID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	assertBoundedSnapshot(t, stored)
	if stored != watch.SessionTitle {
		t.Fatalf("stored snapshot = %q, returned snapshot = %q", stored, watch.SessionTitle)
	}
}

func assertBoundedSnapshot(t *testing.T, snapshot string) {
	t.Helper()
	if len(snapshot) > idleSessionLabelMaxBytes {
		t.Fatalf("snapshot exceeds bound: %d > %d", len(snapshot), idleSessionLabelMaxBytes)
	}
	assertSanitizedLabel(t, snapshot)
}

func TestIdleWatchScopeBounds(t *testing.T) {
	if !validPromptWatchScope(strings.Repeat("ses_ok", 40), strings.Repeat("/p", 500)) {
		t.Fatal("bounded scope rejected")
	}
	if validPromptWatchScope(strings.Repeat("ses_x", 200), "/p") {
		t.Fatal("oversized session scope accepted")
	}
	if validPromptWatchScope("ses_ok", strings.Repeat("/p", 2000)) {
		t.Fatal("oversized project scope accepted")
	}
	if validPromptWatchScope("ses_ok", "/p\x00") {
		t.Fatal("project scope with NUL accepted")
	}
}

const testEventEpoch = "epochAAAAAAAAAAAA"

func TestCoordinatorDetectsEventSequenceGap(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	// An active watch keeps recovery unresolved without a tunnel attached.
	insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_gap", true)
	coordinator := server.promptWatchCoordinator
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "5"}})
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "9"}})
	coordinator.mu.Lock()
	_, recovering := coordinator.recovering[created.Device.ID]
	coordinator.mu.Unlock()
	if !recovering {
		t.Fatal("sequence gap did not mark the device for recovery")
	}
}

func TestCoordinatorDetectsEpochRotation(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_rot", true)
	coordinator := server.promptWatchCoordinator
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "5"}})
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: "epochBBBBBBBBBBBBBB", protocol.OpencodeEventSequenceHeader: "1"}})
	coordinator.mu.Lock()
	_, recovering := coordinator.recovering[created.Device.ID]
	coordinator.mu.Unlock()
	if !recovering {
		t.Fatal("epoch rotation did not mark the device for recovery")
	}
}

func TestCoordinatorContiguousEventsDoNotMarkRecovery(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_contig", true)
	coordinator := server.promptWatchCoordinator
	for _, sequence := range []string{"1", "2", "3"} {
		coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: sequence}})
	}
	coordinator.mu.Lock()
	_, recovering := coordinator.recovering[created.Device.ID]
	coordinator.mu.Unlock()
	if recovering {
		t.Fatal("contiguous events marked the device for recovery")
	}
}

func TestCoordinatorPersistsEventCursor(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	created := createDeviceForTest(t, server, cookie, "macbook")
	server.promptWatchCoordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "7"}})
	epoch, sequence, found, err := server.promptWatchStore.cursor(created.Device.ID)
	if err != nil || !found || epoch != testEventEpoch || sequence != 7 {
		t.Fatalf("cursor = %q %d found=%v err=%v", epoch, sequence, found, err)
	}
}

func TestCoordinatorReconcilesAfterEventSequenceGap(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, func(request protocol.Envelope) protocol.Envelope {
		if request.Path == "/session/status" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_gap":"idle"}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	})
	waitForTunnel(t, server, created.Device.ID)
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_gap", true)
	coordinator := server.promptWatchCoordinator
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "3"}})
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "8"}})
	waitForCondition(t, func() bool {
		_, ok, _ := server.promptWatchStore.findByID(watch.ID)
		return !ok
	})
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("sequence-gap reconciliation did not complete the watch, count=%d", count)
	}
}

func TestCoordinatorRecoveryTransientThenSuccess(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	mode := "transient" // transient, running, idle
	respond := func(request protocol.Envelope) protocol.Envelope {
		if request.Path == "/session/status" {
			mu.Lock()
			current := mode
			mu.Unlock()
			switch current {
			case "transient":
				return protocol.Envelope{OK: false, Status: http.StatusServiceUnavailable}
			case "idle":
				return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_rec":"idle"}`)}
			default:
				return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_rec":"running"}`)}
			}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	}
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, respond)
	waitForTunnel(t, server, created.Device.ID)
	coordinator := server.promptWatchCoordinator
	coordinator.recoveryBackoff = time.Millisecond

	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_rec", true)
	coordinator.markDiscontinuity(created.Device.ID)

	// A transient status failure keeps the device in recovery: reconcileDevice
	// must report that reconciliation did not succeed.
	if reconciled, _ := coordinator.reconcileDevice(created.Device.ID, "test-transient"); reconciled {
		t.Fatal("reconcileDevice reported success on a transient status failure")
	}
	coordinator.resolveRecovery(created.Device.ID, false, 0)
	if !coordinator.isRecovering(created.Device.ID) {
		t.Fatal("device left recovery after a transient failure")
	}

	// The recovery ticker retries after the backoff; with a healthy agent the
	// authoritative status read succeeds, the gap resolves, and the still
	// running session's watch stays pending.
	time.Sleep(5 * time.Millisecond)
	mu.Lock()
	mode = "running"
	mu.Unlock()
	coordinator.reconcileRecovering()
	if coordinator.isRecovering(created.Device.ID) {
		t.Fatal("device still in recovery after a successful reconciliation")
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); !ok {
		t.Fatal("running session's watch was completed")
	}

	// When the session becomes idle, reconciliation completes the watch.
	mu.Lock()
	mode = "idle"
	mu.Unlock()
	if reconciled, _ := coordinator.reconcileDevice(created.Device.ID, "test-idle"); !reconciled {
		t.Fatal("reconcileDevice reported failure on idle status")
	}
	waitForCondition(t, func() bool {
		_, ok, _ := server.promptWatchStore.findByID(watch.ID)
		return !ok
	})
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("idle reconciliation created %d notifications", count)
	}
}

func TestCoordinatorDoesNotTrustLiveEventsAcrossUnresolvedGap(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	mode := "transient" // transient, idle
	respond := func(request protocol.Envelope) protocol.Envelope {
		if request.Path == "/session/status" {
			mu.Lock()
			current := mode
			mu.Unlock()
			if current == "transient" {
				return protocol.Envelope{OK: false, Status: http.StatusServiceUnavailable}
			}
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_gap":"idle"}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	}
	agent := runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, respond)
	waitForTunnel(t, server, created.Device.ID)
	coordinator := server.promptWatchCoordinator
	coordinator.recoveryBackoff = time.Millisecond

	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_gap", true)
	// Attach an observer while the agent's status read is failing: the attach
	// reconciliation fails, the device enters recovery, and a live idle event
	// must not complete the watch across the unresolved gap.
	tunnel := server.tunnels.get(created.Device.ID)
	ensureCtx, ensureCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer ensureCancel()
	if err := coordinator.ensureDevice(ensureCtx, created.Device.ID, tunnel); err != nil {
		t.Fatalf("ensure observer: %v", err)
	}
	waitForCondition(t, func() bool { return agent.hasEventSubscription() })
	waitForCondition(t, func() bool { return coordinator.isRecovering(created.Device.ID) })

	if err := agent.sendIdleEvent("ses_gap"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); !ok {
		t.Fatal("live idle event completed a watch across an unresolved gap")
	}
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 0 {
		t.Fatalf("live idle event created %d notifications across a gap", count)
	}

	// Once the authoritative status read succeeds, the recovery ticker resolves
	// the gap and completes the watch.
	mu.Lock()
	mode = "idle"
	mu.Unlock()
	time.Sleep(5 * time.Millisecond)
	coordinator.reconcileRecovering()
	waitForCondition(t, func() bool {
		_, ok, _ := server.promptWatchStore.findByID(watch.ID)
		return !ok
	})
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("authoritative reconciliation created %d notifications", count)
	}
}

func TestCoordinatorIdleEventAcrossStatusBoundaryNotLost(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// The status responder blocks until the test releases it and reports
	// "running" until switched to "idle".
	statusStarted := make(chan struct{}, 4)
	statusGate := make(chan struct{})
	var mu sync.Mutex
	mode := "running"
	respond := func(request protocol.Envelope) protocol.Envelope {
		if request.Path == "/session/status" {
			select {
			case statusStarted <- struct{}{}:
			default:
			}
			<-statusGate
			mu.Lock()
			current := mode
			mu.Unlock()
			if current == "idle" {
				return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_boundary":"idle"}`)}
			}
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_boundary":"running"}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	}
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, respond)
	waitForTunnel(t, server, created.Device.ID)

	coordinator := server.promptWatchCoordinator
	coordinator.recoveryBackoff = time.Millisecond
	// Stop the coordinator's run loop so the reconciliation is driven
	// deterministically by the test instead of racing the ticker and the
	// reconcileNow channel.
	coordinator.stopCoordinator()
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_boundary", true)

	// Enter recovery directly (as markDiscontinuity would) without enqueueing a
	// message the stopped run loop would never process. The zero last-attempt
	// time makes the final reconcileRecovering eligible regardless of backoff.
	coordinator.mu.Lock()
	coordinator.recovering[created.Device.ID] = time.Time{}
	coordinator.recoveryActivity[created.Device.ID] = 0
	coordinator.mu.Unlock()

	// Start the authoritative reconciliation. Its status read blocks on the
	// gate, so the recovery activity generation is captured before the status
	// snapshot is taken.
	reconciled := make(chan struct{})
	go func() {
		ok, generation := coordinator.reconcileDevice(created.Device.ID, "test-boundary")
		coordinator.resolveRecovery(created.Device.ID, ok, generation)
		close(reconciled)
	}()
	<-statusStarted

	// An idle event arrives after the status snapshot began but before the
	// recovery clear. It must be suppressed (the device is recovering) and bump
	// the recovery activity generation so the reconciliation cannot clear
	// recovery without accounting for it.
	idleBody, _ := json.Marshal(map[string]any{"type": "session.idle", "sessionID": "ses_boundary"})
	server.observeIdleEvent(created.Device.ID, protocol.Envelope{
		Headers: map[string]string{
			protocol.OpencodeEventEpochHeader:    testEventEpoch,
			protocol.OpencodeEventSequenceHeader: "1",
		},
		Body: idleBody,
	})

	// The snapshot reports "running" (it was taken before the transition). The
	// reconciliation must not clear recovery: an event arrived across the
	// boundary and must be accounted for by another reconciliation.
	close(statusGate)
	<-reconciled
	if !coordinator.isRecovering(created.Device.ID) {
		t.Fatal("recovery cleared across the status boundary despite an event in flight")
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); !ok {
		t.Fatal("watch was completed from a snapshot that did not reflect the in-flight idle event")
	}
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 0 {
		t.Fatalf("boundary event completed the watch prematurely, notifications = %d", count)
	}

	// The follow-up reconciliation's status read now reports idle, so the
	// suppressed event is accounted for authoritatively and the watch completes.
	mu.Lock()
	mode = "idle"
	mu.Unlock()
	coordinator.reconcileRecovering()
	waitForCondition(t, func() bool {
		_, ok, _ := server.promptWatchStore.findByID(watch.ID)
		return !ok
	})
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("boundary event was lost: notifications = %d", count)
	}
}

func TestCoordinatorSecondDiscontinuityDuringStatusReadPreventsRecoveryClear(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// The status responder blocks until the test releases it and always reports
	// "running", so a reconciliation succeeds without completing the watch.
	statusStarted := make(chan struct{}, 4)
	statusGate := make(chan struct{})
	respond := func(request protocol.Envelope) protocol.Envelope {
		if request.Path == "/session/status" {
			select {
			case statusStarted <- struct{}{}:
			default:
			}
			<-statusGate
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_discont":"running"}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	}
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, respond)
	waitForTunnel(t, server, created.Device.ID)

	coordinator := server.promptWatchCoordinator
	coordinator.recoveryBackoff = time.Millisecond
	// Stop the coordinator's run loop so the reconciliation is driven
	// deterministically by the test instead of racing the ticker and the
	// reconcileNow channel.
	coordinator.stopCoordinator()
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_discont", true)

	// A first sequence gap puts the device into recovery. The recovery activity
	// generation must stay strictly monotonic: a second discontinuity arriving
	// during the reconciliation's status read must not reset it to a value that
	// collides with the already-captured generation (both zero with the old
	// code), which would clear recovery across the new gap.
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "5"}})
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "9"}})
	coordinator.mu.Lock()
	_, first := coordinator.recovering[created.Device.ID]
	coordinator.mu.Unlock()
	if !first {
		t.Fatal("first sequence gap did not mark the device for recovery")
	}

	// Start the reconciliation. Its status read blocks on the gate, so the
	// recovery activity generation is captured before the status snapshot.
	reconciled := make(chan struct{})
	go func() {
		ok, generation := coordinator.reconcileDevice(created.Device.ID, "test-discontinuity")
		coordinator.resolveRecovery(created.Device.ID, ok, generation)
		close(reconciled)
	}()
	<-statusStarted

	// A second discontinuity (epoch rotation) arrives while the status read is
	// in flight. The new gap may hide events the snapshot does not reflect, so
	// recovery must not clear even though this read succeeds.
	coordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: "epochBBBBBBBBBBBBBB", protocol.OpencodeEventSequenceHeader: "1"}})

	close(statusGate)
	<-reconciled
	if !coordinator.isRecovering(created.Device.ID) {
		t.Fatal("recovery cleared across the status boundary despite a second discontinuity in flight")
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); !ok {
		t.Fatal("watch was completed from a snapshot that did not reflect the second discontinuity")
	}

	// Once the second discontinuity is accounted for, a clean reconciliation
	// with no further activity resolves recovery and leaves the watch pending.
	if reconciled, generation := coordinator.reconcileDevice(created.Device.ID, "test-clean"); !reconciled {
		t.Fatal("clean reconciliation reported failure")
	} else {
		coordinator.resolveRecovery(created.Device.ID, reconciled, generation)
	}
	if coordinator.isRecovering(created.Device.ID) {
		t.Fatal("device still in recovery after a clean reconciliation")
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); !ok {
		t.Fatal("running session's watch was completed")
	}
}

func TestDisabledWebPushCompletesWithHistoryButNoOutbox(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	if server.config.WebPushEnabled() {
		t.Fatal("expected a disabled Web Push deployment")
	}
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	// A subscription can still exist (registered while push was enabled, or a
	// leftover); the completion must not enqueue new outbox rows for it.
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_disabled", true)
	if _, err := server.completeWatchAndNotify(watch, "test-disabled"); err != nil {
		t.Fatalf("complete watch: %v", err)
	}
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("disabled completion did not create Cloud history, count=%d", count)
	}
	if count := watchOutboxCount(t, server, user.ID, watch.ID); count != 0 {
		t.Fatalf("disabled completion enqueued %d push outbox rows", count)
	}
	var total int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox").Scan(&total); err != nil || total != 0 {
		t.Fatalf("disabled deployment has %d outbox rows err=%v", total, err)
	}
}

func TestWatchInsertValidatesSession(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	now := time.Now().UTC()
	build := func(token string) promptWatch {
		return promptWatch{
			ID:                randomWatchID(t),
			UserID:            user.ID,
			AuthSessionID:     token,
			DeviceID:          created.Device.ID,
			ProjectID:         "/workspace/app",
			SessionID:         "ses_watch",
			OpencodeSessionID: "ses_watch",
			CreatedAt:         now,
			ExpiresAt:         now.Add(time.Hour),
			SourceKey:         "task:watch_insert",
		}
	}
	// A stale session cannot insert a watch even if the request passed the
	// handler-level check earlier.
	stale := build("stale-token")
	if err := server.insertWatchValidatingSession(stale); err == nil {
		t.Fatal("stale session watch insert succeeded")
	}
	if _, ok, _ := server.promptWatchStore.findByID(stale.ID); ok {
		t.Fatal("stale session watch row exists")
	}
	// The valid session inserts.
	valid := build(cookie.Value)
	if err := server.insertWatchValidatingSession(valid); err != nil {
		t.Fatalf("valid session watch insert failed: %v", err)
	}
}

func TestBeginPromptAsyncWatchSnapshotsAuthorizedSessionTitle(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, nil)
	waitForTunnel(t, server, created.Device.ID)

	// Seed an authorized Cloud session resource with a title on this device.
	server.resources.upsertSessions(user.ID, created.Device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_title","title":"Build checkout flow","directory":"/workspace/app"}]`))

	watch, err := server.beginPromptAsyncWatch(ctx, user, cookie.Value, created.Device.ID, protocol.Envelope{
		Method:      http.MethodPost,
		Path:        "/session/ses_title/prompt_async",
		ProjectPath: "/workspace/app",
	}, server.tunnels.get(created.Device.ID))
	if err != nil {
		t.Fatalf("begin watch: %v", err)
	}
	if watch.SessionTitle != "Build checkout flow" {
		t.Fatalf("snapshot title = %q", watch.SessionTitle)
	}
	// The snapshot is durable and survives a fresh scan of the watch.
	found, ok, err := server.promptWatchStore.findByID(watch.ID)
	if err != nil || !ok {
		t.Fatalf("watch not found: ok=%v err=%v", ok, err)
	}
	if found.SessionTitle != "Build checkout flow" {
		t.Fatalf("durable snapshot = %q", found.SessionTitle)
	}
}

func TestBeginPromptAsyncWatchEmptySnapshotForMissingOrForeignSession(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, nil)
	waitForTunnel(t, server, created.Device.ID)

	// A missing resource: device fallback access allows the watch, but there
	// is no title to snapshot.
	watch, err := server.beginPromptAsyncWatch(ctx, user, cookie.Value, created.Device.ID, protocol.Envelope{
		Method:      http.MethodPost,
		Path:        "/session/ses_missing/prompt_async",
		ProjectPath: "/workspace/app",
	}, server.tunnels.get(created.Device.ID))
	if err != nil {
		t.Fatalf("begin watch (missing resource): %v", err)
	}
	if watch.SessionTitle != "" {
		t.Fatalf("missing resource snapshot = %q, want empty", watch.SessionTitle)
	}
	if err := server.promptWatchStore.deleteUnconfirmed(watch.ID); err != nil {
		t.Fatal(err)
	}

	// A session resource on a different device refuses the watch entirely.
	other := createDeviceForTest(t, server, cookie, "other")
	server.resources.upsertSessions(user.ID, other.Device.ID, string(protocol.BackendKindOpencode), "/workspace/other", []byte(`[{"id":"ses_foreign","title":"Foreign","directory":"/workspace/other"}]`))
	if _, err := server.beginPromptAsyncWatch(ctx, user, cookie.Value, created.Device.ID, protocol.Envelope{
		Method:      http.MethodPost,
		Path:        "/session/ses_foreign/prompt_async",
		ProjectPath: "/workspace/app",
	}, server.tunnels.get(created.Device.ID)); err == nil {
		t.Fatal("watch for a session on a different device was allowed")
	}
}

func TestPromptWatchSessionTitleSurvivesRestart(t *testing.T) {
	// A clean store/reopen pattern: no two live Server coordinators ever share
	// the durable DB at the same time.
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	db, err := openCloudDB(dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	store := newPromptWatchStore(db)
	now := time.Now().UTC()
	watch := promptWatch{
		ID:                randomWatchID(t),
		UserID:            "usr_restart",
		AuthSessionID:     "ses_restart_auth",
		DeviceID:          "dev_restart",
		ProjectID:         "/workspace/app",
		SessionID:         "ses_restart",
		OpencodeSessionID: "ses_restart",
		SessionTitle:      "Build checkout flow",
		CreatedAt:         now,
		ExpiresAt:         now.Add(promptWatchTTL),
		SourceKey:         "task:restart_watch",
	}
	if err := store.insert(watch); err != nil {
		t.Fatal(err)
	}
	if err := store.confirm(watch.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	// Reopen the durable store and confirm the snapshot persisted with the
	// confirmed watch (ADR-0039) and is still selected by the title builder.
	db2, err := openCloudDB(dbPath)
	if err != nil {
		t.Fatalf("reopen db: %v", err)
	}
	defer db2.Close()
	store2 := newPromptWatchStore(db2)
	found, ok, err := store2.findByID(watch.ID)
	if err != nil || !ok {
		t.Fatalf("watch lost on restart: ok=%v err=%v", ok, err)
	}
	if found.SessionTitle != "Build checkout flow" {
		t.Fatalf("snapshot after restart = %q", found.SessionTitle)
	}
	if title := idleWatchNotificationTitle(found, ""); title != "app / Build checkout flow is idle" {
		t.Fatalf("title after restart = %q", title)
	}
}

func readWatchNotification(t *testing.T, server *Server, userID string, sourceKey string) Notification {
	t.Helper()
	notification, found, err := notificationBySourceKeyDB(server.pushDB, userID, sourceKey)
	if err != nil || !found {
		t.Fatalf("notification not found: found=%v err=%v", found, err)
	}
	return notification
}

func readWatchOutboxPayloads(t *testing.T, server *Server, userID string, watchID string) []pushPayload {
	t.Helper()
	rows, err := server.pushDB.Query("SELECT payload_json FROM push_outbox WHERE user_id = ? AND watch_id = ?", userID, watchID)
	if err != nil {
		t.Fatalf("query outbox: %v", err)
	}
	defer rows.Close()
	var payloads []pushPayload
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			t.Fatalf("scan outbox: %v", err)
		}
		var payload pushPayload
		if err := json.Unmarshal([]byte(raw), &payload); err != nil {
			t.Fatalf("decode outbox payload: %v", err)
		}
		payloads = append(payloads, payload)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read outbox: %v", err)
	}
	return payloads
}

// newCompletionTestServer seeds the shared completion-test setup: a
// VAPID-enabled server with a web push subscription for the given user/device.
func newCompletionTestServer(t *testing.T) (*Server, *http.Cookie, User, Device) {
	t.Helper()
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := newTestCloudServer(t, config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	return server, cookie, user, Device{ID: created.Device.ID, Token: created.Token}
}

// assertWatchNotificationClean verifies that completing a watch produced
// exactly one Cloud notification and one durable push payload sharing the
// given title with an empty message/body, and that none of the sentinels leak
// into the notification, the decoded payload, or the raw outbox JSON.
func assertWatchNotificationClean(t *testing.T, server *Server, userID string, watchID string, wantTitle string, sentinels []string) (Notification, pushPayload) {
	t.Helper()
	notification := readWatchNotification(t, server, userID, "task:"+watchID)
	if notification.Title != wantTitle || notification.Message != "" {
		t.Fatalf("notification title/message = %q/%q, want title %q", notification.Title, notification.Message, wantTitle)
	}
	payloads := readWatchOutboxPayloads(t, server, userID, watchID)
	if len(payloads) != 1 {
		t.Fatalf("outbox payload count = %d, want 1", len(payloads))
	}
	if payloads[0].Title != notification.Title || payloads[0].Body != "" {
		t.Fatalf("outbox payload title/body = %q/%q", payloads[0].Title, payloads[0].Body)
	}
	allState := notification.Title + notification.Message + payloads[0].Title + payloads[0].Body
	for _, sentinel := range sentinels {
		if strings.Contains(allState, sentinel) {
			t.Fatalf("sentinel %q leaked into notification history or push payload", sentinel)
		}
	}
	var payloadRaw string
	if err := server.pushDB.QueryRow(`SELECT payload_json FROM push_outbox WHERE user_id = ? AND watch_id = ?`, userID, watchID).Scan(&payloadRaw); err != nil {
		t.Fatal(err)
	}
	for _, sentinel := range sentinels {
		if strings.Contains(payloadRaw, sentinel) {
			t.Fatalf("sentinel %q leaked into push_outbox payload JSON", sentinel)
		}
	}
	return notification, payloads[0]
}

func TestCompletionPrefersLatestResourceTitleOverSnapshot(t *testing.T) {
	server, cookie, user, device := newCompletionTestServer(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_rename","title":"Renamed while running","directory":"/workspace/app"}]`))
	watch := insertWatchWithTitleForTest(t, server, user.ID, cookie.Value, device.ID, "ses_rename", true, "Old snapshot title")

	server.completeMatchingWatches(device.ID, "ses_rename", "test-rename")

	notification := readWatchNotification(t, server, user.ID, "task:"+watch.ID)
	if notification.Title != "app / Renamed while running is idle" {
		t.Fatalf("completion title = %q, want the latest resource title", notification.Title)
	}
}

func TestCompletionFallsBackToSnapshotWhenLatestMissing(t *testing.T) {
	server, cookie, user, device := newCompletionTestServer(t)
	// No session resource exists; only the persisted snapshot is available.
	watch := insertWatchWithTitleForTest(t, server, user.ID, cookie.Value, device.ID, "ses_snap", true, "Snapshot only title")

	server.completeMatchingWatches(device.ID, "ses_snap", "test-snapshot")

	notification := readWatchNotification(t, server, user.ID, "task:"+watch.ID)
	if notification.Title != "app / Snapshot only title is idle" {
		t.Fatalf("completion title = %q, want the persisted snapshot", notification.Title)
	}
}

func TestCompletionFallsBackToShortenedIDWhenUntitled(t *testing.T) {
	server, cookie, user, device := newCompletionTestServer(t)
	// A legacy watch with no snapshot and no session resource falls back to
	// the shortened session ID.
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, device.ID, "ses_abcdefghijklmnop", true)

	server.completeMatchingWatches(device.ID, "ses_abcdefghijklmnop", "test-legacy")

	notification := readWatchNotification(t, server, user.ID, "task:"+watch.ID)
	if notification.Title != "app / Session ses_abcd...mnop is idle" {
		t.Fatalf("legacy completion title = %q, want the shortened ID fallback", notification.Title)
	}
}

func TestIdleNotificationHistoryAndOutboxShareTitleWithEmptyBody(t *testing.T) {
	server, cookie, user, device := newCompletionTestServer(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_cn","title":"修复支付模块的竞态问题","directory":"/workspace/app"}]`))
	watch := insertWatchWithTitleForTest(t, server, user.ID, cookie.Value, device.ID, "ses_cn", true, "旧快照标题")

	server.completeMatchingWatches(device.ID, "ses_cn", "test-cn")

	// Cloud history and the durable push payload author from the same title:
	// they must agree exactly, and the body stays empty.
	notification, payload := assertWatchNotificationClean(t, server, user.ID, watch.ID, "app / 修复支付模块的竞态问题 is idle", nil)
	if payload.NotificationID != notification.ID || payload.SourceKey != notification.SourceKey {
		t.Fatalf("outbox payload identity mismatch: notification=%s/%s payload=%s/%s", notification.ID, notification.SourceKey, payload.NotificationID, payload.SourceKey)
	}
}

func TestIdleNotificationNeverLeaksPromptOrOutputContent(t *testing.T) {
	server, cookie, user, device := newCompletionTestServer(t)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runIdlePushAgent(t, ctx, testServer.URL, device.ID, device.Token, nil)
	waitForTunnel(t, server, device.ID)
	// Stop the coordinator so no async reconciliation races the test's own
	// completion of the watch.
	server.promptWatchCoordinator.stopCoordinator()
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_clean","title":"Clean title","directory":"/workspace/app"}]`))

	// The prompt body is never inspected for the snapshot: only the authorized
	// session-resource title may be persisted.
	const promptSentinel = "SENTINEL_PROMPT_SECRET"
	watch, err := server.beginPromptAsyncWatch(ctx, user, cookie.Value, device.ID, protocol.Envelope{
		Method:      http.MethodPost,
		Path:        "/session/ses_clean/prompt_async",
		ProjectPath: "/workspace/app",
		Body:        []byte(`{"prompt":"` + promptSentinel + `"}`),
	}, server.tunnels.get(device.ID))
	if err != nil {
		t.Fatalf("begin watch: %v", err)
	}
	if watch.SessionTitle != "Clean title" {
		t.Fatalf("watch snapshot = %q", watch.SessionTitle)
	}
	// The persisted watch row holds only the session title, never the prompt.
	var watchRow string
	if err := server.pushDB.QueryRow(`SELECT id || user_id || auth_session_token || device_id || project_id || session_id || opencode_session_id || session_title || source_key FROM prompt_watches WHERE id = ?`, watch.ID).Scan(&watchRow); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(watchRow, promptSentinel) {
		t.Fatal("prompt content leaked into prompt_watches")
	}

	server.confirmPromptAsyncWatch(watch, protocol.Envelope{OK: true, Status: http.StatusOK})
	server.completeMatchingWatches(device.ID, "ses_clean", "test-sentinel")

	assertWatchNotificationClean(t, server, user.ID, watch.ID, "app / Clean title is idle", []string{promptSentinel})
}

func TestIdleNotificationNeverLeaksAgentOutputOrStatusContent(t *testing.T) {
	server, cookie, user, device := newCompletionTestServer(t)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	const promptSentinel = "SENTINEL_PROMPT_SECRET"
	const messageSentinel = "SENTINEL_MESSAGE_SECRET"
	const outputSentinel = "SENTINEL_OUTPUT_SECRET"
	const statusSentinel = "SENTINEL_STATUS_SECRET"

	// The prompt and its body are forwarded to the Agent; the Agent's prompt
	// response and the authoritative status response are processed by Cloud.
	// None of that content may ever leak into notification state.
	runIdlePushAgent(t, ctx, testServer.URL, device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		switch {
		case request.Path == "/session/status":
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ses_clean":"idle","sentinel":"` + statusSentinel + `"}`)}
		case request.Path == "/session/ses_clean/prompt_async":
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"output":"` + outputSentinel + `"}`)}
		default:
			return protocol.Envelope{OK: true, Status: http.StatusOK}
		}
	})
	waitForTunnel(t, server, device.ID)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_clean","title":"Clean title","directory":"/workspace/app"}]`))

	recorder := httptest.NewRecorder()
	requestBody := strings.NewReader(`{"method":"POST","path":"/session/ses_clean/prompt_async","projectPath":"/workspace/app","body":{"prompt":"` + promptSentinel + `","message":"` + messageSentinel + `"}}`)
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", requestBody)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("prompt status = %d: %s", recorder.Code, recorder.Body.String())
	}

	// The watch completes via authoritative reconciliation once the Agent
	// reports idle; the durable notification then exposes its watch ID through
	// the task source key.
	var sourceKey string
	waitForCondition(t, func() bool {
		var count int
		if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM notifications WHERE user_id = ? AND source_key LIKE 'task:%'", user.ID).Scan(&count); err != nil || count != 1 {
			return false
		}
		return server.pushDB.QueryRow("SELECT source_key FROM notifications WHERE user_id = ? AND source_key LIKE 'task:%'", user.ID).Scan(&sourceKey) == nil
	})
	watchID := strings.TrimPrefix(sourceKey, "task:")

	assertWatchNotificationClean(t, server, user.ID, watchID, "app / Clean title is idle", []string{promptSentinel, messageSentinel, outputSentinel, statusSentinel})
}

func TestIdleWatchCompletionNeverLogsTitleOrContent(t *testing.T) {
	// Install a captured Cloud logger for the duration of the test and restore
	// the global logger afterwards, so a regression that logs the session title
	// or any prompt/output/status content is caught at runtime.
	core, logs := observer.New(zapcore.DebugLevel)
	original := zap.L()
	zap.ReplaceGlobals(zap.New(core))
	t.Cleanup(func() { zap.ReplaceGlobals(original) })

	server, cookie, user, device := newCompletionTestServer(t)

	const titleSentinel = "SENTINEL_SESSION_TITLE_SECRET"
	const promptSentinel = "SENTINEL_PROMPT_SECRET"
	const outputSentinel = "SENTINEL_OUTPUT_SECRET"
	const statusSentinel = "SENTINEL_STATUS_SECRET"
	sentinels := []string{titleSentinel, promptSentinel, outputSentinel, statusSentinel}

	// The session title is part of the rendered notification, so it is the
	// sharpest check that the completion log ("idle watch completed") never
	// carries user-visible content.
	seededBody, err := json.Marshal([]map[string]any{{"id": "ses_log", "title": titleSentinel, "directory": "/workspace/app"}})
	if err != nil {
		t.Fatal(err)
	}
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", seededBody)
	watch := insertWatchWithTitleForTest(t, server, user.ID, cookie.Value, device.ID, "ses_log", true, titleSentinel)
	server.completeMatchingWatches(device.ID, "ses_log", "test-logs")

	notification := readWatchNotification(t, server, user.ID, "task:"+watch.ID)
	if notification.Title != "app / "+titleSentinel+" is idle" {
		t.Fatalf("notification title = %q", notification.Title)
	}

	// The completion must have logged; then no log entry may carry any sentinel
	// in its message, structured fields/context, or stack.
	completedLogged := false
	for _, entry := range logs.All() {
		if entry.Message == "idle watch completed" {
			completedLogged = true
		}
		serialized := entry.Message + "|" + fmt.Sprintf("%v", entry.ContextMap()) + "|" + entry.Stack
		for _, sentinel := range sentinels {
			if strings.Contains(serialized, sentinel) {
				t.Fatalf("log entry %q leaked %q", entry.Message, sentinel)
			}
		}
	}
	if !completedLogged {
		t.Fatal("no `idle watch completed` log entry was captured")
	}
}

// TestWatchCompletionTargetsEverySubscription pins ADR-0084: an idle completion
// for a watch created in one session enqueues one pending row for every
// subscription of the user, not only the initiating session's. Each row carries
// its own subscription's auth session token so delivery revalidates that
// session, and the durable notification stays single.
func TestWatchCompletionTargetsEverySubscription(t *testing.T) {
	config := vapidConfig(t)
	server := newTestCloudServer(t, config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	initiating := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/initiating")
	otherCookie := loginWithCredentials(t, server, "admin", "secret", http.StatusOK)
	other := seedDispatchedSubscription(t, server, user, otherCookie.Value, "https://push.example.com/sub/other")
	if initiating.AuthSessionID == other.AuthSessionID {
		t.Fatal("test requires two distinct sessions")
	}

	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_fanout", true)
	if _, err := server.completeWatchAndNotify(watch, "test-fanout"); err != nil {
		t.Fatalf("complete watch: %v", err)
	}
	if count := watchNotificationCount(t, server, user.ID, watch.SourceKey); count != 1 {
		t.Fatalf("notifications = %d, want 1", count)
	}
	if count := watchOutboxCount(t, server, user.ID, watch.ID); count != 2 {
		t.Fatalf("outbox rows = %d, want 2", count)
	}

	rows, err := server.pushDB.Query(`SELECT o.subscription_id, o.auth_session_token, s.auth_session_token, o.kind
FROM push_outbox o JOIN web_push_subscriptions s ON s.id = o.subscription_id WHERE o.watch_id = ?`, watch.ID)
	if err != nil {
		t.Fatalf("read outbox rows: %v", err)
	}
	defer rows.Close()
	seen := map[string]bool{}
	for rows.Next() {
		var subscriptionID, rowToken, subscriptionToken, kind string
		if err := rows.Scan(&subscriptionID, &rowToken, &subscriptionToken, &kind); err != nil {
			t.Fatalf("scan outbox row: %v", err)
		}
		if rowToken != subscriptionToken {
			t.Fatalf("row session %q does not match subscription %q", rowToken, subscriptionToken)
		}
		if kind != pushOutboxKindIdle {
			t.Fatalf("row kind = %q, want %q", kind, pushOutboxKindIdle)
		}
		seen[subscriptionID] = true
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate outbox rows: %v", err)
	}
	if !seen[initiating.ID] || !seen[other.ID] {
		t.Fatalf("outbox subscriptions = %#v, want both %s and %s", seen, initiating.ID, other.ID)
	}
}
