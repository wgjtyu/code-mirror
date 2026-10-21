package cloud

import (
	"net/http"
	"path/filepath"
	"testing"
	"time"
)

// seedSubscriptionWithKeys 注册一条推送订阅，并允许调用方指定端点和客户端
// 密钥。清理规则依赖这两项，所以测试需要区分不同的设备身份。
func seedSubscriptionWithKeys(t *testing.T, server *Server, user User, sessionToken string, endpoint string, p256dh string, auth string) pushSubscription {
	t.Helper()
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	request.Keys.P256DH = p256dh
	request.Keys.Auth = auth
	if err := server.upsertWebPushSubscription(user.ID, sessionToken, request); err != nil {
		t.Fatalf("upsert subscription: %v", err)
	}
	var id string
	if err := server.pushDB.QueryRow("SELECT id FROM web_push_subscriptions WHERE endpoint = ?", endpoint).Scan(&id); err != nil {
		t.Fatalf("load subscription: %v", err)
	}
	return pushSubscription{ID: id, UserID: user.ID, AuthSessionID: sessionToken, Endpoint: endpoint}
}

func pushCleanupServer(t *testing.T) (*Server, *http.Cookie, User) {
	t.Helper()
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	return server, cookie, user
}

func pushSubscriptionCount(t *testing.T, server *Server, userID string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM web_push_subscriptions WHERE user_id = ?", userID).Scan(&count); err != nil {
		t.Fatalf("count subscriptions: %v", err)
	}
	return count
}

func pushOnlySubscriptionID(t *testing.T, server *Server, userID string) string {
	t.Helper()
	var id string
	if err := server.pushDB.QueryRow("SELECT id FROM web_push_subscriptions WHERE user_id = ?", userID).Scan(&id); err != nil {
		t.Fatalf("load subscription: %v", err)
	}
	return id
}

// TestPushUpsertRemovesSupersededSessionSubscription 验证：同一会话（同一
// 设备）注册新订阅后，同一会话的旧订阅和它的待投递任务被删除。
func TestPushUpsertRemovesSupersededSessionSubscription(t *testing.T) {
	server, cookie, user := pushCleanupServer(t)
	first := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/first", "p256dh-first", "auth-first")
	firstOutbox := insertOutboxEntry(t, server, first, user)

	second := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/second", "p256dh-second", "auth-second")

	if count := pushSubscriptionCount(t, server, user.ID); count != 1 {
		t.Fatalf("subscriptions = %d, expected 1", count)
	}
	if remaining := pushOnlySubscriptionID(t, server, user.ID); remaining != second.ID {
		t.Fatalf("remaining subscription = %s, expected %s", remaining, second.ID)
	}
	var outbox int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", firstOutbox).Scan(&outbox); err != nil {
		t.Fatal(err)
	}
	if outbox != 0 {
		t.Fatalf("superseded outbox row survived, count=%d", outbox)
	}
}

// TestPushUpsertRemovesSupersededClientKeySubscription 验证：同一个浏览器
// 推送注册换了端点后，旧端点的订阅被删除。
func TestPushUpsertRemovesSupersededClientKeySubscription(t *testing.T) {
	server, cookie, user := pushCleanupServer(t)
	first := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/rotated-old", "p256dh-shared", "auth-shared")

	// 同一个浏览器推送注册换了端点：客户端密钥不变。
	rotated := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/rotated-new", "p256dh-shared", "auth-shared")

	if count := pushSubscriptionCount(t, server, user.ID); count != 1 {
		t.Fatalf("subscriptions = %d, expected 1", count)
	}
	if remaining := pushOnlySubscriptionID(t, server, user.ID); remaining != rotated.ID {
		t.Fatalf("remaining subscription = %s, expected %s", remaining, rotated.ID)
	}
	if first.ID == rotated.ID {
		t.Fatal("rotated subscription reused the retired row")
	}
}

// TestPushUpsertKeepsOtherSessionSubscription 验证：另一个会话的订阅不受影响。
func TestPushUpsertKeepsOtherSessionSubscription(t *testing.T) {
	server, cookie, user := pushCleanupServer(t)
	otherCookie := loginWithCredentials(t, server, "admin", "secret", http.StatusOK)

	first := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/session-one", "p256dh-one", "auth-one")
	second := seedSubscriptionWithKeys(t, server, user, otherCookie.Value, "https://push.example.com/sub/session-two", "p256dh-two", "auth-two")

	if count := pushSubscriptionCount(t, server, user.ID); count != 2 {
		t.Fatalf("subscriptions = %d, expected 2", count)
	}
	ids := map[string]bool{}
	rows, err := server.pushDB.Query("SELECT id FROM web_push_subscriptions WHERE user_id = ?", user.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids[id] = true
	}
	if !ids[first.ID] || !ids[second.ID] {
		t.Fatalf("subscriptions = %v, expected both %s and %s", ids, first.ID, second.ID)
	}
}

// TestPushRetentionRemovesOrphanSubscription 验证：绑定的会话行消失后，保留
// 扫描会删除订阅和它的待投递任务。
func TestPushRetentionRemovesOrphanSubscription(t *testing.T) {
	server, cookie, user := pushCleanupServer(t)
	subscription := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/orphan", "p256dh-orphan", "auth-orphan")
	outboxID := insertOutboxEntry(t, server, subscription, user)

	if _, err := server.pushDB.Exec("DELETE FROM auth_sessions WHERE token = ?", cookie.Value); err != nil {
		t.Fatal(err)
	}

	server.runPushRetention()

	if count := pushSubscriptionCount(t, server, user.ID); count != 0 {
		t.Fatalf("orphan subscription survived retention, count=%d", count)
	}
	var outbox int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", outboxID).Scan(&outbox); err != nil {
		t.Fatal(err)
	}
	if outbox != 0 {
		t.Fatalf("orphan outbox row survived retention, count=%d", outbox)
	}
}

// TestPushRetentionRemovesSupersededSubscription 验证：保留扫描会删除同一
// 设备被新订阅取代的旧订阅。
func TestPushRetentionRemovesSupersededSubscription(t *testing.T) {
	server, cookie, user := pushCleanupServer(t)
	first := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/sweep-first", "p256dh-sweep-1", "auth-sweep-1")
	second := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/sweep-second", "p256dh-sweep-2", "auth-sweep-2")

	// 直接写库造出被取代的状态，绕开注册时的清理。
	if _, err := server.pushDB.Exec("UPDATE web_push_subscriptions SET created_at = ? WHERE id = ?", time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano), first.ID); err != nil {
		t.Fatal(err)
	}

	server.runPushRetention()

	if count := pushSubscriptionCount(t, server, user.ID); count != 1 {
		t.Fatalf("superseded subscription survived retention, count=%d", count)
	}
	if remaining := pushOnlySubscriptionID(t, server, user.ID); remaining != second.ID {
		t.Fatalf("remaining subscription = %s, expected %s", remaining, second.ID)
	}
}

// TestPushRetentionKeepsSingleSubscription 验证：只有一条订阅时，保留扫描
// 不会误删它。
func TestPushRetentionKeepsSingleSubscription(t *testing.T) {
	server, cookie, user := pushCleanupServer(t)
	subscription := seedSubscriptionWithKeys(t, server, user, cookie.Value, "https://push.example.com/sub/only", "p256dh-only", "auth-only")

	server.runPushRetention()

	if count := pushSubscriptionCount(t, server, user.ID); count != 1 {
		t.Fatalf("live subscription removed by retention, count=%d", count)
	}
	if remaining := pushOnlySubscriptionID(t, server, user.ID); remaining != subscription.ID {
		t.Fatalf("remaining subscription = %s, expected %s", remaining, subscription.ID)
	}
}
