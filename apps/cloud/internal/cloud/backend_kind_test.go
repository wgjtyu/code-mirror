package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
)

func TestCreateDeviceDefaultsBackendKindToOpencodeWhenOmitted(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices", strings.NewReader(`{"name":"macbook"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", recorder.Code, recorder.Body.String())
	}
	var response createDeviceResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if response.Device.BackendKind != string(protocol.BackendKindOpencode) {
		t.Fatalf("expected omitted backendKind to default to %q, got %q", protocol.BackendKindOpencode, response.Device.BackendKind)
	}
}

func TestCreateDevicePersistsExplicitPi(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices", strings.NewReader(`{"name":"pi-box","backendKind":"pi"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", recorder.Code, recorder.Body.String())
	}
	var response createDeviceResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if response.Device.BackendKind != string(protocol.BackendKindPi) {
		t.Fatalf("expected pi backendKind, got %q", response.Device.BackendKind)
	}
}

func TestCreateDeviceRejectsInvalidBackendKind(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices", strings.NewReader(`{"name":"x","backendKind":"bogus"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid backendKind, got %d: %s", recorder.Code, recorder.Body.String())
	}
}

func TestDeviceBackendKindSurvivesPersistenceAndListProjection(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, server)
	created := createDeviceForTestBackend(t, server, cookie, "pi-box", "pi")
	if created.Device.BackendKind != string(protocol.BackendKindPi) {
		t.Fatalf("expected pi at create, got %q", created.Device.BackendKind)
	}

	reloaded := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	devices := listDevicesForTest(t, reloaded, cookie)
	var found *Device
	for i := range devices {
		if devices[i].ID == created.Device.ID {
			found = &devices[i]
			break
		}
	}
	if found == nil {
		t.Fatal("device missing after reload")
	}
	if found.BackendKind != string(protocol.BackendKindPi) {
		t.Fatalf("expected pi after reload+list projection, got %q", found.BackendKind)
	}
}

func TestRotateDeviceCredentialsPreservesBackendKind(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, server)
	created := createDeviceForTestBackend(t, server, cookie, "pi-box", "pi")

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+created.Device.ID+"/credentials/rotate", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("rotate status = %d: %s", recorder.Code, recorder.Body.String())
	}
	var response createDeviceResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if response.Device.BackendKind != string(protocol.BackendKindPi) {
		t.Fatalf("expected rotate to preserve pi backendKind, got %q", response.Device.BackendKind)
	}
}

func TestCheckBackendDeclarationLegacyAndMismatch(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	opencodeDevice, _, err := server.devices.create("", "opencode-box")
	if err != nil {
		t.Fatal(err)
	}
	piDevice, _, err := server.devices.createWithBackendKind("", "pi-box", "pi")
	if err != nil {
		t.Fatal(err)
	}

	// Legacy opencode agent omits the declaration.
	if err := server.checkBackendDeclaration(opencodeDevice.ID, ""); err != nil {
		t.Fatalf("opencode device should accept missing declaration, got %v", err)
	}
	// Explicit opencode matches.
	if err := server.checkBackendDeclaration(opencodeDevice.ID, "opencode"); err != nil {
		t.Fatalf("opencode device should accept matching declaration, got %v", err)
	}
	// Explicit mismatch rejected.
	if err := server.checkBackendDeclaration(opencodeDevice.ID, "pi"); err == nil {
		t.Fatal("opencode device should reject pi declaration")
	}
	// Pi device requires explicit pi.
	if err := server.checkBackendDeclaration(piDevice.ID, "pi"); err != nil {
		t.Fatalf("pi device should accept pi declaration, got %v", err)
	}
	if err := server.checkBackendDeclaration(piDevice.ID, ""); err == nil {
		t.Fatal("pi device should reject missing declaration")
	}
	if err := server.checkBackendDeclaration(piDevice.ID, "opencode"); err == nil {
		t.Fatal("pi device should reject opencode declaration")
	}
	// Invalid declaration rejected.
	if err := server.checkBackendDeclaration(opencodeDevice.ID, "bogus"); err == nil {
		t.Fatal("invalid declaration should be rejected")
	}
}

func TestAgentTunnelRejectsBackendDeclarationMismatch(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	// A pi declaration against an opencode device must be rejected before upgrade.
	url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + device.ID + "&backendKind=pi"
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	_, _, err = websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err == nil {
		t.Fatal("expected pi declaration against opencode device to fail")
	}
}

func TestAgentTunnelAcceptsMatchingDeclaration(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.createWithBackendKind("", "pi-box", "pi")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + device.ID + "&backendKind=pi"
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("matching pi declaration should connect: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
}

// createDeviceForTest is a helper that creates a device with an explicit
// backendKind. It reuses the HTTP handler so the create path is exercised end to
// end.
func createDeviceForTestBackend(t *testing.T, server *Server, cookie *http.Cookie, name string, backendKind string) createDeviceResponse {
	t.Helper()
	body := `{"name":"` + name + `"`
	if backendKind != "" {
		body += `,"backendKind":"` + backendKind + `"`
	}
	body += "}"
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices", bytes.NewBufferString(body))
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
