package cloud

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

// piNotifyCompletedEvent 构造一条完成事件。
func piNotifyCompletedEvent(cwd, nativeID, actorLease string, live []string) protocol.PiNotifyEvent {
	return protocol.PiNotifyEvent{
		Kind:            protocol.PiNotifyCompleted,
		NativeSessionID: nativeID,
		Cwd:             cwd,
		Epoch:           "epoch_1",
		Sequence:        7,
		ActorLeaseID:    actorLease,
		LiveLeaseIDs:    live,
	}
}

func TestPiNotifyCompletedNotifiesAbsentRelayActor(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	session := insertPiEventSession(t, server, device, admin.ID, "/native/project", "native_1")
	enableServerChan(t, server, cookie)

	// 中继提示记录发起用户（ADR-0099）。
	server.piPromptActors.record(device.ID, session.ID, admin.ID)
	server.handlePiNotifyCompleted(device.ID, piNotifyCompletedEvent(session.Cwd, session.NativeID, "", nil))

	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 {
		t.Fatalf("notifications = %#v", notifications)
	}
	if !strings.HasPrefix(notifications[0].SourceKey, "task:pi-notify:") {
		t.Fatalf("sourceKey = %q", notifications[0].SourceKey)
	}
	if notifications[0].Target == nil || notifications[0].Target.SessionID != session.ID {
		t.Fatalf("target = %#v", notifications[0].Target)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 1 {
		t.Fatalf("outbox rows = %d, want 1", count)
	}
}

func TestPiNotifyCompletedResolvesActorFromLease(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	session := insertPiEventSession(t, server, device, admin.ID, "/native/project", "native_1")
	enableServerChan(t, server, cookie)

	lease := &directLease{leaseID: "lease_1", userID: admin.ID, deviceID: device.ID, active: true, expiresAt: time.Now().Add(time.Hour)}
	if err := server.directLeases.reserve(lease, func(*directLease) {}); err != nil {
		t.Fatal(err)
	}
	// 租约出现在事件的活跃列表里 → 在场：只记录历史，不推送。
	server.handlePiNotifyCompleted(device.ID, piNotifyCompletedEvent(session.Cwd, session.NativeID, "lease_1", []string{"lease_1"}))
	notifications := serverChanNotifications(t, server, admin.ID)
	if len(notifications) != 1 || !strings.HasPrefix(notifications[0].SourceKey, "task:pi-notify:") {
		t.Fatalf("notifications while present = %#v", notifications)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 0 {
		t.Fatalf("outbox rows while present = %d, want 0", count)
	}

	// 租约死亡后重发同一事件：行已存在，完成事件不补推。
	server.handlePiNotifyClientLeft(device.ID, "lease_1")
	server.handlePiNotifyCompleted(device.ID, piNotifyCompletedEvent(session.Cwd, session.NativeID, "lease_1", nil))
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 1 {
		t.Fatalf("notifications after resend = %#v", notifications)
	}
	server.handlePiNotifyCompleted(device.ID, piNotifyCompletedEvent(session.Cwd, session.NativeID, "lease_1", nil))
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 1 {
		t.Fatalf("duplicate notifications = %#v", notifications)
	}
	if count := serverChanOutboxCount(t, server, admin.ID); count != 0 {
		t.Fatalf("outbox rows after resend = %d, want 0", count)
	}
}

func TestPiNotifyCompletedSkipsTerminalRuns(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	session := insertPiEventSession(t, server, device, admin.ID, "/native/project", "native_1")
	enableServerChan(t, server, cookie)

	// 终端发起的运行没有发起者：不产生通知。
	server.handlePiNotifyCompleted(device.ID, piNotifyCompletedEvent(session.Cwd, session.NativeID, "", nil))
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 0 {
		t.Fatalf("notifications for terminal run = %#v", notifications)
	}
}

func TestPiNotifyCompletedPushesLastUsedDevice(t *testing.T) {
	config := vapidConfig(t)
	server := newTestCloudServer(t, config)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	session := insertPiEventSession(t, server, device, admin.ID, "/native/project", "native_1")

	// 两台设备各有一个订阅：一个会话一个订阅。
	oldSub := seedSubscriptionWithKeys(t, server, admin, cookie.Value, "https://push.example.com/sub/old", "p256dh-old-device", "auth-old-device")
	otherCookie := loginWithCredentials(t, server, "admin", "secret", http.StatusOK)
	newSub := seedSubscriptionWithKeys(t, server, admin, otherCookie.Value, "https://push.example.com/sub/new", "p256dh-new-device", "auth-new-device")
	// oldSub 最近有前台活动 → 它是「最后使用的设备」（ADR-0099）。
	if err := server.acknowledgeWebPushActivity(admin.ID, cookie.Value, oldSub.Endpoint); err != nil {
		t.Fatal(err)
	}
	server.piPromptActors.record(device.ID, session.ID, admin.ID)
	server.handlePiNotifyCompleted(device.ID, piNotifyCompletedEvent(session.Cwd, session.NativeID, "", nil))

	var subscriptionID string
	if err := server.pushDB.QueryRow("SELECT subscription_id FROM push_outbox WHERE user_id = ?", admin.ID).Scan(&subscriptionID); err != nil {
		t.Fatalf("outbox row: %v", err)
	}
	if subscriptionID != oldSub.ID {
		t.Fatalf("push subscription = %q, want last-used %q (new sub %q)", subscriptionID, oldSub.ID, newSub.ID)
	}
}

func TestPiNotifyClientLeftRemovesLease(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	lease := &directLease{leaseID: "lease_1", userID: admin.ID, deviceID: device.ID, active: true, expiresAt: time.Now().Add(time.Hour)}
	if err := server.directLeases.reserve(lease, func(*directLease) {}); err != nil {
		t.Fatal(err)
	}
	server.handlePiNotifyClientLeft(device.ID, "lease_1")
	if server.directLeases.get("lease_1") != nil {
		t.Fatal("client_left did not remove the lease")
	}
	// 移除后仍能反查发起用户（近期历史）。
	if userID, deviceID, ok := server.directLeases.userOf("lease_1"); !ok || userID != admin.ID || deviceID != device.ID {
		t.Fatalf("userOf = %q %q %t", userID, deviceID, ok)
	}
	// 其他设备的同名租约不处理。
	other := &directLease{leaseID: "lease_2", userID: admin.ID, deviceID: "dev_other", active: true, expiresAt: time.Now().Add(time.Hour)}
	if err := server.directLeases.reserve(other, func(*directLease) {}); err != nil {
		t.Fatal(err)
	}
	server.handlePiNotifyClientLeft(device.ID, "lease_2")
	if server.directLeases.get("lease_2") == nil {
		t.Fatal("client_left removed a lease of another device")
	}
}

func TestPiNotifyRejectsInvalidEvents(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	session := insertPiEventSession(t, server, device, admin.ID, "/native/project", "native_1")
	enableServerChan(t, server, cookie)
	server.piPromptActors.record(device.ID, session.ID, admin.ID)

	invalid := []string{
		`{"kind":"exploded","nativeSessionId":"native_1","cwd":"/native/project","occurredAt":"2026-01-01T00:00:00Z"}`,
		`{"kind":"completed","nativeSessionId":"native_1","cwd":"/native/project"}`,                                   // 缺 occurredAt
		`{"kind":"client_left","leaseId":"lease_1","nativeSessionId":"native_1","occurredAt":"2026-01-01T00:00:00Z"}`, // client_left 带会话字段
		`{"kind":"completed","nativeSessionId":"","cwd":"/native/project","occurredAt":"2026-01-01T00:00:00Z"}`,
	}
	for _, body := range invalid {
		server.handlePiNotify(device.ID, []byte(body))
	}
	if notifications := serverChanNotifications(t, server, admin.ID); len(notifications) != 0 {
		t.Fatalf("notifications from invalid events = %#v", notifications)
	}
}

func TestPiPresenceRegistryCountsConnections(t *testing.T) {
	registry := newPiPresenceRegistry()
	registry.add("usr_1", "dev_1")
	registry.add("usr_1", "dev_1")
	if registry.remove("usr_1", "dev_1") {
		t.Fatal("remove reached zero while another connection remains")
	}
	if !registry.present("usr_1", "dev_1") {
		t.Fatal("present should be true with one connection left")
	}
	if !registry.remove("usr_1", "dev_1") {
		t.Fatal("remove should report the last disconnect")
	}
	if registry.present("usr_1", "dev_1") {
		t.Fatal("present should be false after the last disconnect")
	}
}
