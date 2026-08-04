package cloud

import (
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

type idlePushAgent struct {
	conn           *websocket.Conn
	ctx            context.Context
	writeMu        sync.Mutex
	mu             sync.Mutex
	subscriptionID string
	respond        func(protocol.Envelope) protocol.Envelope
}

func runIdlePushAgent(t *testing.T, ctx context.Context, serverURL string, deviceID string, token string, respond func(protocol.Envelope) protocol.Envelope) *idlePushAgent {
	t.Helper()
	address := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(deviceID)
	headers := http.Header{"Authorization": []string{"Bearer " + token}}
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("dial idle push agent: %v", err)
	}
	agent := &idlePushAgent{conn: conn, ctx: ctx, respond: respond}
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
			a.subscriptionID = request.SubscriptionID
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

func randomWatchID(t *testing.T) string {
	t.Helper()
	token, err := randomToken()
	if err != nil {
		t.Fatal(err)
	}
	return "watch_" + token[:16]
}

func insertWatchForTest(t *testing.T, server *Server, userID string, sessionToken string, deviceID string, sessionID string, confirmed bool) promptWatch {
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

func TestNewServerDiscardsUnconfirmedWatchesAndKeepsConfirmed(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	first := NewServer(Config{Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, first)
	user := currentUser(t, first, cookie)
	device := createDeviceForTest(t, first, cookie, "macbook").Device

	confirmed := insertWatchForTest(t, first, user.ID, cookie.Value, device.ID, "ses_confirmed", true)
	insertWatchForTest(t, first, user.ID, cookie.Value, device.ID, "ses_unconfirmed", false)

	// A fresh process on the same durable store discards unconfirmed watches and
	// retains confirmed ones.
	second := NewServer(Config{Username: "admin", Password: "secret", DBPath: dbPath})
	if found, ok, err := second.promptWatchStore.findByID(confirmed.ID); err != nil || !ok || !found.Confirmed {
		t.Fatalf("confirmed watch lost on restart: %+v ok=%v err=%v", found, ok, err)
	}
	var unconfirmed int
	if err := second.promptWatchStore.db.QueryRow("SELECT COUNT(*) FROM prompt_watches WHERE confirmed = 0").Scan(&unconfirmed); err != nil || unconfirmed != 0 {
		t.Fatalf("unconfirmed watches survived restart: %d err=%v", unconfirmed, err)
	}
}

func TestTunnelConnectWithoutWatchesCreatesNoAgentSubscriptions(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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

func TestPromptAsyncWatchOrderingConfirmsOnlyOnOK(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(config)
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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

func TestIdleWatchNotificationTitleAndScopeBounds(t *testing.T) {
	now := time.Now().UTC()
	watch := promptWatch{
		ID:        "watch_bounds",
		UserID:    "usr_1",
		DeviceID:  strings.Repeat("d", 300),
		ProjectID: strings.Repeat("/p", 800),
		SessionID: strings.Repeat("ses_x", 80),
		CreatedAt: now,
		ExpiresAt: now.Add(time.Hour),
	}
	title := idleWatchNotificationTitle(watch)
	if len([]rune(title)) > 200 {
		t.Fatalf("title exceeds 200 runes: %d", len([]rune(title)))
	}
	if strings.Contains(title, "\x00") {
		t.Fatal("title contains NUL")
	}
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	created := createDeviceForTest(t, server, cookie, "macbook")
	server.promptWatchCoordinator.observeEvent(created.Device.ID, protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventEpochHeader: testEventEpoch, protocol.OpencodeEventSequenceHeader: "7"}})
	epoch, sequence, found, err := server.promptWatchStore.cursor(created.Device.ID)
	if err != nil || !found || epoch != testEventEpoch || sequence != 7 {
		t.Fatalf("cursor = %q %d found=%v err=%v", epoch, sequence, found, err)
	}
}

func TestCoordinatorReconcilesAfterEventSequenceGap(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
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
