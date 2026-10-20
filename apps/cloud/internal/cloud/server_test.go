package cloud

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestHealth(t *testing.T) {
	server := NewServer(Config{Addr: ":0"})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/health", nil)

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d", http.StatusOK, recorder.Code)
	}

	var body map[string]any
	if err := json.NewDecoder(recorder.Body).Decode(&body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if body["healthy"] != true {
		t.Fatalf("expected healthy response, got %#v", body)
	}
	if body["buildTime"] == "" {
		t.Fatalf("expected buildTime in health response, got %#v", body)
	}
}

func TestLoginAndMe(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	loginBody := bytes.NewBufferString(`{"username":"admin","password":"secret"}`)
	loginRecorder := httptest.NewRecorder()
	loginRequest := httptest.NewRequest(http.MethodPost, "/api/auth/login", loginBody)

	server.Handler().ServeHTTP(loginRecorder, loginRequest)

	if loginRecorder.Code != http.StatusOK {
		t.Fatalf("expected login status %d, got %d", http.StatusOK, loginRecorder.Code)
	}

	cookies := loginRecorder.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != sessionCookieName {
		t.Fatalf("expected session cookie, got %#v", cookies)
	}

	meRecorder := httptest.NewRecorder()
	meRequest := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	meRequest.AddCookie(cookies[0])

	server.Handler().ServeHTTP(meRecorder, meRequest)

	if meRecorder.Code != http.StatusOK {
		t.Fatalf("expected me status %d, got %d", http.StatusOK, meRecorder.Code)
	}
	var me User
	if err := json.NewDecoder(meRecorder.Body).Decode(&me); err != nil {
		t.Fatalf("decode me: %v", err)
	}
	if me.Username != "admin" || me.Role != "admin" {
		t.Fatalf("unexpected me response %#v", me)
	}
}

func TestAuthDBFailureReturnsServiceUnavailable(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "code-mirror.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	if server.startupErr != nil {
		t.Fatalf("startup error: %v", server.startupErr)
	}
	loginBody := bytes.NewBufferString(`{"username":"admin","password":"secret"}`)
	loginRecorder := httptest.NewRecorder()
	loginRequest := httptest.NewRequest(http.MethodPost, "/api/auth/login", loginBody)

	server.Handler().ServeHTTP(loginRecorder, loginRequest)

	if loginRecorder.Code != http.StatusOK {
		t.Fatalf("expected login status %d, got %d", http.StatusOK, loginRecorder.Code)
	}
	cookies := loginRecorder.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != sessionCookieName {
		t.Fatalf("expected session cookie, got %#v", cookies)
	}
	if err := server.auth.db.Close(); err != nil {
		t.Fatalf("close db: %v", err)
	}

	meRecorder := httptest.NewRecorder()
	meRequest := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	meRequest.AddCookie(cookies[0])

	server.Handler().ServeHTTP(meRecorder, meRequest)

	if meRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected me status %d, got %d", http.StatusServiceUnavailable, meRecorder.Code)
	}
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.NewDecoder(meRecorder.Body).Decode(&body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if body.Error.Code != "auth_unavailable" {
		t.Fatalf("expected auth_unavailable, got %#v", body)
	}
}

func TestInitialAdminUserSeededAndPasswordHashed(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "code-mirror.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	if server.startupErr != nil {
		t.Fatalf("startup error: %v", server.startupErr)
	}

	var username, passwordHash, role string
	if err := server.devices.db.QueryRow("SELECT username, password_hash, role FROM users").Scan(&username, &passwordHash, &role); err != nil {
		t.Fatalf("query user: %v", err)
	}
	if username != "admin" || role != "admin" {
		t.Fatalf("unexpected seeded user %q %q", username, role)
	}
	if passwordHash == "secret" || passwordHash == "" {
		t.Fatalf("expected hashed password, got %q", passwordHash)
	}
}

func TestChangePassword(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/change-password", bytes.NewBufferString(`{"currentPassword":"secret","newPassword":"new-secret"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("expected change password status %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}

	loginWithCredentials(t, server, "admin", "new-secret", http.StatusOK)
	loginWithCredentials(t, server, "admin", "secret", http.StatusUnauthorized)
}

func TestChangePasswordRejectsWrongCurrentPassword(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/change-password", bytes.NewBufferString(`{"currentPassword":"wrong","newPassword":"new-secret"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("expected change password status %d, got %d", http.StatusBadRequest, recorder.Code)
	}
}

func TestLoginSetsSecureCookieForProduction(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", Production: true, PublicURL: "https://code-mirror.example.com"})
	loginRecorder := httptest.NewRecorder()
	loginRequest := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"username":"admin","password":"secret"}`))

	server.Handler().ServeHTTP(loginRecorder, loginRequest)

	cookies := loginRecorder.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].Secure {
		t.Fatalf("expected secure session cookie, got %#v", cookies)
	}
}

func TestMeRequiresAuth(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/me", nil)

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("expected status %d, got %d", http.StatusUnauthorized, recorder.Code)
	}
}

func TestLoginRejectsInvalidCredentials(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"username":"admin","password":"wrong"}`))

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("expected status %d, got %d", http.StatusUnauthorized, recorder.Code)
	}
}

func TestCreateListAndRevokeDevice(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)

	createRecorder := httptest.NewRecorder()
	createRequest := httptest.NewRequest(http.MethodPost, "/api/devices", bytes.NewBufferString(`{"name":"macbook"}`))
	createRequest.AddCookie(cookie)
	server.Handler().ServeHTTP(createRecorder, createRequest)

	if createRecorder.Code != http.StatusCreated {
		t.Fatalf("expected create status %d, got %d", http.StatusCreated, createRecorder.Code)
	}

	var createResponse createDeviceResponse
	if err := json.NewDecoder(createRecorder.Body).Decode(&createResponse); err != nil {
		t.Fatalf("decode create response: %v", err)
	}
	if createResponse.Device.ID == "" || createResponse.Token == "" {
		t.Fatalf("expected device and token, got %#v", createResponse)
	}

	listRecorder := httptest.NewRecorder()
	listRequest := httptest.NewRequest(http.MethodGet, "/api/devices", nil)
	listRequest.AddCookie(cookie)
	server.Handler().ServeHTTP(listRecorder, listRequest)

	if listRecorder.Code != http.StatusOK {
		t.Fatalf("expected list status %d, got %d", http.StatusOK, listRecorder.Code)
	}

	revokeRecorder := httptest.NewRecorder()
	revokeRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+createResponse.Device.ID+"/revoke", nil)
	revokeRequest.AddCookie(cookie)
	server.Handler().ServeHTTP(revokeRecorder, revokeRequest)

	if revokeRecorder.Code != http.StatusOK {
		t.Fatalf("expected revoke status %d, got %d", http.StatusOK, revokeRecorder.Code)
	}
}

func TestDevicesPersistAcrossServerRestart(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "code-mirror.db")
	firstServer := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, firstServer)

	createRecorder := httptest.NewRecorder()
	createRequest := httptest.NewRequest(http.MethodPost, "/api/devices", bytes.NewBufferString(`{"name":"macbook"}`))
	createRequest.AddCookie(cookie)
	firstServer.Handler().ServeHTTP(createRecorder, createRequest)

	if createRecorder.Code != http.StatusCreated {
		t.Fatalf("expected create status %d, got %d", http.StatusCreated, createRecorder.Code)
	}

	secondServer := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	secondCookie := login(t, secondServer)
	listRecorder := httptest.NewRecorder()
	listRequest := httptest.NewRequest(http.MethodGet, "/api/devices", nil)
	listRequest.AddCookie(secondCookie)
	secondServer.Handler().ServeHTTP(listRecorder, listRequest)

	if listRecorder.Code != http.StatusOK {
		t.Fatalf("expected list status %d, got %d", http.StatusOK, listRecorder.Code)
	}

	var response struct {
		Devices []Device `json:"devices"`
	}
	if err := json.NewDecoder(listRecorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode list response: %v", err)
	}
	if len(response.Devices) != 1 || response.Devices[0].Name != "macbook" {
		t.Fatalf("expected persisted device, got %#v", response.Devices)
	}
}

func TestDevicesAreScopedToOwner(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)

	memberDeviceID := createDeviceForTest(t, server, memberCookie, "alice-mac").Device.ID
	adminDeviceID := createDeviceForTest(t, server, adminCookie, "admin-mac").Device.ID

	memberDevices := listDevicesForTest(t, server, memberCookie)
	if len(memberDevices) != 1 || memberDevices[0].ID != memberDeviceID || memberDevices[0].OwnerUserID != member.ID {
		t.Fatalf("expected member to see only owned device, got %#v", memberDevices)
	}
	adminDevices := listDevicesForTest(t, server, adminCookie)
	if len(adminDevices) != 2 {
		t.Fatalf("expected admin to see all devices, got %#v", adminDevices)
	}

	revokeRecorder := httptest.NewRecorder()
	revokeRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+adminDeviceID+"/revoke", nil)
	revokeRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(revokeRecorder, revokeRequest)
	if revokeRecorder.Code != http.StatusNotFound {
		t.Fatalf("expected member revoke of admin device to be hidden, got %d", revokeRecorder.Code)
	}
}

func TestResourceProjectAndSessionListingShowsAccessRoles(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	projectUser := createUser(t, server, adminCookie, `{"username":"projectuser","password":"password123","role":"member"}`)
	projectCookie := loginWithCredentials(t, server, "projectuser", "password123", http.StatusOK)
	sessionUser := createUser(t, server, adminCookie, `{"username":"sessionuser","password":"password123","role":"member"}`)
	sessionCookie := loginWithCredentials(t, server, "sessionuser", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	projectID := projectMetadataIDWithSecret(device.ID, projectDir, "code-mirror-default-resource-secret")
	sessionID := "ses_resource_1"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_resource_1","title":"Resource Work","directory":"/workspace/app"}]`)})

	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, projectUser.ID, resourceRoleViewer)
	projects := listResourceProjectsForTest(t, server, projectCookie)
	if len(projects) != 1 || projects[0].ID != projectID || projects[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected project viewer role, got %#v", projects)
	}
	sessions := listResourceSessionsForTest(t, server, projectCookie)
	if len(sessions) != 1 || sessions[0].ID != sessionID || sessions[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected inherited session viewer role, got %#v", sessions)
	}

	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, projectUser.ID, resourceRoleOperator)
	sessions = listResourceSessionsForTest(t, server, projectCookie)
	if len(sessions) != 1 || sessions[0].AccessRole != resourceRoleOperator {
		t.Fatalf("expected inherited session operator role, got %#v", sessions)
	}

	shareResourceForTest(t, server, adminCookie, resourceTypeSession, sessionID, sessionUser.ID, resourceRoleViewer)
	if projects := listResourceProjectsForTest(t, server, sessionCookie); len(projects) != 1 || projects[0].ID != projectID || projects[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected session-only user to see parent project, got %#v", projects)
	}
	sessions = listResourceSessionsForTest(t, server, sessionCookie)
	if len(sessions) != 1 || sessions[0].ID != sessionID || sessions[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected direct session viewer role, got %#v", sessions)
	}
}

func TestResourceProjectsIncludeAndSortByLastSessionAt(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[
		{"id":"proj_old","worktree":"/workspace/old","vcs":"git"},
		{"id":"proj_new","worktree":"/workspace/new","vcs":"git"}
	]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: "/workspace/old"}, protocol.Envelope{OK: true, Body: []byte(`[
		{"id":"ses_old","title":"Old","directory":"/workspace/old","updatedAt":"2026-06-17T00:00:00Z"}
	]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: "/workspace/new"}, protocol.Envelope{OK: true, Body: []byte(`[
		{"id":"ses_new","title":"New","directory":"/workspace/new","updatedAt":"2026-06-18T00:00:00Z"}
	]`)})

	projects := listResourceProjectsForTest(t, server, adminCookie)
	if len(projects) < 2 {
		t.Fatalf("expected projects, got %#v", projects)
	}
	if projects[0].LastSessionAt == nil || projects[1].LastSessionAt == nil || !projects[0].LastSessionAt.After(*projects[1].LastSessionAt) {
		t.Fatalf("expected projects sorted by last session time, got %#v", projects[:2])
	}
	if projects[0].LastSessionAt == nil || projects[0].LastSessionAt.Format(time.RFC3339) != "2026-06-18T00:00:00Z" {
		t.Fatalf("expected lastSessionAt from newest session, got %#v", projects[0].LastSessionAt)
	}
}

func TestListMySharesOnlyReturnsResourcesWithGrants(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	sharedProjectID := projectMetadataIDWithSecret(device.ID, projectDir, "code-mirror-default-resource-secret")
	sharedSessionID := "ses_shared_1"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"},{"id":"proj_other","worktree":"/workspace/other","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared_1","title":"Shared","directory":"/workspace/app"},{"id":"ses_private_1","title":"Private","directory":"/workspace/app"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, sharedProjectID, member.ID, resourceRoleViewer)
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, sharedSessionID, member.ID, resourceRoleViewer)

	projects, sessions := listMySharesForTest(t, server, adminCookie)
	if len(projects) != 1 || projects[0].ID != sharedProjectID || projects[0].AccessRole != "owner" {
		t.Fatalf("expected one directly shared owned project, got %#v", projects)
	}
	if len(sessions) != 1 || sessions[0].ID != sharedSessionID || sessions[0].AccessRole != "owner" {
		t.Fatalf("expected one directly shared owned session, got %#v", sessions)
	}
}

// TestPiProjectHiddenFromGenericOpenCodeRoutes verifies that a Pi project
// persisted in opencode_projects by the coding-agent path does not leak into
// the generic OpenCode project list/resolve routes (which would forward it to
// OpenCode), while the dedicated Pi project API remains functional.
func TestUpdateShareRole(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	share := shareResourceForTest(t, server, adminCookie, resourceTypeDevice, device.ID, member.ID, resourceRoleViewer)

	updated := updateShareRoleForTest(t, server, adminCookie, share.ID, resourceRoleOperator, http.StatusOK)
	if updated.Role != resourceRoleOperator || updated.ID != share.ID {
		t.Fatalf("expected updated operator grant, got %#v", updated)
	}
	devices := listDevicesForTest(t, server, memberCookie)
	if len(devices) != 1 || devices[0].AccessRole != resourceRoleOperator {
		t.Fatalf("expected member device role to update, got %#v", devices)
	}

	updateShareRoleForTest(t, server, adminCookie, share.ID, "owner", http.StatusBadRequest)
	updateShareRoleForTest(t, server, memberCookie, share.ID, resourceRoleViewer, http.StatusForbidden)

}

// TestShareMutationSerializesOnDeviceLock verifies that a share mutation blocks
// while the affected device's per-device lock is held, matching the lock
// ordering used by the coding-agent path. Without the per-device lock, a grant
// delete could sneak in between a coding-agent operation releasing the
// per-device lock and acquiring deviceLifecycleMu, revoking authorization after
// the sidecar was already affected.
func TestShareMutationSerializesOnDeviceLock(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	share := shareResourceForTest(t, server, adminCookie, resourceTypeDevice, device.ID, member.ID, resourceRoleViewer)

	// Hold the per-device lock, emulating an in-flight coding-agent operation.
	unlockDevice := server.deviceLocks.lock(device.ID)

	// Attempt the share delete in the background; it must block on the per-device
	// lock instead of racing ahead.
	done := make(chan int, 1)
	go func() {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodDelete, "/api/shares/"+share.ID, nil)
		request.AddCookie(adminCookie)
		server.Handler().ServeHTTP(recorder, request)
		done <- recorder.Code
	}()

	select {
	case <-done:
		unlockDevice()
		t.Fatal("share delete completed while per-device lock was held; it did not serialize")
	case <-time.After(200 * time.Millisecond):
	}

	// Releasing the per-device lock lets the delete proceed.
	unlockDevice()
	select {
	case code := <-done:
		if code != http.StatusOK {
			t.Fatalf("share delete status = %d, want 200", code)
		}
	case <-time.After(time.Second):
		t.Fatal("share delete did not complete after per-device lock release")
	}
}

func updateShareRoleForTest(t *testing.T, server *Server, cookie *http.Cookie, shareID string, role string, expectedStatus int) ResourceGrant {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPatch, "/api/shares/"+shareID, bytes.NewBufferString(`{"role":"`+role+`"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != expectedStatus {
		t.Fatalf("update share status: expected %d, got %d: %s", expectedStatus, recorder.Code, recorder.Body.String())
	}
	if expectedStatus != http.StatusOK {
		return ResourceGrant{}
	}
	var grant ResourceGrant
	if err := json.NewDecoder(recorder.Body).Decode(&grant); err != nil {
		t.Fatalf("decode updated grant: %v", err)
	}
	return grant
}

func TestLoginSessionPersistsAcrossServerRestart(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "code-mirror.db")
	firstServer := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, firstServer)

	secondServer := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	meRecorder := httptest.NewRecorder()
	meRequest := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	meRequest.AddCookie(cookie)
	secondServer.Handler().ServeHTTP(meRecorder, meRequest)

	if meRecorder.Code != http.StatusOK {
		t.Fatalf("expected persisted session status %d, got %d", http.StatusOK, meRecorder.Code)
	}
}

func TestAdminCanCreateListAndUserCanLogin(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)

	user := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	if user.Username != "alice" || user.Role != "member" || user.Disabled {
		t.Fatalf("unexpected created user %#v", user)
	}

	listRecorder := httptest.NewRecorder()
	listRequest := httptest.NewRequest(http.MethodGet, "/api/admin/users", nil)
	listRequest.AddCookie(adminCookie)
	server.Handler().ServeHTTP(listRecorder, listRequest)
	if listRecorder.Code != http.StatusOK {
		t.Fatalf("expected list status %d, got %d", http.StatusOK, listRecorder.Code)
	}
	var response struct {
		Users []User `json:"users"`
	}
	if err := json.NewDecoder(listRecorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode users: %v", err)
	}
	if len(response.Users) != 2 {
		t.Fatalf("expected admin and alice, got %#v", response.Users)
	}

	loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
}

func TestRegisterStartRequiresTurnstileBeforeSendingEmail(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	enableRegistration(t, server)
	mailer := &captureMailer{}
	server.mailer = mailer
	server.turnstile = failingTurnstile{err: errors.New("turnstile verification failed")}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/register/start", bytes.NewBufferString(`{"username":"alice","email":"alice@example.com","password":"password123","turnstileToken":"bad"}`))
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("expected status %d, got %d", http.StatusBadRequest, recorder.Code)
	}
	if mailer.sent {
		t.Fatal("expected email not to be sent when turnstile fails")
	}
}

func TestRegisterStartDisabledByDefault(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	mailer := &captureMailer{}
	server.mailer = mailer
	server.turnstile = passingTurnstile{}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/register/start", bytes.NewBufferString(`{"username":"alice","email":"alice@example.com","password":"password123","turnstileToken":"ok"}`))
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusForbidden {
		t.Fatalf("expected status %d, got %d: %s", http.StatusForbidden, recorder.Code, recorder.Body.String())
	}
	if mailer.sent {
		t.Fatal("expected email not to be sent when registration is disabled")
	}
}

func TestRegisterStartSendsVerificationEmailAfterTurnstile(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	enableRegistration(t, server)
	mailer := &captureMailer{}
	server.mailer = mailer
	server.turnstile = passingTurnstile{}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/register/start", bytes.NewBufferString(`{"username":"alice","email":"Alice@Example.com","password":"password123","turnstileToken":"ok"}`))
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	if !mailer.sent || mailer.email != "alice@example.com" || mailer.code == "" {
		t.Fatalf("expected verification email, got %#v", mailer)
	}
}

func TestRegisterVerifyCreatesMemberAndLogsIn(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	enableRegistration(t, server)
	mailer := &captureMailer{}
	server.mailer = mailer
	server.turnstile = passingTurnstile{}

	startRecorder := httptest.NewRecorder()
	startRequest := httptest.NewRequest(http.MethodPost, "/api/auth/register/start", bytes.NewBufferString(`{"username":"alice","email":"alice@example.com","password":"password123","turnstileToken":"ok"}`))
	server.Handler().ServeHTTP(startRecorder, startRequest)
	if startRecorder.Code != http.StatusOK {
		t.Fatalf("expected start status %d, got %d: %s", http.StatusOK, startRecorder.Code, startRecorder.Body.String())
	}

	verifyRecorder := httptest.NewRecorder()
	verifyRequest := httptest.NewRequest(http.MethodPost, "/api/auth/register/verify", bytes.NewBufferString(`{"email":"alice@example.com","code":"`+mailer.code+`"}`))
	server.Handler().ServeHTTP(verifyRecorder, verifyRequest)
	if verifyRecorder.Code != http.StatusOK {
		t.Fatalf("expected verify status %d, got %d: %s", http.StatusOK, verifyRecorder.Code, verifyRecorder.Body.String())
	}
	cookies := verifyRecorder.Result().Cookies()
	if len(cookies) == 0 || cookies[0].Name != sessionCookieName {
		t.Fatalf("expected session cookie, got %#v", cookies)
	}

	var response struct {
		User User `json:"user"`
	}
	if err := json.NewDecoder(verifyRecorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode verify response: %v", err)
	}
	if response.User.Username != "alice" || response.User.Email != "alice@example.com" || response.User.Role != "member" || !response.User.EmailVerified {
		t.Fatalf("unexpected registered user %#v", response.User)
	}

	loginWithCredentials(t, server, "alice@example.com", "password123", http.StatusOK)
}

func TestRegistrationRequiresInviteAndConsumesOnVerify(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	requireInviteRegistration(t, server)
	mailer := &captureMailer{}
	server.mailer = mailer
	server.turnstile = passingTurnstile{}
	invite, code, err := server.auth.createInvite("usr_admin", createInviteRequest{MaxUses: 1, Note: "test"})
	if err != nil {
		t.Fatalf("create invite: %v", err)
	}

	missingInviteRecorder := httptest.NewRecorder()
	missingInviteRequest := httptest.NewRequest(http.MethodPost, "/api/auth/register/start", bytes.NewBufferString(`{"username":"alice","email":"alice@example.com","password":"password123","turnstileToken":"ok"}`))
	server.Handler().ServeHTTP(missingInviteRecorder, missingInviteRequest)
	if missingInviteRecorder.Code != http.StatusBadRequest {
		t.Fatalf("expected missing invite status %d, got %d: %s", http.StatusBadRequest, missingInviteRecorder.Code, missingInviteRecorder.Body.String())
	}
	if mailer.sent {
		t.Fatal("expected email not to be sent without invite")
	}

	startRecorder := httptest.NewRecorder()
	startRequest := httptest.NewRequest(http.MethodPost, "/api/auth/register/start", bytes.NewBufferString(`{"username":"alice","email":"alice@example.com","password":"password123","turnstileToken":"ok","inviteCode":"`+code+`"}`))
	server.Handler().ServeHTTP(startRecorder, startRequest)
	if startRecorder.Code != http.StatusOK {
		t.Fatalf("expected start status %d, got %d: %s", http.StatusOK, startRecorder.Code, startRecorder.Body.String())
	}
	if !mailer.sent || mailer.code == "" {
		t.Fatalf("expected verification email, got %#v", mailer)
	}

	verifyRecorder := httptest.NewRecorder()
	verifyRequest := httptest.NewRequest(http.MethodPost, "/api/auth/register/verify", bytes.NewBufferString(`{"email":"alice@example.com","code":"`+mailer.code+`"}`))
	server.Handler().ServeHTTP(verifyRecorder, verifyRequest)
	if verifyRecorder.Code != http.StatusOK {
		t.Fatalf("expected verify status %d, got %d: %s", http.StatusOK, verifyRecorder.Code, verifyRecorder.Body.String())
	}
	updatedInvite, err := server.auth.getInvite(invite.ID)
	if err != nil {
		t.Fatalf("get invite: %v", err)
	}
	if updatedInvite.UsedCount != 1 {
		t.Fatalf("expected invite used once, got %#v", updatedInvite)
	}
}

func TestAdminListInvitesReturnsEmptyArray(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/admin/invites", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Invites []RegistrationInvite `json:"invites"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode invites: %v", err)
	}
	if response.Invites == nil {
		t.Fatal("expected invites to be an empty array, got nil")
	}
	if len(response.Invites) != 0 {
		t.Fatalf("expected no invites, got %#v", response.Invites)
	}
}

func TestRegisterVerifyRejectsWrongCode(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	enableRegistration(t, server)
	server.mailer = &captureMailer{}
	server.turnstile = passingTurnstile{}

	startRecorder := httptest.NewRecorder()
	startRequest := httptest.NewRequest(http.MethodPost, "/api/auth/register/start", bytes.NewBufferString(`{"username":"alice","email":"alice@example.com","password":"password123","turnstileToken":"ok"}`))
	server.Handler().ServeHTTP(startRecorder, startRequest)

	verifyRecorder := httptest.NewRecorder()
	verifyRequest := httptest.NewRequest(http.MethodPost, "/api/auth/register/verify", bytes.NewBufferString(`{"email":"alice@example.com","code":"000000"}`))
	server.Handler().ServeHTTP(verifyRecorder, verifyRequest)
	if verifyRecorder.Code != http.StatusBadRequest {
		t.Fatalf("expected verify status %d, got %d", http.StatusBadRequest, verifyRecorder.Code)
	}
	loginWithCredentials(t, server, "alice", "password123", http.StatusUnauthorized)
}

func TestNonAdminCannotUseAdminUsersAPI(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	aliceCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/admin/users", nil)
	request.AddCookie(aliceCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("expected admin API status %d, got %d", http.StatusForbidden, recorder.Code)
	}
}

func TestAdminCanResetUserPasswordAndClearsSessions(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	user := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	aliceCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+user.ID+"/reset-password", bytes.NewBufferString(`{"password":"new-password"}`))
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("expected reset status %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}

	meRecorder := httptest.NewRecorder()
	meRequest := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	meRequest.AddCookie(aliceCookie)
	server.Handler().ServeHTTP(meRecorder, meRequest)
	if meRecorder.Code != http.StatusUnauthorized {
		t.Fatalf("expected old session status %d, got %d", http.StatusUnauthorized, meRecorder.Code)
	}
	loginWithCredentials(t, server, "alice", "password123", http.StatusUnauthorized)
	loginWithCredentials(t, server, "alice", "new-password", http.StatusOK)
}

func TestAdminCanDisableAndEnableUser(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	user := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	aliceCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)

	disabledUser := setUserEnabledForTest(t, server, adminCookie, user.ID, false)
	if !disabledUser.Disabled {
		t.Fatalf("expected disabled user, got %#v", disabledUser)
	}
	loginWithCredentials(t, server, "alice", "password123", http.StatusUnauthorized)

	meRecorder := httptest.NewRecorder()
	meRequest := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	meRequest.AddCookie(aliceCookie)
	server.Handler().ServeHTTP(meRecorder, meRequest)
	if meRecorder.Code != http.StatusUnauthorized {
		t.Fatalf("expected disabled session status %d, got %d", http.StatusUnauthorized, meRecorder.Code)
	}

	enabledUser := setUserEnabledForTest(t, server, adminCookie, user.ID, true)
	if enabledUser.Disabled {
		t.Fatalf("expected enabled user, got %#v", enabledUser)
	}
	loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
}

func TestAdminCannotRemoveDefaultAdmin(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+admin.ID+"/disable", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("expected disable default admin status %d, got %d", http.StatusBadRequest, recorder.Code)
	}

	updateRecorder := httptest.NewRecorder()
	updateRequest := httptest.NewRequest(http.MethodPatch, "/api/admin/users/"+admin.ID, bytes.NewBufferString(`{"role":"member"}`))
	updateRequest.AddCookie(adminCookie)
	server.Handler().ServeHTTP(updateRecorder, updateRequest)
	if updateRecorder.Code != http.StatusBadRequest {
		t.Fatalf("expected demote default admin status %d, got %d", http.StatusBadRequest, updateRecorder.Code)
	}

	renameRecorder := httptest.NewRecorder()
	renameRequest := httptest.NewRequest(http.MethodPatch, "/api/admin/users/"+admin.ID, bytes.NewBufferString(`{"username":"root"}`))
	renameRequest.AddCookie(adminCookie)
	server.Handler().ServeHTTP(renameRecorder, renameRequest)
	if renameRecorder.Code != http.StatusBadRequest {
		t.Fatalf("expected rename default admin status %d, got %d", http.StatusBadRequest, renameRecorder.Code)
	}
}

func TestAdminCanRemoveNonDefaultAdmin(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	nonDefaultAdmin := createUser(t, server, adminCookie, `{"username":"bob","password":"password123","role":"admin"}`)

	demotedUser := updateUserForTest(t, server, adminCookie, nonDefaultAdmin.ID, `{"role":"member"}`)
	if demotedUser.Role != "member" {
		t.Fatalf("expected non-default admin demoted to member, got %#v", demotedUser)
	}

	secondAdmin := createUser(t, server, adminCookie, `{"username":"carol","password":"password123","role":"admin"}`)
	disabledUser := setUserEnabledForTest(t, server, adminCookie, secondAdmin.ID, false)
	if !disabledUser.Disabled {
		t.Fatalf("expected disabled non-default admin, got %#v", disabledUser)
	}
}

func TestAdminUpdateUserDemotionWinsOverProfileOnlyRace(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	target := createUser(t, server, adminCookie, `{"username":"bob","password":"password123","role":"admin"}`)

	// Hook blocks the first updateUser caller (the profile-only PATCH) after it
	// reads the user row but before it writes, so the demotion PATCH can interleave.
	// sync.Once ensures only the first caller blocks; the demotion proceeds.
	readSignal := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	server.auth.updateUserReadHook = func() {
		once.Do(func() {
			close(readSignal)
			<-release
		})
	}

	profileDone := make(chan int, 1)
	go func() {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPatch, "/api/admin/users/"+target.ID, bytes.NewBufferString(`{"username":"bob"}`))
		request.AddCookie(adminCookie)
		server.Handler().ServeHTTP(recorder, request)
		profileDone <- recorder.Code
	}()

	// Wait until the profile-only PATCH has read admin and is blocked pre-write.
	<-readSignal

	demoteDone := make(chan int, 1)
	go func() {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPatch, "/api/admin/users/"+target.ID, bytes.NewBufferString(`{"role":"member"}`))
		request.AddCookie(adminCookie)
		server.Handler().ServeHTTP(recorder, request)
		demoteDone <- recorder.Code
	}()

	// Release the profile PATCH; with the fix it held the lock so demotion waited
	// for it and now overwrites with member. Without the fix the demotion committed
	// member first, then the profile PATCH restored stale admin.
	close(release)

	if code := <-profileDone; code != http.StatusOK {
		t.Fatalf("profile PATCH status: expected %d, got %d", http.StatusOK, code)
	}
	if code := <-demoteDone; code != http.StatusOK {
		t.Fatalf("demotion PATCH status: expected %d, got %d", http.StatusOK, code)
	}

	finalUser, err := server.auth.getUser(target.ID)
	if err != nil {
		t.Fatalf("get user: %v", err)
	}
	if finalUser.Role != "member" {
		t.Fatalf("expected final role member, got %q (profile PATCH restored stale admin after demotion)", finalUser.Role)
	}
}

func login(t *testing.T, server *Server) *http.Cookie {
	t.Helper()

	return loginWithCredentials(t, server, "admin", "secret", http.StatusOK)
}

func enableRegistration(t *testing.T, server *Server) {
	t.Helper()
	if _, err := server.auth.updateRegistrationSettings(updateRegistrationSettingsRequest{Enabled: boolPtr(true)}); err != nil {
		t.Fatalf("enable registration: %v", err)
	}
}

func requireInviteRegistration(t *testing.T, server *Server) {
	t.Helper()
	if _, err := server.auth.updateRegistrationSettings(updateRegistrationSettingsRequest{Enabled: boolPtr(true), RequireInvite: boolPtr(true)}); err != nil {
		t.Fatalf("require invite registration: %v", err)
	}
}

func boolPtr(value bool) *bool {
	return &value
}

func loginWithCredentials(t *testing.T, server *Server, username string, password string, expectedStatus int) *http.Cookie {
	t.Helper()

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"username":"`+username+`","password":"`+password+`"}`))
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != expectedStatus {
		t.Fatalf("login status: expected %d, got %d", expectedStatus, recorder.Code)
	}
	if expectedStatus != http.StatusOK {
		return nil
	}
	return recorder.Result().Cookies()[0]
}

func createUser(t *testing.T, server *Server, cookie *http.Cookie, body string) User {
	t.Helper()

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/admin/users", bytes.NewBufferString(body))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create user status: expected %d, got %d: %s", http.StatusCreated, recorder.Code, recorder.Body.String())
	}
	var user User
	if err := json.NewDecoder(recorder.Body).Decode(&user); err != nil {
		t.Fatalf("decode user: %v", err)
	}
	return user
}

func createDeviceForTest(t *testing.T, server *Server, cookie *http.Cookie, name string) createDeviceResponse {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices", bytes.NewBufferString(`{"name":"`+name+`"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create device status: expected %d, got %d: %s", http.StatusCreated, recorder.Code, recorder.Body.String())
	}
	var response createDeviceResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode create device: %v", err)
	}
	return response
}

func listDevicesForTest(t *testing.T, server *Server, cookie *http.Cookie) []Device {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/devices", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list devices status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Devices []Device `json:"devices"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode devices: %v", err)
	}
	return response.Devices
}

func listResourceProjectsForTest(t *testing.T, server *Server, cookie *http.Cookie) []projectResource {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/projects", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list resource projects status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Projects []projectResource `json:"projects"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode resource projects: %v", err)
	}
	return response.Projects
}

func listResourceSessionsForTest(t *testing.T, server *Server, cookie *http.Cookie) []sessionResource {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/sessions", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list resource sessions status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Sessions []sessionResource `json:"sessions"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode resource sessions: %v", err)
	}
	return response.Sessions
}

func listMySharesForTest(t *testing.T, server *Server, cookie *http.Cookie) ([]projectResource, []sessionResource) {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/shares/mine", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list my shares status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var response struct {
		Projects []projectResource `json:"projects"`
		Sessions []sessionResource `json:"sessions"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode my shares: %v", err)
	}
	return response.Projects, response.Sessions
}

func shareDeviceForTest(t *testing.T, server *Server, cookie *http.Cookie, deviceID string, userID string, role string) ResourceGrant {
	t.Helper()
	return shareResourceForTest(t, server, cookie, resourceTypeDevice, deviceID, userID, role)
}

func shareResourceForTest(t *testing.T, server *Server, cookie *http.Cookie, resourceType string, resourceID string, userID string, role string) ResourceGrant {
	t.Helper()
	body := `{"resourceType":"` + resourceType + `","resourceId":"` + resourceID + `","userId":"` + userID + `","role":"` + role + `"}`
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/shares", bytes.NewBufferString(body))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("share device status: expected %d, got %d: %s", http.StatusCreated, recorder.Code, recorder.Body.String())
	}
	var grant ResourceGrant
	if err := json.NewDecoder(recorder.Body).Decode(&grant); err != nil {
		t.Fatalf("decode grant: %v", err)
	}
	return grant
}

func currentUser(t *testing.T, server *Server, cookie *http.Cookie) User {
	t.Helper()

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("me status: expected %d, got %d", http.StatusOK, recorder.Code)
	}
	var user User
	if err := json.NewDecoder(recorder.Body).Decode(&user); err != nil {
		t.Fatalf("decode me: %v", err)
	}
	return user
}

func updateUserForTest(t *testing.T, server *Server, cookie *http.Cookie, userID string, body string) User {
	t.Helper()

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPatch, "/api/admin/users/"+userID, bytes.NewBufferString(body))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("update user status: expected %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var user User
	if err := json.NewDecoder(recorder.Body).Decode(&user); err != nil {
		t.Fatalf("decode user: %v", err)
	}
	return user
}

func setUserEnabledForTest(t *testing.T, server *Server, cookie *http.Cookie, userID string, enabled bool) User {
	t.Helper()

	action := "disable"
	if enabled {
		action = "enable"
	}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+userID+"/"+action, nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("%s user status: expected %d, got %d: %s", action, http.StatusOK, recorder.Code, recorder.Body.String())
	}
	var user User
	if err := json.NewDecoder(recorder.Body).Decode(&user); err != nil {
		t.Fatalf("decode user: %v", err)
	}
	return user
}

type captureMailer struct {
	sent  bool
	email string
	code  string
}

func (m *captureMailer) SendVerificationCode(email string, code string, ttl time.Duration) error {
	m.sent = true
	m.email = email
	m.code = code
	return nil
}

type passingTurnstile struct{}

func (passingTurnstile) Verify(token string, remoteIP string) error {
	return nil
}

type failingTurnstile struct {
	err error
}

func (v failingTurnstile) Verify(token string, remoteIP string) error {
	return v.err
}

func TestResolveProjectReturnsProjectForAuthorizedUser(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "test-device")

	projectID := projectMetadataIDWithSecret(device.Device.ID, "/home/user/project", "code-mirror-default-resource-secret")
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := server.resources.db.Exec(`
INSERT INTO projects (id, device_id, owner_user_id, directory, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, '/home/user/project', 'test-project', 'git', ?, ?)`,
		projectID, device.Device.ID, admin.ID, now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+projectID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}

	var project projectResource
	if err := json.NewDecoder(recorder.Body).Decode(&project); err != nil {
		t.Fatalf("decode project: %v", err)
	}

	if project.ID != projectID {
		t.Fatalf("expected project ID %s, got %s", projectID, project.ID)
	}
	if project.Directory != "/home/user/project" {
		t.Fatalf("expected directory /home/user/project, got %s", project.Directory)
	}
	if project.DeviceID != device.Device.ID {
		t.Fatalf("expected device ID %s, got %s", device.Device.ID, project.DeviceID)
	}
	if project.AccessRole != "owner" {
		t.Fatalf("expected owner access role, got %s", project.AccessRole)
	}
}

func TestResolveProjectReturns404ForNonexistentProject(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/projects/projmeta_nonexistent", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNotFound {
		t.Fatalf("expected status %d, got %d: %s", http.StatusNotFound, recorder.Code, recorder.Body.String())
	}
}

func TestResolveSessionReturnsSessionForAuthorizedUser(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "test-device")

	projectID := projectMetadataIDWithSecret(device.Device.ID, "/home/user/project", "code-mirror-default-resource-secret")
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := server.resources.db.Exec(`
INSERT INTO projects (id, device_id, owner_user_id, directory, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, '/home/user/project', 'test-project', 'git', ?, ?)`,
		projectID, device.Device.ID, admin.ID, now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}

	sessionID := "ses_abc123"
	_, err = server.resources.db.Exec(`
INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, title, message_count, persisted, active, created_at, modified_at, seen_at)
VALUES (?, ?, ?, ?, 'native_abc123', '/home/user/project', 'Test Session', 0, 0, 1, ?, ?, ?)`,
		sessionID, device.Device.ID, projectID, admin.ID, now, now, now)
	if err != nil {
		t.Fatalf("insert session: %v", err)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/sessions/"+sessionID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d: %s", http.StatusOK, recorder.Code, recorder.Body.String())
	}

	var session sessionResource
	if err := json.NewDecoder(recorder.Body).Decode(&session); err != nil {
		t.Fatalf("decode session: %v", err)
	}

	if session.ID != sessionID {
		t.Fatalf("expected session ID %s, got %s", sessionID, session.ID)
	}
	if session.ProjectID != projectID {
		t.Fatalf("expected project ID %s, got %s", projectID, session.ProjectID)
	}
	if session.Directory != "/home/user/project" {
		t.Fatalf("expected directory /home/user/project, got %s", session.Directory)
	}
	if session.AccessRole != "owner" {
		t.Fatalf("expected owner access role, got %s", session.AccessRole)
	}
}

func TestResolveSessionReturns404ForUnauthorizedUser(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "test-device")

	projectID := projectMetadataIDWithSecret(device.Device.ID, "/home/user/project", "code-mirror-default-resource-secret")
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := server.resources.db.Exec(`
INSERT INTO projects (id, device_id, owner_user_id, directory, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, '/home/user/project', 'test-project', 'git', ?, ?)`,
		projectID, device.Device.ID, admin.ID, now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}

	sessionID := "ses_abc123"
	_, err = server.resources.db.Exec(`
INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, title, message_count, persisted, active, created_at, modified_at, seen_at)
VALUES (?, ?, ?, ?, 'native_abc123', '/home/user/project', 'Test Session', 0, 0, 1, ?, ?, ?)`,
		sessionID, device.Device.ID, projectID, admin.ID, now, now, now)
	if err != nil {
		t.Fatalf("insert session: %v", err)
	}

	createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	aliceCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/sessions/"+sessionID, nil)
	request.AddCookie(aliceCookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNotFound {
		t.Fatalf("expected status %d for unauthorized user, got %d: %s", http.StatusNotFound, recorder.Code, recorder.Body.String())
	}
}

func TestProjectMetadataIDIsStableAndOpaque(t *testing.T) {
	deviceID := "dev_abc123"
	directory := "/home/user/my-project"

	id1 := projectMetadataIDWithSecret(deviceID, directory, "code-mirror-default-resource-secret")
	id2 := projectMetadataIDWithSecret(deviceID, directory, "code-mirror-default-resource-secret")

	if id1 != id2 {
		t.Fatalf("expected same ID for same device+directory, got %s and %s", id1, id2)
	}

	if !strings.HasPrefix(id1, "projmeta_") {
		t.Fatalf("expected ID to start with projmeta_, got %s", id1)
	}

	if strings.Contains(id1, directory) {
		t.Fatalf("ID should not contain raw directory path: %s", id1)
	}

	id3 := projectMetadataIDWithSecret(deviceID, "/home/user/other-project", "code-mirror-default-resource-secret")
	if id1 == id3 {
		t.Fatalf("expected different IDs for different directories")
	}

	idWithDifferentSecret := projectMetadataIDWithSecret(deviceID, directory, "different-secret-key")
	if id1 == idWithDifferentSecret {
		t.Fatalf("expected different IDs for different HMAC secrets")
	}

	rawShaID := "projmeta_" + func() string {
		// Verify HMAC differs from plain SHA-256
		sum := sha256.Sum256([]byte(deviceID + "\x00" + directory))
		return hex.EncodeToString(sum[:16])
	}()
	if id1 == rawShaID {
		t.Fatalf("HMAC ID should differ from plain SHA-256 without key")
	}
}
