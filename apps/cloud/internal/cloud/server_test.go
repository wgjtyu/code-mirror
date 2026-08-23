package cloud

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"mime/multipart"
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

func TestSharedDeviceViewerAndOperatorAccess(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device

	if devices := listDevicesForTest(t, server, memberCookie); len(devices) != 0 {
		t.Fatalf("expected member to see no devices before share, got %#v", devices)
	}
	shareDeviceForTest(t, server, adminCookie, device.ID, member.ID, resourceRoleViewer)
	viewerDevices := listDevicesForTest(t, server, memberCookie)
	if len(viewerDevices) != 1 || viewerDevices[0].ID != device.ID {
		t.Fatalf("expected viewer to see shared device, got %#v", viewerDevices)
	}
	if viewerDevices[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected viewer access role, got %#v", viewerDevices[0])
	}

	getRecorder := httptest.NewRecorder()
	getRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"GET","path":"/project"}`))
	getRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(getRecorder, getRequest)
	if getRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected viewer GET to pass access and fail only because agent is offline, got %d", getRecorder.Code)
	}

	postRecorder := httptest.NewRecorder()
	postRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_1/prompt_async"}`))
	postRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(postRecorder, postRequest)
	if postRecorder.Code != http.StatusForbidden {
		t.Fatalf("expected viewer POST to be denied before tunnel, got %d", postRecorder.Code)
	}

	attachmentRecorder := httptest.NewRecorder()
	attachmentBody, attachmentType := attachmentUploadBody(t, "ses_1")
	attachmentRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/attachments", attachmentBody)
	attachmentRequest.Header.Set("Content-Type", attachmentType)
	attachmentRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(attachmentRecorder, attachmentRequest)
	if attachmentRecorder.Code != http.StatusForbidden {
		t.Fatalf("expected viewer attachment upload to be denied before tunnel, got %d", attachmentRecorder.Code)
	}

	shareDeviceForTest(t, server, adminCookie, device.ID, member.ID, resourceRoleOperator)
	operatorRecorder := httptest.NewRecorder()
	operatorRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_1/prompt_async"}`))
	operatorRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(operatorRecorder, operatorRequest)
	if operatorRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected operator POST to pass access and fail only because agent is offline, got %d", operatorRecorder.Code)
	}
	operatorDevices := listDevicesForTest(t, server, memberCookie)
	if len(operatorDevices) != 1 || operatorDevices[0].AccessRole != resourceRoleOperator {
		t.Fatalf("expected operator access role, got %#v", operatorDevices)
	}
}

func attachmentUploadBody(t *testing.T, sessionID string) (*bytes.Buffer, string) {
	t.Helper()
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	if err := writer.WriteField("sessionId", sessionID); err != nil {
		t.Fatalf("write session field: %v", err)
	}
	part, err := writer.CreateFormFile("files", "screenshot.png")
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	if _, err := part.Write([]byte("png-data")); err != nil {
		t.Fatalf("write form file: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}
	return body, writer.FormDataContentType()
}

func TestSharedProjectAndSessionAccess(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")
	sessionID := "ses_project_1"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_project_1","title":"Work","directory":"/workspace/app"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodPost, Path: "/session/ses_project_1/title/regenerate", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`{"id":"ses_project_1","title":"Updated","directory":"/workspace/app"}`)})
	if session, err := server.resources.sessionByID(sessionID); err != nil || session.Title != "Updated" {
		t.Fatalf("expected regenerated title in cache, session=%+v err=%v", session, err)
	}

	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleViewer)
	projectDevices := listDevicesForTest(t, server, memberCookie)
	if len(projectDevices) != 1 || projectDevices[0].ID != device.ID || projectDevices[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected project share to expose limited device, got %#v", projectDevices)
	}
	projectListRecorder := httptest.NewRecorder()
	projectListRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"GET","path":"/session","query":"directory=%2Fworkspace%2Fapp","projectPath":"/workspace/app"}`))
	projectListRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectListRecorder, projectListRequest)
	if projectListRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected project viewer session list to pass access and fail offline, got %d", projectListRecorder.Code)
	}

	projectPostRecorder := httptest.NewRecorder()
	projectPostRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_project_1/prompt_async"}`))
	projectPostRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectPostRecorder, projectPostRequest)
	if projectPostRecorder.Code != http.StatusForbidden {
		t.Fatalf("expected project viewer POST to require operator, got %d", projectPostRecorder.Code)
	}
	projectTitleViewerRecorder := httptest.NewRecorder()
	projectTitleViewerRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_project_1/title/regenerate","projectPath":"/workspace/app"}`))
	projectTitleViewerRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectTitleViewerRecorder, projectTitleViewerRequest)
	if projectTitleViewerRecorder.Code != http.StatusForbidden {
		t.Fatalf("expected project viewer title regeneration to require operator, got %d", projectTitleViewerRecorder.Code)
	}
	projectCreateRecorder := httptest.NewRecorder()
	projectCreateRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session","projectPath":"/workspace/app","body":{"directory":"/workspace/app"}}`))
	projectCreateRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectCreateRecorder, projectCreateRequest)
	if projectCreateRecorder.Code != http.StatusForbidden {
		t.Fatalf("expected project viewer session create to require operator, got %d", projectCreateRecorder.Code)
	}

	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleOperator)
	projectOperatorRecorder := httptest.NewRecorder()
	projectOperatorRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_project_1/prompt_async"}`))
	projectOperatorRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectOperatorRecorder, projectOperatorRequest)
	if projectOperatorRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected project operator POST to pass access and fail offline, got %d", projectOperatorRecorder.Code)
	}
	projectTitleOperatorRecorder := httptest.NewRecorder()
	projectTitleOperatorRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_project_1/title/regenerate","projectPath":"/workspace/app"}`))
	projectTitleOperatorRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectTitleOperatorRecorder, projectTitleOperatorRequest)
	if projectTitleOperatorRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected project operator title regeneration to reach offline agent, got %d", projectTitleOperatorRecorder.Code)
	}
	projectOperatorCreateRecorder := httptest.NewRecorder()
	projectOperatorCreateRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session","projectPath":"/workspace/app","body":{"directory":"/workspace/app"}}`))
	projectOperatorCreateRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectOperatorCreateRecorder, projectOperatorCreateRequest)
	if projectOperatorCreateRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected project operator session create to pass access and fail offline, got %d", projectOperatorCreateRecorder.Code)
	}
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodPost, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`{"id":"ses_created","title":"Created","directory":"/workspace/app"}`)})
	projectOperatorCreatedPromptRecorder := httptest.NewRecorder()
	projectOperatorCreatedPromptRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_created/prompt_async"}`))
	projectOperatorCreatedPromptRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projectOperatorCreatedPromptRecorder, projectOperatorCreatedPromptRequest)
	if projectOperatorCreatedPromptRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected project operator prompt for created session to pass access and fail offline, got %d", projectOperatorCreatedPromptRecorder.Code)
	}

	other := createUser(t, server, adminCookie, `{"username":"bob","password":"password123","role":"member"}`)
	otherCookie := loginWithCredentials(t, server, "bob", "password123", http.StatusOK)
	blobPath := `/session/ses_project_1/message/msg_1/part/part_1/blob/` + strings.Repeat("a", 64)
	privateBlobRecorder := httptest.NewRecorder()
	privateBlobRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"GET","path":"`+blobPath+`"}`))
	privateBlobRequest.AddCookie(otherCookie)
	server.Handler().ServeHTTP(privateBlobRecorder, privateBlobRequest)
	if privateBlobRecorder.Code != http.StatusNotFound {
		t.Fatalf("unshared blob status=%d", privateBlobRecorder.Code)
	}
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, sessionID, other.ID, resourceRoleViewer)
	sessionDevices := listDevicesForTest(t, server, otherCookie)
	if len(sessionDevices) != 1 || sessionDevices[0].ID != device.ID || sessionDevices[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected session share to expose limited device, got %#v", sessionDevices)
	}
	sessionGetRecorder := httptest.NewRecorder()
	sessionGetRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"GET","path":"/session/ses_project_1/message"}`))
	sessionGetRequest.AddCookie(otherCookie)
	server.Handler().ServeHTTP(sessionGetRecorder, sessionGetRequest)
	if sessionGetRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected session viewer message GET to pass access and fail offline, got %d", sessionGetRecorder.Code)
	}
	sessionTitleViewerRecorder := httptest.NewRecorder()
	sessionTitleViewerRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_project_1/title/regenerate","projectPath":"/workspace/app"}`))
	sessionTitleViewerRequest.AddCookie(otherCookie)
	server.Handler().ServeHTTP(sessionTitleViewerRecorder, sessionTitleViewerRequest)
	if sessionTitleViewerRecorder.Code != http.StatusForbidden {
		t.Fatalf("expected session viewer title regeneration to require operator, got %d", sessionTitleViewerRecorder.Code)
	}
	sharedBlobRecorder := httptest.NewRecorder()
	sharedBlobRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"GET","path":"`+blobPath+`"}`))
	sharedBlobRequest.AddCookie(otherCookie)
	server.Handler().ServeHTTP(sharedBlobRecorder, sharedBlobRequest)
	if sharedBlobRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("shared blob status=%d", sharedBlobRecorder.Code)
	}
	sessionListRecorder := httptest.NewRecorder()
	sessionListRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"GET","path":"/session","query":"directory=%2Fworkspace%2Fapp","projectPath":"/workspace/app"}`))
	sessionListRequest.AddCookie(otherCookie)
	server.Handler().ServeHTTP(sessionListRecorder, sessionListRequest)
	if sessionListRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected session-only viewer to enter parent project and fail only because agent is offline, got %d", sessionListRecorder.Code)
	}
}

func TestAttachmentPreviewRequiresSessionAccessAndAgent(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared","title":"Shared","directory":"/workspace/app"}]`)})

	deniedRecorder := httptest.NewRecorder()
	deniedRequest := httptest.NewRequest(http.MethodGet, "/api/devices/"+device.ID+"/attachments/preview?sessionId=ses_shared&url=file:///tmp/shot.png", nil)
	deniedRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(deniedRecorder, deniedRequest)
	if deniedRecorder.Code != http.StatusNotFound {
		t.Fatalf("expected unshared user to be denied, got %d", deniedRecorder.Code)
	}

	shareResourceForTest(t, server, adminCookie, resourceTypeSession, "ses_shared", member.ID, resourceRoleViewer)
	allowedRecorder := httptest.NewRecorder()
	allowedRequest := httptest.NewRequest(http.MethodGet, "/api/devices/"+device.ID+"/attachments/preview?sessionId=ses_shared&url=file:///tmp/shot.png", nil)
	allowedRequest.AddCookie(memberCookie)
	server.Handler().ServeHTTP(allowedRecorder, allowedRequest)
	if allowedRecorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected shared user to pass access and fail only because agent is offline, got %d", allowedRecorder.Code)
	}
}

func TestLimitedOpencodeResponsesAreFilteredToSharedResources(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	projectUser := createUser(t, server, adminCookie, `{"username":"projectuser","password":"password123","role":"member"}`)
	sessionUser := createUser(t, server, adminCookie, `{"username":"sessionuser","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	sharedDir := "/workspace/app"
	privateDir := "/workspace/private"
	sharedProjectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), sharedDir, "code-mirror-default-resource-secret")
	sharedSessionID := "ses_shared"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_shared","worktree":"/workspace/app","vcs":"git"},{"id":"proj_private","worktree":"/workspace/private","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: sharedDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared","title":"Shared","directory":"/workspace/app"},{"id":"ses_private","title":"Private","directory":"/workspace/app"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: privateDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_other","title":"Other","directory":"/workspace/private"}]`)})

	shareResourceForTest(t, server, adminCookie, resourceTypeProject, sharedProjectID, projectUser.ID, resourceRoleViewer)
	projectResponse := server.filterOpencodeResponse(projectUser, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_shared","worktree":"/workspace/app"},{"id":"proj_private","worktree":"/workspace/private"}]`)})
	if string(projectResponse.Body) != `[{"id":"proj_shared","worktree":"/workspace/app"}]` {
		t.Fatalf("expected project share to filter project list, got %s", projectResponse.Body)
	}

	shareResourceForTest(t, server, adminCookie, resourceTypeSession, sharedSessionID, sessionUser.ID, resourceRoleViewer)
	sessionProjects := listResourceProjectsForTest(t, server, loginWithCredentials(t, server, "sessionuser", "password123", http.StatusOK))
	if len(sessionProjects) != 1 || sessionProjects[0].ID != sharedProjectID || sessionProjects[0].AccessRole != resourceRoleViewer {
		t.Fatalf("expected session share to expose parent project only, got %#v", sessionProjects)
	}
	sessionResponse := server.filterOpencodeResponse(sessionUser, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: sharedDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared","title":"Shared"},{"id":"ses_private","title":"Private"}]`)})
	if string(sessionResponse.Body) != `[{"id":"ses_shared","title":"Shared"}]` {
		t.Fatalf("expected session share to filter session list, got %s", sessionResponse.Body)
	}
}

func TestLimitedOpencodeMetadataCacheDoesNotChangeOwner(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"limited","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "limited", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	sharedDir := "/workspace/app"
	privateDir := "/workspace/private"
	sharedProjectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), sharedDir, "code-mirror-default-resource-secret")
	sharedSessionID := "ses_shared"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_shared","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: sharedDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared","title":"Shared","directory":"/workspace/app"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, sharedSessionID, member.ID, resourceRoleViewer)

	server.cacheOpencodeMetadata(server.opencodeMetadataOwnerID(device.ID, member.ID), device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_shared","worktree":"/workspace/app","vcs":"git"},{"id":"proj_private","worktree":"/workspace/private","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(server.opencodeMetadataOwnerID(device.ID, member.ID), device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: privateDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_private","title":"Private","directory":"/workspace/private"}]`)})

	var sharedOwner, privateOwner string
	if err := server.devices.db.QueryRow("SELECT owner_user_id FROM opencode_projects WHERE id = ?", sharedProjectID).Scan(&sharedOwner); err != nil {
		t.Fatalf("query shared project owner: %v", err)
	}
	if err := server.devices.db.QueryRow("SELECT owner_user_id FROM opencode_projects WHERE id = ?", projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), privateDir, "code-mirror-default-resource-secret")).Scan(&privateOwner); err != nil {
		t.Fatalf("query private project owner: %v", err)
	}
	if sharedOwner != admin.ID || privateOwner != admin.ID {
		t.Fatalf("expected metadata owner to stay admin, got shared=%q private=%q admin=%q member=%q", sharedOwner, privateOwner, admin.ID, member.ID)
	}

	projects := listResourceProjectsForTest(t, server, memberCookie)
	if len(projects) != 1 || projects[0].ID != sharedProjectID {
		t.Fatalf("expected limited member to see only parent project, got %#v", projects)
	}
	sessions := listResourceSessionsForTest(t, server, memberCookie)
	if len(sessions) != 1 || sessions[0].ID != sharedSessionID {
		t.Fatalf("expected limited member to see only shared session, got %#v", sessions)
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
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")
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
	if projects[0].Directory != "/workspace/new" || projects[1].Directory != "/workspace/old" {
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
	sharedProjectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")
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
func TestPiProjectHiddenFromGenericOpenCodeRoutes(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	dev := createTestPiDevice(t, server)

	// Persist a Pi project directly into opencode_projects, as the
	// coding-agent project.list path does.
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/pi-proj")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), admin.ID, "/work/pi-proj", "Pi Project", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert pi project: %v", err)
	}

	// Resource list includes the Pi project with an opaque workspace key.
	projects := listResourceProjectsForTest(t, server, adminCookie)
	found := false
	for _, p := range projects {
		if p.ID == projectID {
			found = true
			if p.Directory != "pi-project:"+projectID {
				t.Fatalf("Pi project directory = %q, want opaque workspace key", p.Directory)
			}
		}
	}
	if !found {
		t.Fatalf("Pi project %q missing from resource list", projectID)
	}

	// Generic resolve must 404 the Pi project.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+projectID, nil)
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("resolve Pi project status = %d, want 404 (body: %s)", rec.Code, rec.Body.String())
	}

	// The dedicated Pi project.list API must still see the project.
	listRec := httptest.NewRecorder()
	listReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	listReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("Pi project.list status = %d, want 503 (access granted, agent offline); body: %s", listRec.Code, listRec.Body.String())
	}
}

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

func TestOpencodeMetadataRecordsOwner(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "mac").Device

	server.cacheOpencodeMetadata(user.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(user.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: "/workspace/app"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_1","title":"Work","directory":"/workspace/app"}]`)})

	var projectOwner string
	if err := server.devices.db.QueryRow("SELECT owner_user_id FROM opencode_projects WHERE device_id = ? AND directory = ?", device.ID, "/workspace/app").Scan(&projectOwner); err != nil {
		t.Fatalf("query project owner: %v", err)
	}
	if projectOwner != user.ID {
		t.Fatalf("expected project owner %q, got %q", user.ID, projectOwner)
	}
	var sessionOwner, sessionProjectID string
	if err := server.devices.db.QueryRow("SELECT owner_user_id, COALESCE(project_id, '') FROM opencode_sessions WHERE id = ?", "ses_1").Scan(&sessionOwner, &sessionProjectID); err != nil {
		t.Fatalf("query session owner: %v", err)
	}
	if sessionOwner != user.ID || sessionProjectID == "" {
		t.Fatalf("expected session owner %q and project id, got owner=%q project=%q", user.ID, sessionOwner, sessionProjectID)
	}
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

	projectID := projectMetadataIDWithSecret(device.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/home/user/project", "code-mirror-default-resource-secret")
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := server.resources.db.Exec(`
INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, '/home/user/project', 'test-project', 'git', ?, ?)`,
		projectID, device.Device.ID, "opencode", admin.ID, now, now)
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

	projectID := projectMetadataIDWithSecret(device.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/home/user/project", "code-mirror-default-resource-secret")
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := server.resources.db.Exec(`
INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, '/home/user/project', 'test-project', 'git', ?, ?)`,
		projectID, device.Device.ID, "opencode", admin.ID, now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}

	sessionID := "ses_abc123"
	_, err = server.resources.db.Exec(`
INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, title, updated_at, seen_at)
VALUES (?, ?, ?, ?, '/home/user/project', 'Test Session', ?, ?)`,
		sessionID, device.Device.ID, projectID, admin.ID, now, now)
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

	projectID := projectMetadataIDWithSecret(device.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/home/user/project", "code-mirror-default-resource-secret")
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := server.resources.db.Exec(`
INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, '/home/user/project', 'test-project', 'git', ?, ?)`,
		projectID, device.Device.ID, "opencode", admin.ID, now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}

	sessionID := "ses_abc123"
	_, err = server.resources.db.Exec(`
INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, title, updated_at, seen_at)
VALUES (?, ?, ?, ?, '/home/user/project', 'Test Session', ?, ?)`,
		sessionID, device.Device.ID, projectID, admin.ID, now, now)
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

	id1 := projectMetadataIDWithSecret(deviceID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), directory, "code-mirror-default-resource-secret")
	id2 := projectMetadataIDWithSecret(deviceID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), directory, "code-mirror-default-resource-secret")

	if id1 != id2 {
		t.Fatalf("expected same ID for same device+directory, got %s and %s", id1, id2)
	}

	if !strings.HasPrefix(id1, "projmeta_") {
		t.Fatalf("expected ID to start with projmeta_, got %s", id1)
	}

	if strings.Contains(id1, directory) {
		t.Fatalf("ID should not contain raw directory path: %s", id1)
	}

	id3 := projectMetadataIDWithSecret(deviceID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/home/user/other-project", "code-mirror-default-resource-secret")
	if id1 == id3 {
		t.Fatalf("expected different IDs for different directories")
	}

	idWithDifferentSecret := projectMetadataIDWithSecret(deviceID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), directory, "different-secret-key")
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
