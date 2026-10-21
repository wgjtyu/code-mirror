package cloud

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// adminInspectServer 建立一个带管理员和成员的 Cloud 服务。
func adminInspectServer(t *testing.T) (*Server, *http.Cookie, User) {
	t.Helper()
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	return server, adminCookie, member
}

// adminInspectRequest 调用后台明细接口并返回响应记录。
func adminInspectRequest(t *testing.T, server *Server, cookie *http.Cookie, path string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, path, nil)
	if cookie != nil {
		request.AddCookie(cookie)
	}
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func TestAdminListsUserPushSubscriptions(t *testing.T) {
	server, adminCookie, member := adminInspectServer(t)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)

	subscription := seedDispatchedSubscription(t, server, member, memberCookie.Value, "https://push.example.com/sub/inspect")
	outboxID := insertOutboxEntry(t, server, subscription, member)

	recorder := adminInspectRequest(t, server, adminCookie, "/api/admin/users/"+member.ID+"/push-subscriptions")
	if recorder.Code != http.StatusOK {
		t.Fatalf("status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Subscriptions []AdminPushSubscription `json:"subscriptions"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode subscriptions: %v", err)
	}
	if len(response.Subscriptions) != 1 {
		t.Fatalf("subscriptions = %d, expected 1", len(response.Subscriptions))
	}
	entry := response.Subscriptions[0]
	if entry.ID != subscription.ID {
		t.Fatalf("subscription id = %q, expected %q", entry.ID, subscription.ID)
	}
	if entry.EndpointPrefix != subscription.EndpointPrefix {
		t.Fatalf("endpoint prefix = %q, expected %q", entry.EndpointPrefix, subscription.EndpointPrefix)
	}
	if entry.PendingOutbox != 1 {
		t.Fatalf("pending outbox = %d, expected 1", entry.PendingOutbox)
	}
	if !entry.SessionValid {
		t.Fatal("session valid = false, expected true")
	}
	if entry.Expired {
		t.Fatal("expired = true, expected false")
	}
	if entry.SessionFingerprint != adminFingerprint(memberCookie.Value) {
		t.Fatalf("session fingerprint = %q, expected %q", entry.SessionFingerprint, adminFingerprint(memberCookie.Value))
	}
	if entry.KeyFingerprint == "" {
		t.Fatal("key fingerprint is empty")
	}

	// 明细接口不能泄露会话令牌、推送端点或订阅密钥。
	body := recorder.Body.String()
	if strings.Contains(body, memberCookie.Value) {
		t.Fatal("response leaked the session token")
	}
	if strings.Contains(body, "https://push.example.com/sub/inspect") {
		t.Fatal("response leaked the full push endpoint")
	}
	if strings.Contains(body, subscription.Endpoint) {
		t.Fatal("response leaked the full push endpoint")
	}
	_ = outboxID
}

func TestAdminListsUserSessions(t *testing.T) {
	server, adminCookie, member := adminInspectServer(t)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	subscription := seedDispatchedSubscription(t, server, member, memberCookie.Value, "https://push.example.com/sub/sessions")

	recorder := adminInspectRequest(t, server, adminCookie, "/api/admin/users/"+member.ID+"/sessions")
	if recorder.Code != http.StatusOK {
		t.Fatalf("status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Sessions []AdminAuthSession `json:"sessions"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode sessions: %v", err)
	}
	if len(response.Sessions) != 1 {
		t.Fatalf("sessions = %d, expected 1", len(response.Sessions))
	}
	entry := response.Sessions[0]
	if entry.Fingerprint != adminFingerprint(memberCookie.Value) {
		t.Fatalf("fingerprint = %q, expected %q", entry.Fingerprint, adminFingerprint(memberCookie.Value))
	}
	if entry.Expired {
		t.Fatal("expired = true, expected false")
	}
	if entry.SubscriptionCount != 1 || len(entry.SubscriptionIDs) != 1 || entry.SubscriptionIDs[0] != subscription.ID {
		t.Fatalf("subscription ids = %v, expected [%s]", entry.SubscriptionIDs, subscription.ID)
	}
	if strings.Contains(recorder.Body.String(), memberCookie.Value) {
		t.Fatal("response leaked the session token")
	}
}

func TestAdminListsExpiredUserSession(t *testing.T) {
	server, adminCookie, member := adminInspectServer(t)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	if _, err := server.pushDB.Exec("UPDATE auth_sessions SET expires_at = ? WHERE token = ?", time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano), memberCookie.Value); err != nil {
		t.Fatal(err)
	}

	recorder := adminInspectRequest(t, server, adminCookie, "/api/admin/users/"+member.ID+"/sessions")
	if recorder.Code != http.StatusOK {
		t.Fatalf("status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Sessions []AdminAuthSession `json:"sessions"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode sessions: %v", err)
	}
	if len(response.Sessions) != 1 || !response.Sessions[0].Expired {
		t.Fatalf("sessions = %#v, expected one expired session", response.Sessions)
	}
}

func TestAdminListsUserDevices(t *testing.T) {
	server, adminCookie, member := adminInspectServer(t)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, memberCookie, "alice-laptop")

	recorder := adminInspectRequest(t, server, adminCookie, "/api/admin/users/"+member.ID+"/devices")
	if recorder.Code != http.StatusOK {
		t.Fatalf("status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Devices []AdminUserDevice `json:"devices"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode devices: %v", err)
	}
	if len(response.Devices) != 1 {
		t.Fatalf("devices = %d, expected 1", len(response.Devices))
	}
	entry := response.Devices[0]
	if entry.ID != device.Device.ID {
		t.Fatalf("device id = %q, expected %q", entry.ID, device.Device.ID)
	}
	if entry.Name != "alice-laptop" {
		t.Fatalf("device name = %q, expected %q", entry.Name, "alice-laptop")
	}
	if entry.AccessRole != "owner" {
		t.Fatalf("access role = %q, expected owner", entry.AccessRole)
	}
	if entry.Revoked {
		t.Fatal("revoked = true, expected false")
	}
}

func TestAdminListsSharedUserDevice(t *testing.T) {
	server, adminCookie, member := adminInspectServer(t)
	adminDevice := createDeviceForTest(t, server, adminCookie, "shared-terminal")
	if _, err := server.resources.createGrant(createShareRequest{
		ResourceType: resourceTypeDevice,
		ResourceID:   adminDevice.Device.ID,
		UserID:       member.ID,
		Role:         resourceRoleViewer,
	}, "usr_admin"); err != nil {
		t.Fatalf("create grant: %v", err)
	}

	recorder := adminInspectRequest(t, server, adminCookie, "/api/admin/users/"+member.ID+"/devices")
	if recorder.Code != http.StatusOK {
		t.Fatalf("status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Devices []AdminUserDevice `json:"devices"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode devices: %v", err)
	}
	if len(response.Devices) != 1 {
		t.Fatalf("devices = %d, expected 1", len(response.Devices))
	}
	if response.Devices[0].ID != adminDevice.Device.ID {
		t.Fatalf("device id = %q, expected %q", response.Devices[0].ID, adminDevice.Device.ID)
	}
	if response.Devices[0].AccessRole != resourceRoleViewer {
		t.Fatalf("access role = %q, expected %q", response.Devices[0].AccessRole, resourceRoleViewer)
	}
}

func TestAdminInspectEndpointsRejectMembers(t *testing.T) {
	server, _, member := adminInspectServer(t)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	for _, path := range []string{
		"/api/admin/users/" + member.ID + "/push-subscriptions",
		"/api/admin/users/" + member.ID + "/sessions",
		"/api/admin/users/" + member.ID + "/devices",
	} {
		recorder := adminInspectRequest(t, server, memberCookie, path)
		if recorder.Code != http.StatusForbidden {
			t.Fatalf("%s status: expected %d, got %d", path, http.StatusForbidden, recorder.Code)
		}
	}
}

func TestAdminInspectEndpointsRejectUnknownUser(t *testing.T) {
	server, adminCookie, _ := adminInspectServer(t)
	for _, path := range []string{
		"/api/admin/users/usr_missing/push-subscriptions",
		"/api/admin/users/usr_missing/sessions",
		"/api/admin/users/usr_missing/devices",
	} {
		recorder := adminInspectRequest(t, server, adminCookie, path)
		if recorder.Code != http.StatusNotFound {
			t.Fatalf("%s status: expected %d, got %d", path, http.StatusNotFound, recorder.Code)
		}
	}
}
