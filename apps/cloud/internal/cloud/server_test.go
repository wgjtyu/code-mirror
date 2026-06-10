package cloud

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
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

func login(t *testing.T, server *Server) *http.Cookie {
	t.Helper()

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"username":"admin","password":"secret"}`))
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("login status: %d", recorder.Code)
	}
	return recorder.Result().Cookies()[0]
}
