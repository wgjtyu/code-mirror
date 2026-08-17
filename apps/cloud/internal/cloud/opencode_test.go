package cloud

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"

	"code-mirror/packages/protocol"
)

func TestDeviceOpencodeRejectsDeniedRequestBeforeTunnel(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_missing/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_123/shell"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusForbidden {
		t.Fatalf("expected status %d, got %d", http.StatusForbidden, recorder.Code)
	}
}

func TestDeviceOpencodeRestartStripsLegacyProjectPathBeforeForwarding(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)
	created := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	forwardedPath := ""
	restartRequests := 0
	respond := func(request protocol.Envelope) protocol.Envelope {
		mu.Lock()
		if request.Method == http.MethodPost && request.Path == "/cm/restart" {
			forwardedPath = request.ProjectPath
			restartRequests++
		}
		mu.Unlock()
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"serveRoot":"/workspace","baseURL":"http://127.0.0.1:4100","host":"127.0.0.1","port":4100,"pid":1,"restarted":true}`)}
	}
	runIdlePushAgent(t, ctx, testServer.URL, created.Device.ID, created.Token, respond)
	waitForTunnel(t, server, created.Device.ID)

	// A legacy client may attach a projectPath; it must not reach the Agent.
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+created.Device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/cm/restart","projectPath":"/workspace/app"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("restart status = %d: %s", recorder.Code, recorder.Body.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if restartRequests != 1 {
		t.Fatalf("expected one forwarded restart, got %d", restartRequests)
	}
	if forwardedPath != "" {
		t.Fatalf("agent received legacy project path %q, want empty", forwardedPath)
	}
}

func TestDeviceOpencodeRestartRequiresDeviceOperator(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	viewer := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	viewerCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device

	// A device viewer has no operator rights, so restart is denied before any tunnel.
	shareDeviceForTest(t, server, adminCookie, device.ID, viewer.ID, resourceRoleViewer)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/cm/restart"}`))
	request.AddCookie(viewerCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("expected device viewer restart to be denied, got %d", recorder.Code)
	}

	// A project-only operator with no device access still cannot use the
	// device-scoped restart route; the device is not even visible to them.
	projectOperator := createUser(t, server, adminCookie, `{"username":"bob","password":"password123","role":"member"}`)
	projectOperatorCookie := loginWithCredentials(t, server, "bob", "password123", http.StatusOK)
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/workspace/app", "code-mirror-default-resource-secret")
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, projectOperator.ID, resourceRoleOperator)
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBufferString(`{"method":"POST","path":"/cm/restart"}`))
	request.AddCookie(projectOperatorCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("expected project-only operator restart to be denied, got %d", recorder.Code)
	}
}

func TestWriteOpencodeRPCResponseUsesJSONByDefault(t *testing.T) {
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_1/opencode", nil)

	writeOpencodeRPCResponse(recorder, request, protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true}`), Headers: map[string]string{"X-Next-Cursor": "cur_next"}})

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d", http.StatusOK, recorder.Code)
	}
	if contentType := recorder.Header().Get("Content-Type"); contentType != "application/json" {
		t.Fatalf("expected JSON content type, got %q", contentType)
	}
	var envelope protocol.Envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !envelope.OK || string(envelope.Body) != `{"ok":true}` || envelope.Headers["X-Next-Cursor"] != "cur_next" {
		t.Fatalf("unexpected envelope %#v", envelope)
	}
}

func TestWriteOpencodeRPCResponseUsesGzipBinaryWhenAccepted(t *testing.T) {
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_1/opencode", nil)
	request.Header.Set("Accept", opencodeGzipJSONContentType)

	writeOpencodeRPCResponse(recorder, request, protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true}`), Headers: map[string]string{"X-Next-Cursor": "cur_next"}})

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d", http.StatusOK, recorder.Code)
	}
	if contentType := recorder.Header().Get("Content-Type"); contentType != opencodeGzipJSONContentType {
		t.Fatalf("expected gzip json content type, got %q", contentType)
	}
	reader, err := gzip.NewReader(bytes.NewReader(recorder.Body.Bytes()))
	if err != nil {
		t.Fatalf("open gzip response: %v", err)
	}
	data, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil {
		t.Fatalf("read gzip response: %v", err)
	}
	var envelope protocol.Envelope
	if err := json.Unmarshal(data, &envelope); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !envelope.OK || string(envelope.Body) != `{"ok":true}` || envelope.Headers["X-Next-Cursor"] != "cur_next" {
		t.Fatalf("unexpected envelope %#v", envelope)
	}
}
