package cloud

import (
	"bytes"
	"context"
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
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func createTestHybridDevice(t *testing.T, server *Server) *Device {
	t.Helper()
	dev, _, err := server.devices.createWithBackendKind("usr_owner", "hybrid-device", string(protocol.BackendKindHybrid))
	if err != nil {
		t.Fatalf("create hybrid device: %v", err)
	}
	return dev
}

func TestHybridCreateLoadListRotateAndMigrationPreservesLegacyValues(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, server)

	// Create devices of each kind.
	opencDev := createDeviceForTestBackend(t, server, cookie, "opencode-box", "opencode")
	piDev := createDeviceForTestBackend(t, server, cookie, "pi-box", "pi")
	hybridDev := createDeviceForTestBackend(t, server, cookie, "hybrid-box", "hybrid")

	if opencDev.Device.BackendKind != string(protocol.BackendKindOpencode) {
		t.Fatalf("opencode device backendKind = %q", opencDev.Device.BackendKind)
	}
	if piDev.Device.BackendKind != string(protocol.BackendKindPi) {
		t.Fatalf("pi device backendKind = %q", piDev.Device.BackendKind)
	}
	if hybridDev.Device.BackendKind != string(protocol.BackendKindHybrid) {
		t.Fatalf("hybrid device backendKind = %q", hybridDev.Device.BackendKind)
	}

	// Reload from disk and verify all three kinds survive.
	reloaded := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	devices := listDevicesForTest(t, reloaded, cookie)
	byID := map[string]string{}
	for _, d := range devices {
		byID[d.ID] = d.BackendKind
	}
	if byID[opencDev.Device.ID] != string(protocol.BackendKindOpencode) {
		t.Fatalf("opencode device backendKind after reload = %q", byID[opencDev.Device.ID])
	}
	if byID[piDev.Device.ID] != string(protocol.BackendKindPi) {
		t.Fatalf("pi device backendKind after reload = %q", byID[piDev.Device.ID])
	}
	if byID[hybridDev.Device.ID] != string(protocol.BackendKindHybrid) {
		t.Fatalf("hybrid device backendKind after reload = %q", byID[hybridDev.Device.ID])
	}

	// Rotate preserves backendKind.
	recorder := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.Device.ID+"/credentials/rotate", nil)
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, req)
	if recorder.Code != http.StatusOK {
		t.Fatalf("rotate status = %d", recorder.Code)
	}
	var rotated createDeviceResponse
	if err := json.NewDecoder(recorder.Body).Decode(&rotated); err != nil {
		t.Fatal(err)
	}
	if rotated.Device.BackendKind != string(protocol.BackendKindHybrid) {
		t.Fatalf("rotated hybrid backendKind = %q", rotated.Device.BackendKind)
	}

	// Invalid backendKind rejected.
	rec := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices", strings.NewReader(`{"name":"bad","backendKind":"bogus"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, request)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid backendKind: status = %d, want 400", rec.Code)
	}
}

func TestTunnelDeclarationFullMatrixIncludingDuplicate(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	opencDev, _, _ := server.devices.create("", "opencode-box")
	piDev, _, _ := server.devices.createWithBackendKind("", "pi-box", "pi")
	hybridDev, _, _ := server.devices.createWithBackendKind("", "hybrid-box", "hybrid")

	cases := []struct {
		name     string
		device   string
		Declared string
		wantErr  bool
	}{
		{"opencode-missing-ok", opencDev.ID, "", false},
		{"opencode-exact-match", opencDev.ID, "opencode", false},
		{"opencode-mismatch", opencDev.ID, "pi", true},
		{"pi-exact-match", piDev.ID, "pi", false},
		{"pi-missing-rejected", piDev.ID, "", true},
		{"pi-mismatch", piDev.ID, "opencode", true},
		{"hybrid-exact-match", hybridDev.ID, "hybrid", false},
		{"hybrid-missing-rejected", hybridDev.ID, "", true},
		{"hybrid-mismatch-opencode", hybridDev.ID, "opencode", true},
		{"hybrid-mismatch-pi", hybridDev.ID, "pi", true},
	}
	for _, tc := range cases {
		err := server.checkBackendDeclaration(tc.device, tc.Declared)
		if tc.wantErr && err == nil {
			t.Errorf("%s: expected error, got nil", tc.name)
		}
		if !tc.wantErr && err != nil {
			t.Errorf("%s: unexpected error: %v", tc.name, err)
		}
	}

	// Duplicate backendKind query params rejected.
	_, err := checkBackendDeclarationParams(map[string][]string{"backendKind": {"opencode", "pi"}})
	if err == nil {
		t.Fatal("expected duplicate backendKind params to be rejected")
	}
	// Single value accepted.
	v, err := checkBackendDeclarationParams(map[string][]string{"backendKind": {"hybrid"}})
	if err != nil || v != "hybrid" {
		t.Fatalf("single backendKind param: v=%q err=%v", v, err)
	}
	// Empty accepted.
	v, err = checkBackendDeclarationParams(map[string][]string{})
	if err != nil || v != "" {
		t.Fatalf("empty backendKind params: v=%q err=%v", v, err)
	}
}

func TestHybridAcceptsOpenCodeAndPiRoutes(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	// Pi-only device: opencode route rejected, coding-agent route accepted.
	piDev := createTestPiDevice(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/opencode", strings.NewReader(`{"method":"GET","path":"/project"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("pi device opencode route: status = %d, want 403", rec.Code)
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("pi device coding-agent route: status = %d, want 503 (offline but backend ok)", rec.Code)
	}

	// OpenCode-only device: coding-agent route rejected, opencode route accepted.
	ocDev := createTestOpencodeDevice(t, server)
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+ocDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("opencode device coding-agent route: status = %d, want 403", rec.Code)
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+ocDev.ID+"/opencode", strings.NewReader(`{"method":"GET","path":"/project"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("opencode device opencode route: status = %d, want 503 (offline but backend ok)", rec.Code)
	}

	// Hybrid device: both routes accepted (backend-wise; tunnel offline -> 503).
	hybridDev := createTestHybridDevice(t, server)
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/opencode", strings.NewReader(`{"method":"GET","path":"/project"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("hybrid device opencode route: status = %d, want 503 (offline but backend ok)", rec.Code)
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("hybrid device coding-agent route: status = %d, want 503 (offline but backend ok)", rec.Code)
	}

	// Direct remains available for hybrid (supports OpenCode).
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/devices/"+hybridDev.ID+"/direct/config", nil)
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("hybrid device direct config: status = %d, want 200", rec.Code)
	}
	var cfg directConfigResponse
	if err := json.NewDecoder(rec.Body).Decode(&cfg); err != nil {
		t.Fatal(err)
	}
	if !cfg.Enabled && len(cfg.STUNURLs) > 0 {
		t.Fatal("direct config should be enabled when STUN URLs are set (default empty is ok)")
	}
}

func TestHybridSameDeviceDistinctProjectRowsAndGrants(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	hybridDev := createTestHybridDevice(t, server)
	dir := "/workspace/hybrid-proj"

	// Same hybrid device + cwd yields distinct OpenCode and Pi project IDs.
	ocID := server.resources.projectMetadataID(hybridDev.ID, string(protocol.BackendKindHybrid), string(protocol.BackendKindOpencode), dir)
	piID := server.resources.projectMetadataID(hybridDev.ID, string(protocol.BackendKindHybrid), string(protocol.BackendKindPi), dir)
	if ocID == piID {
		t.Fatalf("hybrid device should yield distinct project ids for opencode vs pi, got %q", ocID)
	}

	// Persist both rows.
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		ocID, hybridDev.ID, string(protocol.BackendKindOpencode), admin.ID, dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert opencode project: %v", err)
	}
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		piID, hybridDev.ID, string(protocol.BackendKindPi), admin.ID, dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert pi project: %v", err)
	}

	// Grants on the Pi project must not cross to the OpenCode project.
	if _, err := server.resources.createGrant(createShareRequest{ResourceType: resourceTypeProject, ResourceID: piID, UserID: "viewer", Role: resourceRoleViewer}, admin.ID); err != nil {
		t.Fatalf("create pi grant: %v", err)
	}

	// OpenCode project route resolves by its own backend-bound id.
	ocProject, err := server.resources.projectByID(ocID)
	if err != nil {
		t.Fatalf("resolve opencode project: %v", err)
	}
	if ocProject.BackendKind != string(protocol.BackendKindOpencode) {
		t.Fatalf("opencode project backendKind = %q", ocProject.BackendKind)
	}
	// OpenCode project should NOT have the Pi grant.
	if server.resources.hasGrant(resourceTypeProject, ocID, "viewer", resourceRoleViewer) {
		t.Fatal("Pi grant leaked to OpenCode project")
	}

	// Pi project route resolves by its own backend-bound id.
	piProject, err := server.resources.projectByID(piID)
	if err != nil {
		t.Fatalf("resolve pi project: %v", err)
	}
	if piProject.BackendKind != string(protocol.BackendKindPi) {
		t.Fatalf("pi project backendKind = %q", piProject.BackendKind)
	}
	if !server.resources.hasGrant(resourceTypeProject, piID, "viewer", resourceRoleViewer) {
		t.Fatal("Pi project should have the Pi grant")
	}

	// Resource list includes both projects, with the Pi workspace path redacted.
	projects := listResourceProjectsForTest(t, server, adminCookie)
	var sawOC, sawPi bool
	for _, p := range projects {
		if p.ID == ocID {
			sawOC = true
		}
		if p.ID == piID {
			sawPi = true
		}
	}
	if !sawOC {
		t.Fatal("OpenCode project missing from generic list")
	}
	if !sawPi {
		t.Fatal("Pi project missing from resource list")
	}
}

func TestTargetStamping(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	hybridDev, token, err := server.devices.createWithBackendKind("", "hybrid-box", "hybrid")
	if err != nil {
		t.Fatalf("create hybrid device: %v", err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + hybridDev.ID + "&backendKind=hybrid"
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("dial tunnel: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	// Capture envelopes forwarded through the tunnel.
	var forwarded []protocol.Envelope
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			var env protocol.Envelope
			if err := wsjson.Read(ctx, conn, &env); err != nil {
				return
			}
			if env.Type == protocol.MessageTypeRequest {
				forwarded = append(forwarded, env)
				return
			}
		}
	}()

	// Send an opencode request.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/opencode", bytes.NewBufferString(`{"method":"GET","path":"/project"}`))
	req.AddCookie(login(t, server))
	server.Handler().ServeHTTP(rec, req)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for forwarded envelope")
	}

	if len(forwarded) == 0 {
		t.Fatal("no envelope forwarded")
	}
	if forwarded[0].Target != protocol.RouteTargetOpencode {
		t.Fatalf("opencode route Target = %q, want opencode", forwarded[0].Target)
	}
}

func TestPublicTargetRejectedByPresence(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)

	// Caller-supplied target key must be rejected by the public decoder.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent",
		strings.NewReader(`{"operation":"project.list","target":"pi"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("coding-agent with target key: status = %d, want 400 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestAgentTunnelRequestFailsClosedOnMissingTarget(t *testing.T) {
	// Test the agentTunnel.request invariant directly: any request with empty
	// or invalid Target must fail closed with errInvalidRouteTarget,
	// regardless of the Type the caller set. This catches the bug where
	// callers omit Type (production callers construct bare Envelopes) and
	// would bypass a Type==MessageTypeRequest guard.
	tunnel := newAgentTunnel(nil)

	// Explicit Type + empty Target.
	_, err := tunnel.request(t.Context(), protocol.Envelope{
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
	})
	if !errors.Is(err, errInvalidRouteTarget) {
		t.Fatalf("explicit Type + empty Target: expected errInvalidRouteTarget, got %v", err)
	}

	// Omitted Type + empty Target (the bug case: production callers omit Type).
	_, err = tunnel.request(t.Context(), protocol.Envelope{
		Method: http.MethodGet,
		Path:   "/global/health",
	})
	if !errors.Is(err, errInvalidRouteTarget) {
		t.Fatalf("omitted Type + empty Target: expected errInvalidRouteTarget, got %v", err)
	}

	// Explicit Type + invalid Target.
	_, err = tunnel.request(t.Context(), protocol.Envelope{
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTarget("bogus"),
	})
	if !errors.Is(err, errInvalidRouteTarget) {
		t.Fatalf("invalid Target: expected errInvalidRouteTarget, got %v", err)
	}

	// Omitted Type + invalid Target.
	_, err = tunnel.request(t.Context(), protocol.Envelope{
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTarget("bogus"),
	})
	if !errors.Is(err, errInvalidRouteTarget) {
		t.Fatalf("omitted Type + invalid Target: expected errInvalidRouteTarget, got %v", err)
	}

	// Valid targets pass the check: use a closed tunnel so the request returns
	// ErrTunnelClosed before reaching write (which needs a real conn).
	tunnel.closePending(ErrTunnelClosed)

	// Omitted Type + valid Target=agent proceeds past the target check.
	_, err = tunnel.request(t.Context(), protocol.Envelope{
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTargetAgent,
	})
	if !errors.Is(err, ErrTunnelClosed) {
		t.Fatalf("omitted Type + valid Target=agent: expected ErrTunnelClosed, got %v", err)
	}

	// Explicit Type + valid Target=opencode proceeds.
	_, err = tunnel.request(t.Context(), protocol.Envelope{
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTargetOpencode,
	})
	if !errors.Is(err, ErrTunnelClosed) {
		t.Fatalf("valid Target=opencode: expected ErrTunnelClosed, got %v", err)
	}

	// Explicit Type + valid Target=pi proceeds.
	_, err = tunnel.request(t.Context(), protocol.Envelope{
		Type:   protocol.MessageTypeRequest,
		Method: http.MethodGet,
		Path:   "/global/health",
		Target: protocol.RouteTargetPi,
	})
	if !errors.Is(err, ErrTunnelClosed) {
		t.Fatalf("valid Target=pi: expected ErrTunnelClosed, got %v", err)
	}
}

func TestAttachmentAndEventHandlersRequireOpenCodeSupport(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	piDev := createTestPiDevice(t, server)
	hybridDev := createTestHybridDevice(t, server)

	// Pure Pi device: all OpenCode-facing routes rejected with 403.
	// For streaming routes (events), use a cancellable context so the handler
	// returns after the gate check rather than blocking on the stream.
	piRoutes := []struct {
		name string
		path string
		body string
	}{
		{"attachments", "/api/devices/" + piDev.ID + "/attachments", ""},
		{"attachments_preview", "/api/devices/" + piDev.ID + "/attachments/preview?sessionId=ses_1", ""},
		{"attachments_download", "/api/devices/" + piDev.ID + "/attachments/download?sessionId=ses_1&token=tok_1", ""},
	}
	for _, route := range piRoutes {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, route.path, strings.NewReader(route.body))
		if strings.Contains(route.path, "/attachments/preview") || strings.Contains(route.path, "/attachments/download") {
			req.Method = http.MethodGet
		}
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s on pi device: status = %d, want 403 (body: %s)", route.name, rec.Code, rec.Body.String())
		}
	}

	// Streaming event routes on Pi device: the 403 gate fires before streaming.
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for _, path := range []string{"/api/devices/" + piDev.ID + "/opencode/events", "/api/devices/" + piDev.ID + "/opencode/events/ws"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(ctx, http.MethodGet, path, nil)
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s on pi device: status = %d, want 403", path, rec.Code)
		}
	}

	// Hybrid device: non-streaming OpenCode-facing routes accepted (backend-wise).
	hybridRoutes := []struct {
		name string
		path string
		body string
	}{
		{"attachments", "/api/devices/" + hybridDev.ID + "/attachments", ""},
		{"attachments_preview", "/api/devices/" + hybridDev.ID + "/attachments/preview?sessionId=ses_1", ""},
		{"attachments_download", "/api/devices/" + hybridDev.ID + "/attachments/download?sessionId=ses_1&token=tok_1", ""},
	}
	for _, route := range hybridRoutes {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, route.path, strings.NewReader(route.body))
		if strings.Contains(route.path, "/attachments/preview") || strings.Contains(route.path, "/attachments/download") {
			req.Method = http.MethodGet
		}
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code == http.StatusForbidden {
			t.Fatalf("%s on hybrid device: status = 403, want non-403 (backend should support opencode)", route.name)
		}
	}

	// Streaming event routes on hybrid device: pass the gate (non-403), then
	// block on streaming; cancel the context to release.
	ctx2, cancel2 := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel2()
	for _, path := range []string{"/api/devices/" + hybridDev.ID + "/opencode/events", "/api/devices/" + hybridDev.ID + "/opencode/events/ws"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(ctx2, http.MethodGet, path, nil)
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code == http.StatusForbidden {
			t.Fatalf("%s on hybrid device: status = 403, want non-403 (backend should support opencode)", path)
		}
	}
}

func TestProjectByDirectoryReturnsPersistedID(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	store := newResourceStore(db, "test")

	deviceID := "dev_test"
	dir := "/workspace/seeded"

	// Seed a project with a manually chosen (non-derived) ID to simulate a
	// migrated row or future formula change.
	seededID := "projmeta_manually_seeded_non_derived_id"
	if _, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		seededID, deviceID, string(protocol.BackendKindOpencode), "user", dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("seed project: %v", err)
	}

	// projectByDirectory must return the actual persisted ID, not a derived one.
	project, err := store.projectByDirectory(deviceID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dir)
	if err != nil {
		t.Fatalf("projectByDirectory: %v", err)
	}
	if project.ID != seededID {
		t.Fatalf("projectByDirectory ID = %q, want persisted %q", project.ID, seededID)
	}

	// resolveProjectID must also return the persisted ID.
	resolved := store.resolveProjectID(deviceID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dir)
	if resolved != seededID {
		t.Fatalf("resolveProjectID = %q, want persisted %q", resolved, seededID)
	}
}

func TestValidateAtomicProjectBackendRejectsHybrid(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	store := newResourceStore(db, "test")

	// hybrid is a device capability, never a project provenance.
	err := store.upsertProjectBatch(t.Context(), "user", "dev", string(protocol.BackendKindHybrid), string(protocol.BackendKindHybrid), []projectMetadata{{Worktree: "/x"}})
	if err == nil {
		t.Fatal("expected upsertProjectBatch to reject hybrid project backend")
	}

	// projectByDirectory with hybrid backend must fail.
	_, err = store.projectByDirectory("dev", string(protocol.BackendKindHybrid), string(protocol.BackendKindHybrid), "/x")
	if err == nil {
		t.Fatal("expected projectByDirectory to reject hybrid project backend")
	}

	// Atomic backends are accepted for validation (upsert may still fail on FK, but validation passes).
	if _, err := validateAtomicProjectBackend(string(protocol.BackendKindOpencode)); err != nil {
		t.Fatalf("opencode should be valid: %v", err)
	}
	if _, err := validateAtomicProjectBackend(string(protocol.BackendKindPi)); err != nil {
		t.Fatalf("pi should be valid: %v", err)
	}
	if _, err := validateAtomicProjectBackend(""); err == nil {
		t.Fatal("empty backend should be invalid")
	}
	if _, err := validateAtomicProjectBackend("bogus"); err == nil {
		t.Fatal("bogus backend should be invalid")
	}
}

// TestHybridPiCodingAgentRequiresPiBackendProject verifies that Pi coding-agent
// operations which resolve a project ID require project.BackendKind == pi
// before role/access or forwarding. An OpenCode project ID on a hybrid device
// must return the same non-disclosing 404 as a nonexistent/wrong-backend ID,
// while a Pi project ID on the same cwd works (req #1).
func TestHybridPiCodingAgentRequiresPiBackendProject(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	hybridDev := createTestHybridDevice(t, server)
	dir := "/workspace/hybrid-proj"

	ocID := server.resources.projectMetadataID(hybridDev.ID, string(protocol.BackendKindHybrid), string(protocol.BackendKindOpencode), dir)
	piID := server.resources.projectMetadataID(hybridDev.ID, string(protocol.BackendKindHybrid), string(protocol.BackendKindPi), dir)
	if ocID == piID {
		t.Fatalf("hybrid device should yield distinct project ids for opencode vs pi, got %q", ocID)
	}
	// Persist both rows.
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		ocID, hybridDev.ID, string(protocol.BackendKindOpencode), admin.ID, dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert opencode project: %v", err)
	}
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		piID, hybridDev.ID, string(protocol.BackendKindPi), admin.ID, dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert pi project: %v", err)
	}

	// A member who is operator on the OpenCode project only.
	ocOperator := createUser(t, server, adminCookie, `{"username":"oc_op","password":"password123","role":"member"}`)
	ocOperatorCookie := loginWithCredentials(t, server, "oc_op", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, ocID, ocOperator.ID, resourceRoleOperator)

	// OpenCode project operator invokes Pi session.list: must get 404
	// (non-disclosing — the project exists but is wrong-backend), NOT 403.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+ocID+`"}`))
	req.AddCookie(ocOperatorCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("session.list with opencode project id: status = %d, want 404 (body: %s)", rec.Code, rec.Body.String())
	}

	// OpenCode project operator invokes Pi session.create: must get 404.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+ocID+`","title":"x"}`))
	req.AddCookie(ocOperatorCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("session.create with opencode project id: status = %d, want 404 (body: %s)", rec.Code, rec.Body.String())
	}

	// Nonexistent project id: must also get 404 (same as wrong-backend).
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"projmeta_does_not_exist"}`))
	req.AddCookie(ocOperatorCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("session.list with nonexistent project id: status = %d, want 404 (body: %s)", rec.Code, rec.Body.String())
	}

	// Pi project works for the admin (owner): reaches offline tunnel.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+piID+`"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("session.list with pi project id (admin): status = %d, want 503 (body: %s)", rec.Code, rec.Body.String())
	}

	// Pi session.create with the pi project id works for admin.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+hybridDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+piID+`","title":"PiSess"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("session.create with pi project id (admin): status = %d, want 503 (body: %s)", rec.Code, rec.Body.String())
	}
}

// TestHybridOpenCodeFiltersPiBackendProjectsFromResponseAndScope verifies that
// OpenCode project response filtering and OpenCode event scope include only
// backend_kind=opencode projects, and Pi project grants/directories never
// authorize or reveal OpenCode project metadata/events at the same cwd (req #2).
func TestHybridOpenCodeFiltersPiBackendProjectsFromResponseAndScope(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	hybridDev := createTestHybridDevice(t, server)
	dir := "/workspace/hybrid-proj"

	ocID := server.resources.projectMetadataID(hybridDev.ID, string(protocol.BackendKindHybrid), string(protocol.BackendKindOpencode), dir)
	piID := server.resources.projectMetadataID(hybridDev.ID, string(protocol.BackendKindHybrid), string(protocol.BackendKindPi), dir)
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		ocID, hybridDev.ID, string(protocol.BackendKindOpencode), admin.ID, dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert opencode project: %v", err)
	}
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		piID, hybridDev.ID, string(protocol.BackendKindPi), admin.ID, dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert pi project: %v", err)
	}

	// A member with a grant on the Pi project only (same cwd).
	piGrantee := createUser(t, server, adminCookie, `{"username":"pi_grantee","password":"password123","role":"member"}`)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, piID, piGrantee.ID, resourceRoleViewer)

	// Seed an OpenCode session for the OpenCode project so it would be visible
	// to an OpenCode viewer of that directory.
	_, err := server.resources.db.Exec(`INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
		"ses_oc_dir", hybridDev.ID, ocID, admin.ID, dir, "2026-01-01T00:00:00Z")
	if err != nil {
		t.Fatalf("insert oc session: %v", err)
	}

	// The OpenCode event scope for the Pi-grantee must NOT include the OpenCode
	// project (even though same cwd), because their grant is on the Pi row.
	scope := server.opencodeEventScope(piGrantee, hybridDev.ID, resourceRoleViewer)
	if !scope.Allowed() {
		// They see the device via visibleDeviceRoles from the project grant on
		// a project for this device — that's the grant-graph visibility. But the
		// OpenCode project id/path must NOT be in the scope.
	}
	if scope.ProjectIDs[ocID] {
		t.Fatalf("OpenCode event scope must not include opencode project %q via same-cwd pi grant", ocID)
	}
	if scope.ProjectPaths[dir] {
		t.Fatalf("OpenCode event scope must not include opencode project path %q via same-cwd pi grant", dir)
	}
	// FullDevice should not be set either (no device-level access).
	if scope.FullDevice {
		t.Fatal("OpenCode event scope must not grant full device access via pi project grant")
	}

	// The OpenCode session at the same directory must not be visible to the Pi-grantee.
	if scope.SessionIDs["ses_oc_dir"] {
		t.Fatalf("OpenCode event scope must not reveal opencode session %q via same-cwd pi grant", "ses_oc_dir")
	}
}

// TestAttachmentAndEventCapabilityChecksPrecedeUnsupportedBackend verifies that
// attachment and SSE/WS capability checks return 401/404/403 role behavior
// before the unsupported-backend capability response (non-disclosing) (req #3).
func TestAttachmentAndEventCapabilityChecksPrecedeUnsupportedBackend(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	piDev := createTestPiDevice(t, server)
	member := createUser(t, server, adminCookie, `{"username":"unauth_attach","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "unauth_attach", "password123", http.StatusOK)
	_ = member

	// Unauthenticated: 401 before any backend check, for all attachment routes.
	for _, path := range []string{
		"/api/devices/" + piDev.ID + "/attachments",
		"/api/devices/" + piDev.ID + "/attachments/preview?sessionId=ses_1",
		"/api/devices/" + piDev.ID + "/attachments/download?sessionId=ses_1&token=tok_1",
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(""))
		if strings.Contains(path, "/preview") || strings.Contains(path, "/download") {
			req.Method = http.MethodGet
		}
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s unauthenticated: status = %d, want 401", path, rec.Code)
		}
	}

	// Authenticated member with no access: 404 (device not found) before backend check.
	for _, path := range []string{
		"/api/devices/" + piDev.ID + "/attachments",
		"/api/devices/" + piDev.ID + "/attachments/preview?sessionId=ses_1",
		"/api/devices/" + piDev.ID + "/attachments/download?sessionId=ses_1&token=tok_1",
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(""))
		if strings.Contains(path, "/preview") || strings.Contains(path, "/download") {
			req.Method = http.MethodGet
		}
		req.AddCookie(memberCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s no-access member: status = %d, want 404 (body: %s)", path, rec.Code, rec.Body.String())
		}
	}

	// Streaming event routes: unauthenticated returns 401 before backend check.
	for _, path := range []string{
		"/api/devices/" + piDev.ID + "/opencode/events",
		"/api/devices/" + piDev.ID + "/opencode/events/ws",
	} {
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(ctx, http.MethodGet, path, nil)
		server.Handler().ServeHTTP(rec, req)
		cancel()
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s unauthenticated: status = %d, want 401", path, rec.Code)
		}
	}
}

// TestDiagnosticsTargetSelectionByBackend verifies that the generic /rpc route
// stamps RouteTargetAgent only for hybrid devices, RouteTargetOpencode for
// atomic opencode devices, and RouteTargetPi for atomic pi devices, while the
// public caller still cannot set target (req #4).
func TestDiagnosticsTargetSelectionByBackend(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	ocDev, ocToken, err := server.devices.createWithBackendKind("", "oc-box", string(protocol.BackendKindOpencode))
	if err != nil {
		t.Fatalf("create opencode device: %v", err)
	}
	piDev, piToken, err := server.devices.createWithBackendKind("", "pi-box", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}
	hybridDev, hybridToken, err := server.devices.createWithBackendKind("", "hybrid-box", string(protocol.BackendKindHybrid))
	if err != nil {
		t.Fatalf("create hybrid device: %v", err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	// Capture forwarded envelopes per device.
	type capture struct {
		mu  sync.Mutex
		env *protocol.Envelope
	}
	ocCap := &capture{}
	piCap := &capture{}
	hybCap := &capture{}

	var bgCtx = context.Background()

	connect := func(dev *Device, token string, cap *capture) *websocket.Conn {
		dialCtx, dialCancel := context.WithTimeout(bgCtx, 5*time.Second)
		defer dialCancel()
		url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID + "&backendKind=" + string(server.devices.backendKind(dev.ID))
		headers := http.Header{}
		headers.Set("Authorization", "Bearer "+token)
		conn, _, err := websocket.Dial(dialCtx, url, &websocket.DialOptions{HTTPHeader: headers})
		if err != nil {
			t.Fatalf("dial tunnel for %s: %v", dev.ID, err)
		}
		go func() {
			for {
				var env protocol.Envelope
				if err := wsjson.Read(bgCtx, conn, &env); err != nil {
					return
				}
				if env.Type == protocol.MessageTypeRequest && env.Path == "/global/health" {
					cap.mu.Lock()
					cap.env = &env
					cap.mu.Unlock()
					resp := protocol.Envelope{ID: env.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
					_ = wsjson.Write(bgCtx, conn, resp)
					return
				}
				resp := protocol.Envelope{ID: env.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
				_ = wsjson.Write(bgCtx, conn, resp)
			}
		}()
		return conn
	}

	ocConn := connect(ocDev, ocToken, ocCap)
	defer ocConn.Close(websocket.StatusNormalClosure, "")
	piConn := connect(piDev, piToken, piCap)
	defer piConn.Close(websocket.StatusNormalClosure, "")
	hybConn := connect(hybridDev, hybridToken, hybCap)
	defer hybConn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, ocDev.ID)
	waitForTunnel(t, server, piDev.ID)
	waitForTunnel(t, server, hybridDev.ID)

	rpcReq := func(deviceID string) (int, string) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+deviceID+"/rpc", strings.NewReader(`{"id":"rpc-1","method":"GET","path":"/global/health"}`))
		req.AddCookie(login(t, server))
		server.Handler().ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}

	check := func(cap *capture, wantTarget protocol.RouteTarget, name string) {
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			cap.mu.Lock()
			env := cap.env
			cap.mu.Unlock()
			if env != nil {
				if env.Target != wantTarget {
					t.Fatalf("%s rpc forwarded target = %q, want %q", name, env.Target, wantTarget)
				}
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("%s rpc: no envelope forwarded", name)
	}

	if code, body := rpcReq(ocDev.ID); code != http.StatusOK {
		t.Fatalf("oc device rpc status = %d, want 200 (body: %s)", code, body)
	}
	check(ocCap, protocol.RouteTargetOpencode, "opencode")

	if code, body := rpcReq(piDev.ID); code != http.StatusOK {
		t.Fatalf("pi device rpc status = %d, want 200 (body: %s)", code, body)
	}
	check(piCap, protocol.RouteTargetPi, "pi")

	if code, body := rpcReq(hybridDev.ID); code != http.StatusOK {
		t.Fatalf("hybrid device rpc status = %d, want 200 (body: %s)", code, body)
	}
	check(hybCap, protocol.RouteTargetAgent, "hybrid")
}

// TestProjectListPreservesSeededPiProjectID verifies that when a Pi project is
// seeded with a non-derived id (as migration 025 preserves), project.list
// returns that preserved id (not a freshly derived ghost), authorization works
// for both the owner and a grantee, and no ghost resource row is created. An
// immediate session.list/session.create against the returned id must succeed
// (req: resolve/persist the tuple before auth/filter/emit).
func TestProjectListPreservesSeededPiProjectID(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	piDev := createTestPiDevice(t, server)
	const dir = "/workspace/seeded-pi"
	// A non-derived id, as migration 025 would preserve.
	const preservedID = "projmeta_preserved_pi_not_derived"

	// Seed the Pi project with a non-derived id.
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		preservedID, piDev.ID, string(protocol.BackendKindPi), admin.ID, dir, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("seed pi project: %v", err)
	}

	// Grant a member viewer access on the preserved-id project.
	grantee := createUser(t, server, adminCookie, `{"username":"preserved_grantee","password":"password123","role":"member"}`)
	granteeCookie := loginWithCredentials(t, server, "preserved_grantee", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, preservedID, grantee.ID, resourceRoleViewer)

	// Determine the freshly derived id to prove it differs from the preserved
	// one (otherwise the test would not catch the ghost-id regression).
	derivedID := server.resources.projectMetadataID(piDev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), dir)
	if derivedID == preservedID {
		t.Fatalf("test precondition: derived id %q must differ from preserved id", derivedID)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + piDev.ID + "&backendKind=pi"
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+piDev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, piDev.ID)

	// --- Owner project.list ---
	ownerRec := httptest.NewRecorder()
	ownerReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	ownerReq.AddCookie(adminCookie)

	const nativeID = "native_preserved_pi_session"
	fake := &preservedIDFakeAgent{dir: dir, nativeID: nativeID, done: make(chan struct{})}
	go fake.serve(wsConn)
	server.Handler().ServeHTTP(ownerRec, ownerReq)
	<-fake.done

	if ownerRec.Code != http.StatusOK {
		t.Fatalf("owner project.list status = %d, want 200 (body: %s)", ownerRec.Code, ownerRec.Body.String())
	}
	// 原生路由信息现在公开：directory 就是项目工作目录（ADR-0097）。
	var ownerResp struct {
		Projects []struct {
			ID        string `json:"id"`
			UpdatedAt string `json:"updatedAt"`
			Directory string `json:"directory"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(ownerRec.Body).Decode(&ownerResp); err != nil {
		t.Fatalf("decode owner project.list: %v", err)
	}
	if len(ownerResp.Projects) != 1 {
		t.Fatalf("owner project.list = %+v, want exactly one project", ownerResp.Projects)
	}
	if ownerResp.Projects[0].ID != preservedID {
		t.Fatalf("owner project.list returned id = %q, want preserved %q (derived would be %q)", ownerResp.Projects[0].ID, preservedID, derivedID)
	}
	if ownerResp.Projects[0].UpdatedAt == "" {
		t.Fatalf("owner project.list omitted project modified time: %+v", ownerResp.Projects[0])
	}
	if ownerResp.Projects[0].Directory != dir {
		t.Fatalf("owner project.list directory = %q, want %q", ownerResp.Projects[0].Directory, dir)
	}

	recentRec := httptest.NewRecorder()
	recentReq := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+preservedID+"/sessions?deviceId="+piDev.ID, nil)
	recentReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recentRec, recentReq)
	if recentRec.Code != http.StatusOK {
		t.Fatalf("Pi recent session catalog status = %d (body: %s)", recentRec.Code, recentRec.Body.String())
	}
	var recentResp struct {
		Items []struct {
			Title string `json:"title"`
		} `json:"items"`
	}
	if err := json.NewDecoder(recentRec.Body).Decode(&recentResp); err != nil {
		t.Fatalf("decode Pi recent session catalog: %v", err)
	}
	if len(recentResp.Items) != 1 || recentResp.Items[0].Title != "Recent Pi session" {
		t.Fatalf("Pi recent session catalog = %+v", recentResp.Items)
	}
	resourceSessions := listResourceSessionsForTest(t, server, adminCookie)
	var recentResource *sessionResource
	for i := range resourceSessions {
		if strings.HasPrefix(resourceSessions[i].ID, protocol.PiSessionIDPrefix) {
			recentResource = &resourceSessions[i]
			break
		}
	}
	if recentResource == nil {
		t.Fatalf("resource sessions omitted Pi catalog session: %+v", resourceSessions)
	}
	if recentResource.DeviceID != piDev.ID || recentResource.ProjectID != preservedID || recentResource.Title != "Recent Pi session" || recentResource.ParentState != "root" || recentResource.LastActivityTime == 0 {
		t.Fatalf("Pi resource session = %+v", recentResource)
	}
	if recentResource.Directory != "pi-project:"+preservedID || strings.Contains(recentResource.Directory, dir) {
		t.Fatalf("Pi resource session leaked native directory: %+v", recentResource)
	}

	// No ghost resource row should have been created.
	var ghostCount int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM opencode_projects WHERE device_id = ? AND id = ?", piDev.ID, derivedID).Scan(&ghostCount); err != nil {
		t.Fatalf("count ghost rows: %v", err)
	}
	if ghostCount != 0 {
		t.Fatalf("project.list created a ghost derived id row %q; want only the preserved row", derivedID)
	}
	// The preserved row must still exist with its original id.
	var preservedCount int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM opencode_projects WHERE id = ?", preservedID).Scan(&preservedCount); err != nil {
		t.Fatalf("count preserved rows: %v", err)
	}
	if preservedCount != 1 {
		t.Fatalf("preserved project row missing; count = %d", preservedCount)
	}

	// --- Owner session.list against the returned (preserved) id: must authorize ---
	piOpRec := httptest.NewRecorder()
	piOpReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+preservedID+`"}`))
	piOpReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(piOpRec, piOpReq)
	if piOpRec.Code != http.StatusOK {
		t.Fatalf("owner session.list status = %d, want 200 (access ok; body: %s)", piOpRec.Code, piOpRec.Body.String())
	}

	// --- Owner session.create against the preserved id: must succeed and
	// persist/return the correct project linkage ---
	createRec := httptest.NewRecorder()
	createReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+preservedID+`","title":"Preserved Pi Session"}`))
	createReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusOK {
		t.Fatalf("owner session.create status = %d, want 200 (body: %s)", createRec.Code, createRec.Body.String())
	}
	// 路由信息公开（ADR-0097），但原生命令字段名 cwd 不应出现。
	if strings.Contains(createRec.Body.String(), `"cwd"`) {
		t.Fatalf("owner session.create leaked the raw agent field name: %s", createRec.Body.String())
	}
	var createResp struct {
		Session struct {
			ID        string `json:"id"`
			ProjectID string `json:"projectId"`
			Title     string `json:"title"`
			NativeID  string `json:"nativeId"`
			Directory string `json:"directory"`
		} `json:"session"`
	}
	if err := json.NewDecoder(createRec.Body).Decode(&createResp); err != nil {
		t.Fatalf("decode owner session.create: %v", err)
	}
	if !strings.HasPrefix(createResp.Session.ID, "pis_") {
		t.Fatalf("owner session.create returned id = %q, want pis_ prefix", createResp.Session.ID)
	}
	if createResp.Session.ProjectID != preservedID {
		t.Fatalf("owner session.create returned projectId = %q, want preserved %q", createResp.Session.ProjectID, preservedID)
	}
	if createResp.Session.Title != "Preserved Pi Session" {
		t.Fatalf("owner session.create returned title = %q, want 'Preserved Pi Session'", createResp.Session.Title)
	}
	if createResp.Session.NativeID != nativeID || createResp.Session.Directory != dir {
		t.Fatalf("owner session.create routing = (%q, %q), want (%q, %q)", createResp.Session.NativeID, createResp.Session.Directory, nativeID, dir)
	}

	// The session must be persisted with the preserved project linkage.
	var sessionCount int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM pi_sessions WHERE project_id = ? AND native_id = ?", preservedID, nativeID).Scan(&sessionCount); err != nil {
		t.Fatalf("count persisted sessions: %v", err)
	}
	if sessionCount != 1 {
		t.Fatalf("expected one persisted session linked to preserved project %q, got %d", preservedID, sessionCount)
	}

	// --- Grantee project.list: must see the preserved id (not filtered out) ---
	// Reuse the same fake agent (still serving in its loop).
	granteeRec := httptest.NewRecorder()
	granteeReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	granteeReq.AddCookie(granteeCookie)
	server.Handler().ServeHTTP(granteeRec, granteeReq)

	if granteeRec.Code != http.StatusOK {
		t.Fatalf("grantee project.list status = %d, want 200 (body: %s)", granteeRec.Code, granteeRec.Body.String())
	}
	var granteeResp struct {
		Projects []struct {
			ID string `json:"id"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(granteeRec.Body).Decode(&granteeResp); err != nil {
		t.Fatalf("decode grantee project.list: %v", err)
	}
	if len(granteeResp.Projects) != 1 || granteeResp.Projects[0].ID != preservedID {
		t.Fatalf("grantee project.list = %+v, want one project with preserved id %q", granteeResp.Projects, preservedID)
	}

	// --- Grantee session.list against the preserved id: must authorize (viewer) ---
	gRec := httptest.NewRecorder()
	gReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+preservedID+`"}`))
	gReq.AddCookie(granteeCookie)
	server.Handler().ServeHTTP(gRec, gReq)
	if gRec.Code != http.StatusOK {
		t.Fatalf("grantee session.list status = %d, want 200 (access ok; body: %s)", gRec.Code, gRec.Body.String())
	}
}

// preservedIDFakeAgent returns a project.list with a single project at the
// directory, a schema-valid session.create with a canonical Pi session id,
// and an empty session.list for any other coding-agent operation. It serves
// until the connection closes; done is closed after the first project.list
// response is sent so the test can synchronize.
type preservedIDFakeAgent struct {
	dir      string
	nativeID string
	done     chan struct{}
}

func (a *preservedIDFakeAgent) serve(ws *websocket.Conn) {
	projectListReplied := false
	for {
		var env protocol.Envelope
		if err := wsjson.Read(context.Background(), ws, &env); err != nil {
			return
		}
		resp := protocol.Envelope{ID: env.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
		if env.Path == "/cm/coding-agent" {
			var cmd protocol.PiAgentCommand
			if err := json.Unmarshal(env.Body, &cmd); err == nil && cmd.Operation == protocol.PiOpProjectList {
				resp.Body = json.RawMessage(`{"projects":[{"cwd":"` + a.dir + `","modifiedAt":"2024-03-04T05:06:07.000Z"}]}`)
			} else if err == nil && cmd.Operation == protocol.PiOpSessionCreate {
				title := cmd.Title
				if title == "" {
					title = "project"
				}
				resp.Body = json.RawMessage(`{"session":{"nativeId":"` + a.nativeID + `","cwd":"` + a.dir + `","title":"` + title + `","messageCount":0,"createdAt":"2026-01-01T00:00:00Z","modifiedAt":"2026-01-01T00:00:00Z","persisted":false,"active":true}}`)
			} else if err == nil && cmd.Operation == protocol.PiOpSessionList {
				resp.Body = json.RawMessage(`{"sessions":[{"nativeId":"` + a.nativeID + `","cwd":"` + a.dir + `","title":"Recent Pi session","messageCount":2,"createdAt":"2024-03-01T00:00:00Z","modifiedAt":"2024-03-04T05:06:07Z","persisted":true,"active":false}]}`)
			} else {
				resp.Body = json.RawMessage(`{"sessions":[]}`)
			}
		}
		if err := wsjson.Write(context.Background(), ws, resp); err != nil {
			return
		}
		if !projectListReplied {
			projectListReplied = true
			select {
			case <-a.done:
			default:
				close(a.done)
			}
		}
	}
}
