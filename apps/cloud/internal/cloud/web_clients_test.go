package cloud

import (
	"net/http"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

// webClientTestServer 造一个带 VAPID 的 Cloud，并登录管理员。
func webClientTestServer(t *testing.T) (*Server, *http.Cookie, User) {
	t.Helper()
	server := newTestCloudServer(t, vapidConfig(t))
	cookie := login(t, server)
	return server, cookie, currentUser(t, server, cookie)
}

// pushOutboxRows 统计某用户的待投递行数。
func pushOutboxRows(t *testing.T, server *Server, userID string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(1) FROM push_outbox WHERE user_id = ?", userID).Scan(&count); err != nil {
		t.Fatalf("count push outbox: %v", err)
	}
	return count
}

// seedSubscriptionWithClient 造一条带客户端归属的订阅。
func seedSubscriptionWithClient(t *testing.T, server *Server, user User, sessionToken string, endpoint string, p256dh string, auth string, clientID string) pushSubscription {
	t.Helper()
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	request.Keys.P256DH = p256dh
	request.Keys.Auth = auth
	request.ClientID = clientID
	if err := server.upsertWebPushSubscription(user.ID, sessionToken, request); err != nil {
		t.Fatalf("upsert subscription: %v", err)
	}
	var id string
	if err := server.pushDB.QueryRow("SELECT id FROM web_push_subscriptions WHERE endpoint = ?", endpoint).Scan(&id); err != nil {
		t.Fatalf("load subscription: %v", err)
	}
	return pushSubscription{ID: id, UserID: user.ID, AuthSessionID: sessionToken, Endpoint: endpoint, ClientID: clientID}
}

// ageWebClient 把客户端的最近活动时间改到过去，模拟心跳停止。
func ageWebClient(t *testing.T, server *Server, userID string, clientID string) {
	t.Helper()
	past := time.Now().UTC().Add(-2 * time.Hour).Format(time.RFC3339Nano)
	if _, err := server.pushDB.Exec("UPDATE web_clients SET last_seen_at = ? WHERE user_id = ? AND id = ?", past, userID, clientID); err != nil {
		t.Fatalf("age web client: %v", err)
	}
}

func TestWebClientRegistryCountsConnections(t *testing.T) {
	registry := newWebClientRegistry()
	registry.add("user_1", "client_1")
	registry.add("user_1", "client_1")
	if !registry.present("user_1", "client_1") {
		t.Fatal("client should be present with two connections")
	}
	if registry.remove("user_1", "client_1") {
		t.Fatal("removing one of two connections must not report the last one")
	}
	if !registry.present("user_1", "client_1") {
		t.Fatal("client should stay present with one connection")
	}
	if !registry.remove("user_1", "client_1") {
		t.Fatal("removing the last connection should report it")
	}
	if registry.present("user_1", "client_1") {
		t.Fatal("client should be absent after the last connection closed")
	}
}

func TestValidWebClientID(t *testing.T) {
	if validWebClientID("") {
		t.Fatal("empty client id must be rejected")
	}
	if validWebClientID("client-1_A") == false {
		t.Fatal("safe client id must be accepted")
	}
	if validWebClientID("client 1") {
		t.Fatal("client id with a space must be rejected")
	}
	if validWebClientID("client/1") {
		t.Fatal("client id with a slash must be rejected")
	}
}

func TestWebClientConnectionAndActivityRecords(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	server.recordWebClientConnection(admin.ID, cookie.Value, "client_1")

	var lastConnected, lastSeen string
	if err := server.pushDB.QueryRow("SELECT last_connected_at, last_seen_at FROM web_clients WHERE user_id = ? AND id = ?", admin.ID, "client_1").Scan(&lastConnected, &lastSeen); err != nil {
		t.Fatalf("load web client: %v", err)
	}
	if lastConnected == "" || lastSeen == "" {
		t.Fatalf("timestamps = %q, %q", lastConnected, lastSeen)
	}

	// 活动刷新最近活动时间，但不刷新「最后连接」时间。
	ageWebClient(t, server, admin.ID, "client_1")
	server.recordWebClientActivity(admin.ID, cookie.Value, "client_1")
	var refreshedConnected, refreshedSeen string
	if err := server.pushDB.QueryRow("SELECT last_connected_at, last_seen_at FROM web_clients WHERE user_id = ? AND id = ?", admin.ID, "client_1").Scan(&refreshedConnected, &refreshedSeen); err != nil {
		t.Fatalf("reload web client: %v", err)
	}
	if refreshedConnected != lastConnected {
		t.Fatalf("last_connected_at changed by activity: %q -> %q", lastConnected, refreshedConnected)
	}
	if refreshedSeen == lastSeen {
		t.Fatal("last_seen_at must be refreshed by activity")
	}
}

func TestPushSuppressedUsesTargetSubscriptionClient(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	seedSubscriptionWithClient(t, server, admin, cookie.Value, "https://push.example.com/sub/phone", "p256dh-phone", "auth-phone", "client_phone")
	server.recordWebClientConnection(admin.ID, cookie.Value, "client_phone")

	// 目标客户端有连接 → 抑制。
	server.webClients.add(admin.ID, "client_phone")
	if !server.pushSuppressed(admin.ID, "dev_1", nil) {
		t.Fatal("a connected target client must suppress the push")
	}

	// 连接断开但心跳还新鲜 → 宽限窗口内仍然抑制。
	server.webClients.remove(admin.ID, "client_phone")
	if !server.pushSuppressed(admin.ID, "dev_1", nil) {
		t.Fatal("a fresh activity must keep the push suppressed inside the grace window")
	}

	// 心跳停摆 → 不抑制。
	ageWebClient(t, server, admin.ID, "client_phone")
	if server.pushSuppressed(admin.ID, "dev_1", nil) {
		t.Fatal("a stale target client must not suppress the push")
	}
}

func TestPushSuppressedIgnoresUnrelatedClient(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	seedSubscriptionWithClient(t, server, admin, cookie.Value, "https://push.example.com/sub/phone", "p256dh-phone", "auth-phone", "client_phone")
	server.recordWebClientConnection(admin.ID, cookie.Value, "client_phone")
	ageWebClient(t, server, admin.ID, "client_phone")

	// 桌面客户端连着这台 Pi 设备，但它不是推送目标。
	server.webClients.add(admin.ID, "client_desktop")
	defer server.webClients.remove(admin.ID, "client_desktop")
	server.piNotifyPresence.add(admin.ID, "dev_1")
	defer server.piNotifyPresence.remove(admin.ID, "dev_1")

	if server.pushSuppressed(admin.ID, "dev_1", nil) {
		t.Fatal("an unrelated client must not suppress the push to the target")
	}
}

func TestPushSuppressedCountsDirectLeaseAsPresence(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	seedSubscriptionWithClient(t, server, admin, cookie.Value, "https://push.example.com/sub/phone", "p256dh-phone", "auth-phone", "client_phone")
	server.recordWebClientConnection(admin.ID, cookie.Value, "client_phone")
	ageWebClient(t, server, admin.ID, "client_phone")

	// 页面只靠直连数据面活着：账号事件流断了，但租约还在。
	lease := &directLease{leaseID: "lease_1", userID: admin.ID, deviceID: "dev_1", clientID: "client_phone", active: true, expiresAt: time.Now().Add(time.Hour)}
	if err := server.directLeases.reserve(lease, func(*directLease) {}); err != nil {
		t.Fatal(err)
	}
	if !server.pushSuppressed(admin.ID, "dev_1", nil) {
		t.Fatal("an active direct lease must count as presence")
	}
}

func TestPushSuppressedWithoutSubscriptionDoesNotSuppress(t *testing.T) {
	server, _, admin := webClientTestServer(t)
	// 没有订阅就没有推送目标，不抑制。
	if server.pushSuppressed(admin.ID, "dev_1", nil) {
		t.Fatal("without a target subscription the push must not be suppressed")
	}
}

func TestPushSuppressedFallsBackToDevicePresence(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	// 目标订阅没有客户端归属（客户端尚未升级）→ 沿用设备级判定。
	seedSubscriptionWithClient(t, server, admin, cookie.Value, "https://push.example.com/sub/legacy", "p256dh-legacy", "auth-legacy", "")
	server.piNotifyPresence.add(admin.ID, "dev_1")
	defer server.piNotifyPresence.remove(admin.ID, "dev_1")
	if !server.pushSuppressed(admin.ID, "dev_1", nil) {
		t.Fatal("a legacy subscription must fall back to the device presence")
	}
}

func TestPiNotifyApprovalPushesWhenLastClientOffline(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	session := insertPiEventSession(t, server, device, admin.ID, "/native/project", "native_1")
	// 桌面浏览器连着这台设备（设备级在场），手机是推送目标但已离线。
	server.piNotifyPresence.add(admin.ID, device.ID)
	defer server.piNotifyPresence.remove(admin.ID, device.ID)
	seedSubscriptionWithClient(t, server, admin, cookie.Value, "https://push.example.com/sub/phone", "p256dh-phone", "auth-phone", "client_phone")
	server.recordWebClientConnection(admin.ID, cookie.Value, "client_phone")
	ageWebClient(t, server, admin.ID, "client_phone")

	event := protocol.PiNotifyEvent{
		Kind:            protocol.PiNotifyApprovalPending,
		NativeSessionID: session.NativeID,
		Cwd:             session.Cwd,
		ApprovalID:      "pia_1",
	}
	server.handlePiNotifyApproval(device.ID, event)
	if rows := pushOutboxRows(t, server, admin.ID); rows != 1 {
		t.Fatalf("push outbox rows = %d, want 1 (the last connected client is offline)", rows)
	}

	// 手机回到前台（连接恢复）→ 抑制。
	server.webClients.add(admin.ID, "client_phone")
	event.ApprovalID = "pia_2"
	server.handlePiNotifyApproval(device.ID, event)
	if rows := pushOutboxRows(t, server, admin.ID); rows != 1 {
		t.Fatalf("push outbox rows = %d, want 1 (a connected last client suppresses the push)", rows)
	}
}

func TestPushSubscriptionStoresClientID(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	request := validPushSubscriptionRequest()
	request.Endpoint = "https://push.example.com/sub/with-client"
	request.ClientID = "client_phone"
	if err := server.upsertWebPushSubscription(admin.ID, cookie.Value, request); err != nil {
		t.Fatalf("upsert subscription: %v", err)
	}
	var clientID string
	if err := server.pushDB.QueryRow("SELECT COALESCE(client_id, '') FROM web_push_subscriptions WHERE endpoint = ?", request.Endpoint).Scan(&clientID); err != nil {
		t.Fatalf("load subscription: %v", err)
	}
	if clientID != "client_phone" {
		t.Fatalf("client_id = %q, want client_phone", clientID)
	}
}

func TestPushSubscriptionWithoutClientIDStaysUnowned(t *testing.T) {
	server, cookie, admin := webClientTestServer(t)
	request := validPushSubscriptionRequest()
	request.Endpoint = "https://push.example.com/sub/legacy"
	if err := server.upsertWebPushSubscription(admin.ID, cookie.Value, request); err != nil {
		t.Fatalf("upsert subscription: %v", err)
	}
	var clientID string
	if err := server.pushDB.QueryRow("SELECT COALESCE(client_id, '') FROM web_push_subscriptions WHERE endpoint = ?", request.Endpoint).Scan(&clientID); err != nil {
		t.Fatalf("load subscription: %v", err)
	}
	if clientID != "" {
		t.Fatalf("client_id = %q, want empty for a legacy client", clientID)
	}
}
