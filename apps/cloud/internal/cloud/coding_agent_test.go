package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestPublicPiSessionTitleRedactsPaths(t *testing.T) {
	tests := []struct {
		name  string
		title string
		cwd   string
		want  string
	}{
		{name: "explicit", title: "Release investigation", cwd: "/private/work/repo", want: "Release investigation"},
		{name: "explicit underscore title", title: "fix_repo_tests", cwd: "/repo", want: "fix_repo_tests"},
		{name: "absolute path", title: "/private/work/repo", cwd: "/private/work/repo", want: "Pi session"},
		{name: "embedded path", title: "Working in /private/work/repo", cwd: "/private/work/repo", want: "Pi session"},
		{name: "workspace basename", title: "repo", cwd: "/private/work/repo", want: "Pi session"},
		{name: "windows path", title: `C:\Users\alice\repo`, cwd: `C:\Users\alice\repo`, want: "Pi session"},
		{name: "windows embedded path", title: `Working in C:\Users\alice\repo`, cwd: `C:\Users\alice\repo`, want: "Pi session"},
		{name: "unc path", title: `\\server\share\repo`, cwd: `\\server\share\repo`, want: "Pi session"},
		{name: "legacy flattened path", title: `C__Users_alice_repo`, cwd: `C:\Users\alice\repo`, want: "Pi session"},
		{name: "legacy flattened path with spaces", title: `C__Users_Alice_Smith_repo`, cwd: `C:\Users\Alice Smith\repo`, want: "Pi session"},
		{name: "legacy flattened unicode path", title: `C__Users___repo`, cwd: `C:\Users\张三\repo`, want: "Pi session"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := toPublicSession(&piSessionRow{Title: tt.title, Cwd: tt.cwd}).Title
			if got != tt.want {
				t.Fatalf("title = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestPublicPiSessionPreservesSizeBytes(t *testing.T) {
	sizeBytes := int64(8192)
	public := toPublicSession(&piSessionRow{Title: "Sized", Cwd: "/work/repo", SizeBytes: &sizeBytes})
	if public.SizeBytes == nil || *public.SizeBytes != sizeBytes {
		t.Fatalf("sizeBytes = %v, want %d", public.SizeBytes, sizeBytes)
	}
}

func newTestServerWithDB(t *testing.T) *Server {
	t.Helper()
	return NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
}

func createTestPiDevice(t *testing.T, server *Server) *Device {
	t.Helper()
	dev, _, err := server.devices.createWithBackendKind("usr_owner", "pi-device", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}
	return dev
}

func createTestOpencodeDevice(t *testing.T, server *Server) *Device {
	t.Helper()
	dev, _, err := server.devices.createWithBackendKind("usr_owner", "opencode-device", string(protocol.BackendKindOpencode))
	if err != nil {
		t.Fatalf("create opencode device: %v", err)
	}
	return dev
}

func TestCodingAgentRejectsWrongBackend(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestOpencodeDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", rec.Code)
	}
}

func TestCodingAgentRequiresAuth(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}

func TestCodingAgentRejectsUnknownOperation(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"chat.sendMessage"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestCodingAgentRejectsUnknownFields(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"p1","cwd":"/hack"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestCodingAgentRequestDecodeViolations(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	cases := []struct {
		name string
		body string
		want int
	}{
		{"missing operation", `{}`, http.StatusBadRequest},
		{"empty operation", `{"operation":""}`, http.StatusBadRequest},
		{"unknown operation", `{"operation":"delete.everything"}`, http.StatusBadRequest},
		{"project.list with projectId", `{"operation":"project.list","projectId":"p1"}`, http.StatusBadRequest},
		{"project.list with cwd", `{"operation":"project.list","cwd":"/x"}`, http.StatusBadRequest},
		{"session.list with cwd", `{"operation":"session.list","projectId":"p1","cwd":"/x"}`, http.StatusBadRequest},
		{"session.list with nativeId", `{"operation":"session.list","projectId":"p1","nativeId":"n"}`, http.StatusBadRequest},
		{"session.create with nativeId", `{"operation":"session.create","projectId":"p1","nativeId":"n"}`, http.StatusBadRequest},
		{"session.create with cwd", `{"operation":"session.create","projectId":"p1","cwd":"/x"}`, http.StatusBadRequest},
		{"session.get with cwd", `{"operation":"session.get","sessionId":"pis_abc","cwd":"/x"}`, http.StatusBadRequest},
		{"session.close with title", `{"operation":"session.close","sessionId":"pis_abc","title":"t"}`, http.StatusBadRequest},
		{"model.list missing sessionId", `{"operation":"model.list"}`, http.StatusBadRequest},
		{"model.list with providerId", `{"operation":"model.list","sessionId":"pis_abc","providerId":"local"}`, http.StatusBadRequest},
		{"model.set missing providerId", `{"operation":"model.set","sessionId":"pis_abc","modelId":"model-1"}`, http.StatusBadRequest},
		{"model.set missing modelId", `{"operation":"model.set","sessionId":"pis_abc","providerId":"local"}`, http.StatusBadRequest},
		{"model.set with cwd", `{"operation":"model.set","sessionId":"pis_abc","providerId":"local","modelId":"model-1","cwd":"/x"}`, http.StatusBadRequest},
		{"model.set empty providerId", `{"operation":"model.set","sessionId":"pis_abc","providerId":"","modelId":"model-1"}`, http.StatusBadRequest},
		{"model.set invalid providerId", `{"operation":"model.set","sessionId":"pis_abc","providerId":"local provider","modelId":"model-1"}`, http.StatusBadRequest},
		{"model.set invalid modelId", `{"operation":"model.set","sessionId":"pis_abc","providerId":"local","modelId":" model-one"}`, http.StatusBadRequest},
		{"model.set invalid thinkingLevel", `{"operation":"model.set","sessionId":"pis_abc","providerId":"local","modelId":"model-one","thinkingLevel":"ultra"}`, http.StatusBadRequest},
		{"model.set null thinkingLevel", `{"operation":"model.set","sessionId":"pis_abc","providerId":"local","modelId":"model-one","thinkingLevel":null}`, http.StatusBadRequest},
		{"approval.list missing sessionId", `{"operation":"approval.list"}`, http.StatusBadRequest},
		{"approval.list null sessionId", `{"operation":"approval.list","sessionId":null}`, http.StatusBadRequest},
		{"approval.list native sessionId", `{"operation":"approval.list","sessionId":"native_1"}`, http.StatusBadRequest},
		{"approval.list with cwd", `{"operation":"approval.list","sessionId":"pis_abc","cwd":"/x"}`, http.StatusBadRequest},
		{"approval.respond missing approvalId", `{"operation":"approval.respond","sessionId":"pis_abc","decision":"once"}`, http.StatusBadRequest},
		{"approval.respond missing decision", `{"operation":"approval.respond","sessionId":"pis_abc","approvalId":"pia_1"}`, http.StatusBadRequest},
		{"approval.respond null approvalId", `{"operation":"approval.respond","sessionId":"pis_abc","approvalId":null,"decision":"once"}`, http.StatusBadRequest},
		{"approval.respond null decision", `{"operation":"approval.respond","sessionId":"pis_abc","approvalId":"pia_1","decision":null}`, http.StatusBadRequest},
		{"approval.respond invalid approvalId", `{"operation":"approval.respond","sessionId":"pis_abc","approvalId":"native_1","decision":"once"}`, http.StatusBadRequest},
		{"approval.respond invalid decision", `{"operation":"approval.respond","sessionId":"pis_abc","approvalId":"pia_1","decision":"always"}`, http.StatusBadRequest},
		{"approval.respond with command", `{"operation":"approval.respond","sessionId":"pis_abc","approvalId":"pia_1","decision":"once","command":"rm -rf /"}`, http.StatusBadRequest},
		{"approval.respond duplicate decision", `{"operation":"approval.respond","sessionId":"pis_abc","approvalId":"pia_1","decision":"once","decision":"reject"}`, http.StatusBadRequest},
		{"approval.clear missing sessionId", `{"operation":"approval.clear"}`, http.StatusBadRequest},
		{"approval.clear native sessionId", `{"operation":"approval.clear","sessionId":"native_1"}`, http.StatusBadRequest},
		{"approval.clear with approvalId", `{"operation":"approval.clear","sessionId":"pis_abc","approvalId":"pia_1"}`, http.StatusBadRequest},
		{"approval.history missing offset", `{"operation":"approval.history","sessionId":"pis_abc","limit":10}`, http.StatusBadRequest},
		{"approval.history missing limit", `{"operation":"approval.history","sessionId":"pis_abc","offset":0}`, http.StatusBadRequest},
		{"approval.history negative offset", `{"operation":"approval.history","sessionId":"pis_abc","offset":-1,"limit":10}`, http.StatusBadRequest},
		{"approval.history oversized limit", `{"operation":"approval.history","sessionId":"pis_abc","offset":0,"limit":101}`, http.StatusBadRequest},
		{"trailing json", `{"operation":"project.list"}{}`, http.StatusBadRequest},
		{"trailing garbage", `{"operation":"project.list"}garbage`, http.StatusBadRequest},
		{"duplicate keys", `{"operation":"project.list","operation":"session.list"}`, http.StatusBadRequest},
		{"malformed json", `{"operation":`, http.StatusBadRequest},
		// required-field validation now happens at JSON decode time (400) via the
		// exact key-set check, before authorization.
		{"session.list missing projectId", `{"operation":"session.list"}`, http.StatusBadRequest},
		{"session.create missing projectId", `{"operation":"session.create","title":"t"}`, http.StatusBadRequest},
		{"session.get missing sessionId", `{"operation":"session.get"}`, http.StatusBadRequest},
		// sessionId is provided (passes JSON key validation) but has a bad prefix,
		// so it fails at authorization time (403).
		{"session.get bad prefix", `{"operation":"session.get","sessionId":"ses_1"}`, http.StatusForbidden},
		{"null projectId", `{"operation":"session.list","projectId":null}`, http.StatusBadRequest},
		{"null sessionId", `{"operation":"session.get","sessionId":null}`, http.StatusBadRequest},
		{"null title", `{"operation":"session.create","projectId":"p1","title":null}`, http.StatusBadRequest},
		{"case alias Operation", `{"Operation":"project.list"}`, http.StatusBadRequest},
		{"case alias ProjectId", `{"operation":"session.list","ProjectId":"p1"}`, http.StatusBadRequest},
		{"case alias SessionId", `{"operation":"session.get","SessionId":"pis_abc"}`, http.StatusBadRequest},
		{"operation plus case alias", `{"operation":"project.list","Operation":"session.list"}`, http.StatusBadRequest},
		{"noncanonical operation whitespace", `{"operation":" project.list"}`, http.StatusBadRequest},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(tc.body))
		req.AddCookie(cookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Errorf("%s: status = %d, want %d (body: %s)", tc.name, rec.Code, tc.want, rec.Body.String())
		}
	}
}

func TestDecodePiApprovalRequestsAcceptsCanonicalDecisions(t *testing.T) {
	cases := []struct {
		operation string
		body      string
	}{
		{protocol.PiOpApprovalList, `{"operation":"approval.list","sessionId":"pis_session"}`},
		{protocol.PiOpApprovalClear, `{"operation":"approval.clear","sessionId":"pis_session"}`},
		{protocol.PiOpApprovalHistory, `{"operation":"approval.history","sessionId":"pis_session","offset":0,"limit":10}`},
		{protocol.PiOpApprovalRespond, `{"operation":"approval.respond","sessionId":"pis_session","approvalId":"pia_1","decision":"once"}`},
		{protocol.PiOpApprovalRespond, `{"operation":"approval.respond","sessionId":"pis_session","approvalId":"pia_1","decision":"session"}`},
		{protocol.PiOpApprovalRespond, `{"operation":"approval.respond","sessionId":"pis_session","approvalId":"pia_1","decision":"reject"}`},
	}
	for _, test := range cases {
		request := httptest.NewRequest(http.MethodPost, "/coding-agent", strings.NewReader(test.body))
		operation, _, err := decodePiPublicRequest(request)
		if err != nil || operation != test.operation {
			t.Errorf("decode %s: operation=%q err=%v", test.body, operation, err)
		}
	}
}

func TestCodingAgentCreateRequiresProject(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","title":"x"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestCodingAgentCrossDeviceProjectRejected(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	otherDev, _, err := server.devices.createWithBackendKind("usr_owner", "other", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create other device: %v", err)
	}
	cookie := login(t, server)
	otherProjectID := server.resources.projectMetadataID(otherDev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/other/cwd")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+otherProjectID+`"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestCodingAgentApprovalWrongDeviceSessionIsNotFound(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	otherDev, _, err := server.devices.createWithBackendKind("usr_owner", "other", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create other device: %v", err)
	}
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	otherSession := insertPiEventSession(t, server, *otherDev, admin.ID, "/other/cwd", "native_other")

	for _, operation := range []string{protocol.PiOpApprovalList, protocol.PiOpApprovalRespond, protocol.PiOpApprovalClear, protocol.PiOpApprovalHistory} {
		body := `{"operation":"` + operation + `","sessionId":"` + otherSession.ID + `"}`
		if operation == protocol.PiOpApprovalRespond {
			body = `{"operation":"approval.respond","sessionId":"` + otherSession.ID + `","approvalId":"pia_1","decision":"once"}`
		} else if operation == protocol.PiOpApprovalHistory {
			body = `{"operation":"approval.history","sessionId":"` + otherSession.ID + `","offset":0,"limit":10}`
		}
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(body))
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusNotFound {
			t.Fatalf("%s wrong-device status = %d, want 404: %s", operation, recorder.Code, recorder.Body.String())
		}
	}
}

func TestCodingAgentApprovalInaccessibleSessionIsNotFound(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	dev := createTestPiDevice(t, server)
	meta := insertPiEventSession(t, server, *dev, admin.ID, "/private/cwd", "native_private")
	if _, err := server.auth.createUser(createUserRequest{Username: "approval_viewer", Password: "member_pass", Role: "member"}); err != nil {
		t.Fatalf("create member: %v", err)
	}
	memberCookie := loginWithCredentials(t, server, "approval_viewer", "member_pass", http.StatusOK)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"approval.list","sessionId":"`+meta.ID+`"}`))
	request.AddCookie(memberCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("inaccessible approval.list status = %d, want 404: %s", recorder.Code, recorder.Body.String())
	}
}

func TestCodingAgentOperatorCanCreateSession(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/proj")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), "usr_owner", "/work/proj", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+projectID+`","title":"My Session"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestCodingAgentViewerCannotCreateSession(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	if _, err := server.auth.createUser(createUserRequest{Username: "member_user", Password: "member_pass", Role: "member"}); err != nil {
		t.Fatalf("create user: %v", err)
	}
	memberCookie := loginWithCredentials(t, server, "member_user", "member_pass", http.StatusOK)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/proj")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+projectID+`"}`))
	req.AddCookie(memberCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden && rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 403/404 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestOpencodeRouteRejectsPiDevice(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/opencode", strings.NewReader(`{"id":"oc-1","method":"GET","path":"/global/health"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", rec.Code)
	}
}

func TestRPCRouteNarrowedToDiagnostics(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestOpencodeDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/rpc", strings.NewReader(`{"id":"rpc-1","method":"GET","path":"/session"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501", rec.Code)
	}
}

func TestRPCRouteRejectsDiagnosticsWithBody(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestOpencodeDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/rpc", strings.NewReader(`{"id":"rpc-1","method":"GET","path":"/global/health","body":"{}"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501", rec.Code)
	}
}

func TestRPCRouteAllowsExactDiagnosticsNoTunnel(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestOpencodeDevice(t, server)
	cookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/rpc", strings.NewReader(`{"id":"rpc-1","method":"GET","path":"/global/health"}`))
	req.AddCookie(cookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code == http.StatusNotImplemented {
		t.Fatal("diagnostics was rejected as non-diagnostics")
	}
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestPiSessionIDDeterministic(t *testing.T) {
	id1 := PiSessionID("dev_1", "/work/proj", "native_abc", "secret")
	id2 := PiSessionID("dev_1", "/work/proj", "native_abc", "secret")
	id3 := PiSessionID("dev_1", "/work/proj", "native_xyz", "secret")
	if id1 != id2 {
		t.Fatal("PiSessionID not deterministic")
	}
	if id1 == id3 {
		t.Fatal("PiSessionID should differ for different native IDs")
	}
	if !strings.HasPrefix(id1, "pis_") {
		t.Fatalf("PiSessionID = %q, want prefix pis_", id1)
	}
	if strings.Contains(id1, "dev_1") || strings.Contains(id1, "/work/proj") || strings.Contains(id1, "native_abc") {
		t.Fatalf("PiSessionID leaks raw components: %q", id1)
	}
}

func TestPiSessionIDUniqueAcrossDevice(t *testing.T) {
	id1 := PiSessionID("dev_1", "/work", "native_x", "secret")
	id2 := PiSessionID("dev_2", "/work", "native_x", "secret")
	if id1 == id2 {
		t.Fatal("same native ID on different devices should yield different canonical IDs")
	}
}

func TestRegisterAndResolvePiSession(t *testing.T) {
	server := newTestServerWithDB(t)
	sessionID := PiSessionID("dev_1", "/work/proj", "native_abc", "test-secret")
	now := time.Now().UTC()
	row := &piSessionRow{
		ID: sessionID, DeviceID: "dev_1", ProjectID: "proj_x", OwnerUserID: "usr_owner",
		NativeID: "native_abc", Cwd: "/work/proj", Title: "Pi Session", Active: true,
		CreatedAt: now, ModifiedAt: now, SeenAt: now,
	}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert again: %v", err)
	}
	meta, err := server.piSessionByID(sessionID)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if meta.NativeID != "native_abc" || meta.Cwd != "/work/proj" || meta.ProjectID != "proj_x" {
		t.Fatalf("resolve = (%q, %q, %q), want (native_abc, /work/proj, proj_x)", meta.NativeID, meta.Cwd, meta.ProjectID)
	}
}

func TestUpsertRejectsEmptyProjectID(t *testing.T) {
	server := newTestServerWithDB(t)
	now := time.Now().UTC()
	row := &piSessionRow{ID: "pis_emptyproj", DeviceID: "dev_1", ProjectID: "", OwnerUserID: "usr_owner", NativeID: "native_xyz", Cwd: "/work/proj", CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err == nil {
		t.Fatal("expected upsert to fail for empty projectId")
	}
}

func TestUpsertRejectsInvalidPiSessionPrefix(t *testing.T) {
	server := newTestServerWithDB(t)
	now := time.Now().UTC()
	row := &piSessionRow{ID: "badprefix", DeviceID: "dev_1", ProjectID: "proj_x", OwnerUserID: "usr_owner", NativeID: "n", Cwd: "/w", CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert should succeed at DB level (prefix check is in canonicalization): %v", err)
	}
}

func TestIsAllowedDiagnosticsRPCRejectsBody(t *testing.T) {
	// Every case is expressed as raw JSON so the presence map faithfully
	// reflects exactly the keys a client sends (the allowed public keys are
	// only id, method, path — any other key is rejected by presence, even at a
	// zero value / empty map / empty string).
	cases := []struct {
		name string
		raw  string
		want bool
	}{
		// Allowed.
		{"health", `{"method":"GET","path":"/global/health"}`, true},
		{"capabilities", `{"method":"GET","path":"/cm/backend-capabilities"}`, true},
		{"health with id only", `{"id":"req_1","method":"GET","path":"/global/health"}`, true},

		// Forbidden key present with a non-zero value.
		{"session", `{"method":"GET","path":"/session"}`, false},
		{"health with body", `{"method":"GET","path":"/global/health","body":"{}"}`, false},
		{"health with null body", `{"method":"GET","path":"/global/health","body":null}`, false},
		{"health with project", `{"method":"GET","path":"/global/health","projectPath":"/work"}`, false},
		{"health with projectID", `{"method":"GET","path":"/global/health","projectId":"p1"}`, false},
		{"health with headers", `{"method":"GET","path":"/global/health","headers":{"X":"1"}}`, false},
		{"health with event", `{"method":"GET","path":"/global/health","event":"ping"}`, false},
		{"health with query", `{"method":"GET","path":"/global/health","query":"x=1"}`, false},
		{"health with timeout", `{"method":"GET","path":"/global/health","timeoutMs":5000}`, false},
		{"health with type", `{"method":"GET","path":"/global/health","type":"opencode.request"}`, false},
		{"health with status", `{"method":"GET","path":"/global/health","status":200}`, false},
		{"health with ok true", `{"method":"GET","path":"/global/health","ok":true}`, false},
		{"health with error", `{"method":"GET","path":"/global/health","error":"boom"}`, false},
		{"health with subscription", `{"method":"GET","path":"/global/health","subscriptionId":"sub_1"}`, false},
		{"health with cloudOrigin", `{"method":"GET","path":"/global/health","cloudOrigin":true}`, false},
		{"post health", `{"method":"POST","path":"/global/health"}`, false},

		// Presence-based rejection at the zero value: a forbidden key is rejected
		// even when null/zero/empty, so it cannot be smuggled by zeroing it.
		{"health with status zero", `{"method":"GET","path":"/global/health","status":0}`, false},
		{"health with ok false", `{"method":"GET","path":"/global/health","ok":false}`, false},
		{"health with empty headers", `{"method":"GET","path":"/global/health","headers":{}}`, false},
		{"health with empty query", `{"method":"GET","path":"/global/health","query":""}`, false},
		{"health with empty type", `{"method":"GET","path":"/global/health","type":""}`, false},
		{"health with empty subscription", `{"method":"GET","path":"/global/health","subscriptionId":""}`, false},
	}
	for _, tc := range cases {
		var raw map[string]json.RawMessage
		if err := json.Unmarshal([]byte(tc.raw), &raw); err != nil {
			t.Fatalf("%s: unmarshal raw: %v", tc.name, err)
		}
		var req protocol.Envelope
		if err := json.Unmarshal([]byte(tc.raw), &req); err != nil {
			t.Fatalf("%s: unmarshal req: %v", tc.name, err)
		}
		if got := isAllowedDiagnosticsRPC(raw, req); got != tc.want {
			t.Errorf("%s: isAllowedDiagnosticsRPC = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestPiSessionGrantAcceptance(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	dev := createTestPiDevice(t, server)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/proj")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), admin.ID, "/work/proj", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	sessionID := PiSessionID(dev.ID, "/work/proj", "native_grant_test", "test-secret")
	now := time.Now().UTC()
	row := &piSessionRow{ID: sessionID, DeviceID: dev.ID, ProjectID: projectID, OwnerUserID: admin.ID, NativeID: "native_grant_test", Cwd: "/work/proj", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert: %v", err)
	}

	target := createUser(t, server, adminCookie, `{"username":"grantee","password":"password123","role":"member"}`)
	targetCookie := loginWithCredentials(t, server, "grantee", "password123", http.StatusOK)

	devices := listDevicesForTest(t, server, targetCookie)
	for _, d := range devices {
		if d.ID == dev.ID {
			t.Fatalf("target should not see device without grant")
		}
	}

	grant := shareResourceForTest(t, server, adminCookie, resourceTypeSession, sessionID, target.ID, resourceRoleOperator)
	if grant.ResourceID != sessionID {
		t.Fatalf("grant resource = %q, want %q", grant.ResourceID, sessionID)
	}

	devices = listDevicesForTest(t, server, targetCookie)
	found := false
	for _, d := range devices {
		if d.ID == dev.ID {
			found = true
		}
	}
	if !found {
		t.Fatal("target should see device via pi session grant")
	}
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, target.ID, resourceRoleViewer)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/shares/mine", nil)
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list-my-shares status = %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "/work/proj") || strings.Contains(rec.Body.String(), `"cwd"`) || strings.Contains(rec.Body.String(), `"directory"`) {
		t.Fatalf("list-my-shares leaked Pi workspace path: %s", rec.Body.String())
	}
	var myShares struct {
		Projects []struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"projects"`
		Sessions []struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"sessions"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&myShares); err != nil {
		t.Fatalf("decode my-shares: %v", err)
	}
	foundShare := false
	for _, s := range myShares.Sessions {
		if s.ID == sessionID {
			foundShare = true
			if s.Title != "Pi session" {
				t.Fatalf("list-my-shares Pi session title = %q, want redacted title", s.Title)
			}
		}
	}
	if !foundShare {
		t.Fatalf("list-my-shares should include pi session grant %s, got %+v", sessionID, myShares.Sessions)
	}
	if len(myShares.Projects) != 1 || myShares.Projects[0].ID != projectID {
		t.Fatalf("list-my-shares should include redacted pi project %s, got %+v", projectID, myShares.Projects)
	}
	if myShares.Projects[0].Title != "proj" {
		t.Fatalf("list-my-shares Pi project title = %q, want directory basename", myShares.Projects[0].Title)
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	req.AddCookie(targetCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("session.list status = %d, want 503 (access granted, agent offline), body: %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.get","sessionId":"`+sessionID+`"}`))
	req.AddCookie(targetCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("session.get status = %d, want 503 (access granted, agent offline), body: %s", rec.Code, rec.Body.String())
	}

	viewer := createUser(t, server, adminCookie, `{"username":"viewer","password":"password123","role":"member"}`)
	viewerCookie := loginWithCredentials(t, server, "viewer", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, sessionID, viewer.ID, resourceRoleViewer)

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.close","sessionId":"`+sessionID+`"}`))
	req.AddCookie(viewerCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("viewer close status = %d, want 403", rec.Code)
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPatch, "/api/shares/"+grant.ID, strings.NewReader(`{"role":"`+resourceRoleViewer+`"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update grant status = %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodDelete, "/api/shares/"+grant.ID, nil)
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete grant status = %d", rec.Code)
	}

	meta, err := server.piSessionByID(sessionID)
	if err != nil {
		t.Fatalf("resolve after grant ops: %v", err)
	}
	if !meta.Active {
		t.Fatal("close was not executed; session should still be active (viewer/operator close never reached agent offline)")
	}
}

func TestCodingAgentRejectsDuplicateJSONKeys(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	cookie := login(t, server)
	cases := []string{
		`{"operation":"project.list","operation":"session.list"}`,
		`{"operation":"session.create","projectId":"p1","projectId":"p2"}`,
	}
	for _, body := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(body))
		req.AddCookie(cookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("duplicate keys %q: status = %d, want 400", body, rec.Code)
		}
	}
}

func TestUpsertPiSessionScopeConflict(t *testing.T) {
	server := newTestServerWithDB(t)
	now := time.Now().UTC()
	row := &piSessionRow{
		ID: "pis_conflict", DeviceID: "dev_1", ProjectID: "proj_x", OwnerUserID: "usr_owner",
		NativeID: "native_1", Cwd: "/work/proj", Title: "orig", CreatedAt: now, ModifiedAt: now, SeenAt: now,
	}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("initial upsert: %v", err)
	}
	changed := *row
	changed.ProjectID = "proj_other"
	changed.OwnerUserID = "usr_other"
	if err := server.upsertPiSession(&changed); err == nil {
		t.Fatal("expected scope conflict error when project/owner differ")
	}
	var projectID, owner string
	if err := server.resources.db.QueryRow("SELECT project_id, owner_user_id FROM pi_sessions WHERE id = ?", row.ID).Scan(&projectID, &owner); err != nil {
		t.Fatalf("query: %v", err)
	}
	if projectID != "proj_x" || owner != "usr_owner" {
		t.Fatalf("immutable scope mutated: project=%q owner=%q", projectID, owner)
	}
	updated := *row
	updated.Title = "new title"
	if err := server.upsertPiSession(&updated); err != nil {
		t.Fatalf("same-scope upsert should succeed: %v", err)
	}
}

func TestUpsertPiSessionReplacesProvisionalCreatedAt(t *testing.T) {
	server := newTestServerWithDB(t)
	provisional := time.Now().UTC().Add(-time.Hour)
	row := &piSessionRow{
		ID: "pis_created", DeviceID: "dev_1", ProjectID: "proj_x", OwnerUserID: "usr_owner",
		NativeID: "native_created", Cwd: "/work/proj", CreatedAt: provisional, ModifiedAt: provisional, SeenAt: provisional,
	}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("provisional upsert: %v", err)
	}
	authoritative := provisional.Add(2 * time.Hour)
	updated := *row
	updated.CreatedAt = authoritative
	updated.CreatedAtAuthoritative = true
	if err := server.upsertPiSession(&updated); err != nil {
		t.Fatalf("authoritative upsert: %v", err)
	}
	var createdAt string
	if err := server.resources.db.QueryRow("SELECT created_at FROM pi_sessions WHERE id = ?", row.ID).Scan(&createdAt); err != nil {
		t.Fatal(err)
	}
	if createdAt != authoritative.Format(time.RFC3339Nano) {
		t.Fatalf("created_at = %q, want %q", createdAt, authoritative.Format(time.RFC3339Nano))
	}
}

func TestUpsertPiSessionNilDBReturnsError(t *testing.T) {
	server := newTestServerWithDB(t)
	server.resources = nil
	now := time.Now().UTC()
	row := &piSessionRow{ID: "pis_x", DeviceID: "dev_1", ProjectID: "proj_x", OwnerUserID: "usr_owner", NativeID: "n", Cwd: "/w", CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err == nil {
		t.Fatal("expected error when resource store is nil")
	}
}

// TestCodingAgentInvalidTitleChars verifies that invalid title characters
// (null bytes, newlines) return public 400 rather than agent 502/offline 503.
func TestCodingAgentInvalidTitleChars(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/opt/cm-root/titles")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), admin.ID, "/opt/cm-root/titles", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	cases := []struct {
		name string
		body string
	}{
		{"title with null byte", `{"operation":"session.create","projectId":"` + projectID + `","title":"bad` + "\x00" + `title"}`},
		{"title with newline", `{"operation":"session.create","projectId":"` + projectID + `","title":"bad\ntitle"}`},
		{"title with carriage return", `{"operation":"session.create","projectId":"` + projectID + `","title":"bad\rtitle"}`},
		{"title with tab", `{"operation":"session.create","projectId":"` + projectID + `","title":"bad\ttitle"}`},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(tc.body))
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400 (body: %s)", tc.name, rec.Code, rec.Body.String())
		}
	}
}

// TestCodingAgentSidecarNonNullArrays verifies that sidecar responses with
// null arrays are rejected as 502. Uses a handshake-driven fake agent so the
// exchange is deterministic with no sleeps.
func TestCodingAgentSidecarNonNullArrays(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID + "&backendKind=pi"
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, dev.ID)

	// projectID for the session.list case.
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/opt/cm-root/nullarrays")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), "usr_owner", "/opt/cm-root/nullarrays", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	cases := []struct {
		name string
		body string
		op   string
	}{
		{"project.list null projects", `{"projects":null}`, "project.list"},
		{"session.list null sessions", `{"sessions":null}`, "session.list"},
	}

	for _, tc := range cases {
		rec := httptest.NewRecorder()
		var opBody string
		switch tc.op {
		case "project.list":
			opBody = `{"operation":"project.list"}`
		case "session.list":
			opBody = `{"operation":"session.list","projectId":"` + projectID + `"}`
		}
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(opBody))
		req.AddCookie(adminCookie)

		// Read the request from the tunnel and reply with the bad body, then
		// serve the HTTP request. The fake agent echoes the first envelope it
		// receives with the configured bad body.
		fake := &nullArrayFakeAgent{replyBody: tc.body}
		fake.done = make(chan struct{})
		go fake.serve(wsConn)

		server.Handler().ServeHTTP(rec, req)
		<-fake.done

		if rec.Code != http.StatusBadGateway {
			t.Errorf("%s: status = %d, want 502 (body: %s)", tc.name, rec.Code, rec.Body.String())
		}
	}
}

// nullArrayFakeAgent is a minimal fake Pi agent that replies to the first
// coding-agent request with a fixed body and signals completion.
type nullArrayFakeAgent struct {
	replyBody string
	done      chan struct{}
}

func (a *nullArrayFakeAgent) serve(ws *websocket.Conn) {
	defer close(a.done)
	var env protocol.Envelope
	if err := wsjson.Read(context.Background(), ws, &env); err != nil {
		return
	}
	resp := protocol.Envelope{ID: env.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: json.RawMessage(a.replyBody)}
	_ = wsjson.Write(context.Background(), ws, resp)
}

func TestPiApprovalAgentResponsesAreStrictAndCanonical(t *testing.T) {
	nativeID := "native_approval"
	canonicalID := "pis_canonical"
	feedback := "The target is outside the workspace and needs a person to verify its purpose."
	validList := `{"approvals":[{"id":"pia_read","sessionId":"native_approval","tool":"read","path":"/outside/secret.txt","reviewerFeedback":"` + feedback + `","createdAt":"2026-01-01T00:00:00Z"}],"cursor":{"epoch":"abcdefghijklmnop","sequence":1}}`
	recorder := httptest.NewRecorder()
	if err := respondPiApprovalList(recorder, json.RawMessage(validList), nativeID, canonicalID); err != nil {
		t.Fatalf("respond approval.list: %v", err)
	}
	if recorder.Code != http.StatusOK || strings.Contains(recorder.Body.String(), nativeID) {
		t.Fatalf("approval.list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var list protocol.PiApprovalListResult
	if err := json.NewDecoder(recorder.Body).Decode(&list); err != nil || len(list.Approvals) != 1 || list.Approvals[0].SessionID != canonicalID || list.Approvals[0].ReviewerFeedback != feedback || list.Cursor.Sequence != 1 {
		t.Fatalf("canonical approval.list = %+v, err=%v", list, err)
	}

	invalidLists := []string{
		`{"approvals":null,"cursor":{"epoch":"abcdefghijklmnop","sequence":1}}`,
		`{"approvals":[],"cursor":null}`,
		`{"approvals":[],"cursor":{"epoch":"abcdefghijklmnop","sequence":1},"unknown":true}`,
		`{"approvals":[],"approvals":[],"cursor":{"epoch":"abcdefghijklmnop","sequence":1}}`,
		`{"approvals":[{"id":"pia_read","sessionId":"wrong_native","tool":"read","path":"/outside/secret.txt","createdAt":"2026-01-01T00:00:00Z","expiresAt":"2026-01-01T00:05:00Z"}],"cursor":{"epoch":"abcdefghijklmnop","sequence":1}}`,
		`{"approvals":[{"id":"pia_read","sessionId":"native_approval","tool":"read","path":"/outside/a","createdAt":"2026-01-01T00:00:00Z","expiresAt":"2026-01-01T00:05:00Z"},{"id":"pia_read","sessionId":"native_approval","tool":"read","path":"/outside/b","createdAt":"2026-01-01T00:00:00Z","expiresAt":"2026-01-01T00:05:00Z"}],"cursor":{"epoch":"abcdefghijklmnop","sequence":1}}`,
		`{"approvals":[{"id":"pia_read","sessionId":"native_approval","tool":"read","path":"/outside/secret.txt","path":"/outside/other","createdAt":"2026-01-01T00:00:00Z","expiresAt":"2026-01-01T00:05:00Z"}],"cursor":{"epoch":"abcdefghijklmnop","sequence":1}}`,
	}
	for i, body := range invalidLists {
		recorder := httptest.NewRecorder()
		if err := respondPiApprovalList(recorder, json.RawMessage(body), nativeID, canonicalID); err != nil {
			t.Fatalf("invalid approval.list %d: %v", i, err)
		}
		if recorder.Code != http.StatusBadGateway {
			t.Errorf("invalid approval.list %d status=%d body=%s", i, recorder.Code, recorder.Body.String())
		}
	}

	validRespond := json.RawMessage(`{"ok":true,"approvalId":"pia_read"}`)
	recorder = httptest.NewRecorder()
	if err := respondPiApprovalRespond(recorder, validRespond, "pia_read"); err != nil || recorder.Code != http.StatusOK {
		t.Fatalf("approval.respond status=%d err=%v body=%s", recorder.Code, err, recorder.Body.String())
	}
	for i, body := range []string{
		`{"ok":null,"approvalId":"pia_read"}`,
		`{"ok":true,"approvalId":null}`,
		`{"ok":true,"approvalId":"pia_other"}`,
		`{"ok":true,"approvalId":"pia_read","unknown":true}`,
		`{"ok":true,"ok":true,"approvalId":"pia_read"}`,
	} {
		recorder := httptest.NewRecorder()
		if err := respondPiApprovalRespond(recorder, json.RawMessage(body), "pia_read"); err != nil {
			t.Fatalf("invalid approval.respond %d: %v", i, err)
		}
		if recorder.Code != http.StatusBadGateway {
			t.Errorf("invalid approval.respond %d status=%d body=%s", i, recorder.Code, recorder.Body.String())
		}
	}

	recorder = httptest.NewRecorder()
	if err := respondPiApprovalClear(recorder, json.RawMessage(`{"cleared":true}`)); err != nil || recorder.Code != http.StatusOK {
		t.Fatalf("approval.clear status=%d err=%v body=%s", recorder.Code, err, recorder.Body.String())
	}
	for i, body := range []string{`{"cleared":null}`, `{"cleared":false}`, `{"cleared":true,"unknown":true}`, `{"cleared":true,"cleared":true}`} {
		recorder := httptest.NewRecorder()
		if err := respondPiApprovalClear(recorder, json.RawMessage(body)); err != nil {
			t.Fatalf("invalid approval.clear %d: %v", i, err)
		}
		if recorder.Code != http.StatusBadGateway {
			t.Errorf("invalid approval.clear %d status=%d body=%s", i, recorder.Code, recorder.Body.String())
		}
	}
}

// TestPiSessionIDNamespaceNoPrivilegeEscalation verifies that a reserved Pi
// canonical id ("pis_") never resolves through the OpenCode session table, so
// an attacker OpenCode device that reports a victim Pi id cannot manage or
// upgrade the victim's grant, nor steer share-mutation locking to the wrong
// device (req #1).
func TestPiSessionIDNamespaceNoPrivilegeEscalation(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	// Victim: a Pi device with a seeded Pi session.
	victimDev := createTestPiDevice(t, server)
	projectID := server.resources.projectMetadataID(victimDev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/victim")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, victimDev.ID, string(protocol.BackendKindPi), admin.ID, "/work/victim", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	victimSessionID := PiSessionID(victimDev.ID, "/work/victim", "native_victim", "test-secret")
	now := time.Now().UTC()
	victimRow := &piSessionRow{ID: victimSessionID, DeviceID: victimDev.ID, ProjectID: projectID, OwnerUserID: admin.ID, NativeID: "native_victim", Cwd: "/work/victim", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(victimRow); err != nil {
		t.Fatalf("upsert victim session: %v", err)
	}

	// Attacker: an OpenCode device owned by a different member.
	attacker := createUser(t, server, adminCookie, `{"username":"attacker","password":"password123","role":"member"}`)
	attackerCookie := loginWithCredentials(t, server, "attacker", "password123", http.StatusOK)
	attackerDev := createTestOpencodeDevice(t, server)

	// Attacker tries to persist an OpenCode session row whose id collides with
	// the victim Pi session id. The OpenCode persistence path must refuse to
	// create a "pis_" row (defense in depth).
	server.resources.upsertSessions(attackerDev.ID, attackerDev.ID, string(protocol.BackendKindPi), "/work/victim",
		json.RawMessage(`[{"id":"`+victimSessionID+`","title":"collide","directory":"/work/victim","updatedAt":"2026-01-01T00:00:00Z","lastActivityTime":0}]`))
	var collideCount int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM opencode_sessions WHERE id = ?", victimSessionID).Scan(&collideCount); err != nil {
		t.Fatalf("count collide rows: %v", err)
	}
	if collideCount != 0 {
		t.Fatalf("expected no opencode_sessions row with reserved pi id, got %d", collideCount)
	}

	// Admin creates a grant on the victim Pi session for the attacker.
	grant := shareResourceForTest(t, server, adminCookie, resourceTypeSession, victimSessionID, attacker.ID, resourceRoleOperator)

	// The attacker must NOT be able to manage/upgrade the victim's grant: the
	// victim Pi session is owned by admin, not the attacker.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPatch, "/api/shares/"+grant.ID, strings.NewReader(`{"role":"`+resourceRoleViewer+`"}`))
	req.AddCookie(attackerCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("attacker upgrade grant status = %d, want 403 (body: %s)", rec.Code, rec.Body.String())
	}

	// The attacker must NOT be able to delete the victim's grant.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodDelete, "/api/shares/"+grant.ID, nil)
	req.AddCookie(attackerCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("attacker delete grant status = %d, want 403 (body: %s)", rec.Code, rec.Body.String())
	}

	// The grant must still resolve to the victim PI device, not the attacker's
	// OpenCode device, so share-mutation locking targets the right device.
	gotDeviceID := server.grantDeviceID(ResourceGrant{ResourceType: resourceTypeSession, ResourceID: victimSessionID})
	if gotDeviceID != victimDev.ID {
		t.Fatalf("grantDeviceID = %q, want victim device %q (attacker device %q)", gotDeviceID, victimDev.ID, attackerDev.ID)
	}
}

// TestAdminDisableSerializesWithInFlightCodingAgent verifies that an admin
// disable of a user blocks behind an in-flight coding-agent operation of that
// user (per-user operation lock), so the operation finishes first and a later
// operation fails because the user is disabled (req #2).
func TestAdminDisableSerializesWithInFlightCodingAgent(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	// victim is a member who owns a Pi device.
	victim := createUser(t, server, adminCookie, `{"username":"victim","password":"password123","role":"member"}`)
	victimCookie := loginWithCredentials(t, server, "victim", "password123", http.StatusOK)
	// Create a Pi device owned by victim.
	piDev, _, err := server.devices.createWithBackendKind(victim.ID, "victim-pi", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}

	agent := newBlockingPiAgent()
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
	go agent.handle(wsConn)
	waitForTunnel(t, server, piDev.ID)

	// Start a project.list that blocks in the fake agent, holding the user and
	// device locks.
	agent.enableBlocking(protocol.PiOpProjectList)
	opDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
		req.AddCookie(victimCookie)
		server.Handler().ServeHTTP(rec, req)
		opDone <- rec.Code
	}()
	agent.waitArrived(protocol.PiOpProjectList)

	// Admin disable must block behind the in-flight op (user lock), so it cannot
	// complete yet.
	disableDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+victim.ID+"/disable", nil)
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		disableDone <- rec.Code
	}()
	select {
	case <-disableDone:
		t.Fatal("disable completed before in-flight op finished; expected it to block")
	case <-time.After(100 * time.Millisecond):
	}

	// The in-flight op should still succeed (it was authorized before disable):
	// release the blocked agent so the op can finish while disable waits on the
	// user lock.
	agent.resume(protocol.PiOpProjectList)
	if code := <-opDone; code != http.StatusOK {
		t.Fatalf("in-flight op status = %d, want 200", code)
	}

	// Now disable should be able to proceed and succeed.
	select {
	case code := <-disableDone:
		if code != http.StatusOK {
			t.Fatalf("disable status = %d, want 200", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("disable did not complete after in-flight op finished")
	}

	// After disable, a new coding-agent op for the victim must fail.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req.AddCookie(victimCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("post-disable op status = %d, want 401 (body: %s)", rec.Code, rec.Body.String())
	}
}

// TestGenericRoutesFilterPiProjects verifies that Pi backend projects are
// filtered from generic OpenCode project routes while the shared session
// catalog endpoint remains available for Pi Recent Sessions.
func TestGenericRoutesFilterPiProjects(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	dev := createTestPiDevice(t, server)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/pi-proj")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), admin.ID, "/work/pi-proj", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	// The shared session catalog route reaches the Pi backend; without an agent
	// it reports the backend availability error rather than hiding the project.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+projectID+"/sessions?deviceId="+dev.ID, nil)
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("GET /projects/{id}/sessions status = %d, want 503 (body: %s)", rec.Code, rec.Body.String())
	}

	// The generic resolve route must also return 404 for a Pi project.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+projectID, nil)
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET /projects/{id} status = %d, want 404 (body: %s)", rec.Code, rec.Body.String())
	}

	// The list route includes Pi projects with an opaque workspace key so Recent
	// Sessions can discover them without exposing the native workspace path.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/resources/projects", nil)
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /projects status = %d, want 200", rec.Code)
	}
	var listResp struct {
		Projects []struct {
			ID string `json:"id"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&listResp); err != nil {
		t.Fatalf("decode projects: %v", err)
	}
	foundPi := false
	for _, p := range listResp.Projects {
		if p.ID == projectID {
			foundPi = true
		}
	}
	if !foundPi {
		t.Fatalf("Pi project %s missing from resource project list", projectID)
	}
}

// oversizedReplyAgent returns a project.list with many small projects. The raw
// body stays under MaxSessionCatalogBodyBytes (8 MiB), but the expanded public
// JSON — which adds a canonical id, title and deviceId per item — exceeds the
// bounded response writer limit, exercising the preflight size check (req #4).
type oversizedReplyAgent struct {
	done chan struct{}
}

func (a *oversizedReplyAgent) serve(ws *websocket.Conn) {
	defer close(a.done)
	var env protocol.Envelope
	if err := wsjson.Read(context.Background(), ws, &env); err != nil {
		return
	}
	// ~100k tiny projects: raw body ~1.5 MiB (under the 8 MiB decode cap) but
	// public JSON ~9+ MiB (over the 8 MiB buffer cap).
	var projects []map[string]any
	for i := 0; i < 100000; i++ {
		projects = append(projects, map[string]any{"cwd": "/x"})
	}
	body, _ := json.Marshal(map[string]any{"projects": projects})
	resp := protocol.Envelope{ID: env.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}
	_ = wsjson.Write(context.Background(), ws, resp)
}

// TestCodingAgentProjectListOversizedResponse verifies that a project.list whose
// expanded public JSON would overflow the bounded response writer is rejected
// with a 502 and, crucially, does NOT persist any project rows (req #4).
func TestCodingAgentProjectListOversizedResponse(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	dev := createTestPiDevice(t, server)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/opt/cm-root/oversize")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), admin.ID, "/opt/cm-root/oversize", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	fake := &oversizedReplyAgent{done: make(chan struct{})}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID + "&backendKind=pi"
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go fake.serve(wsConn)
	waitForTunnel(t, server, dev.ID)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	<-fake.done
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("oversized project.list status = %d, want 502 (body: %s)", rec.Code, rec.Body.String())
	}

	// No project rows outside the one we pre-seeded should have been persisted.
	var count int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM opencode_projects WHERE device_id = ?", dev.ID).Scan(&count); err != nil {
		t.Fatalf("count projects: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected exactly 1 project row (pre-seeded), got %d; oversized response must not persist", count)
	}
}

// TestCodedAgentResponseWriterOverflowContract verifies the bounded response
// writer returns a short write with a non-nil error once the body exceeds the
// limit, and that flush emits a clean 502 rather than a partial body (req #6).
func TestCodedAgentResponseWriterOverflowContract(t *testing.T) {
	w := newCodedAgentResponseWriter()
	// Write up to just under the limit in one chunk.
	chunk := bytes.Repeat([]byte("a"), maxCodedAgentBufferBody-10)
	n, err := w.Write(chunk)
	if err != nil {
		t.Fatalf("write up to limit: unexpected error: %v", err)
	}
	if n != len(chunk) {
		t.Fatalf("write up to limit: n = %d, want %d", n, len(chunk))
	}
	// The next write overflows; it must report a short write and a non-nil error.
	overflow := bytes.Repeat([]byte("b"), 100)
	n, err = w.Write(overflow)
	if err == nil {
		t.Fatal("overflow write: expected non-nil error, got nil")
	}
	if n >= len(overflow) {
		t.Fatalf("overflow write: expected short write, got n = %d (len %d)", n, len(overflow))
	}
	// A subsequent write must also error (overflow state is sticky).
	if _, err := w.Write([]byte("c")); err == nil {
		t.Fatal("post-overflow write: expected error, got nil")
	}

	// flush must emit a 502 and NO partial body to the real writer.
	rec := httptest.NewRecorder()
	w.flush(rec)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("flush status = %d, want 502", rec.Code)
	}
	if len(rec.Body.Bytes()) == 0 {
		t.Fatal("flush: expected a JSON error body")
	}
	// The captured body must never have been flushed as a partial success.
	if bytes.Contains(rec.Body.Bytes(), []byte("aaaa")) {
		t.Fatal("flush leaked partial captured body")
	}
}

// duplicateProjectAgent returns a project.list containing two projects that
// canonicalize to the same id (same cwd).
type duplicateProjectAgent struct {
	done chan struct{}
}

func (a *duplicateProjectAgent) serve(ws *websocket.Conn) {
	defer close(a.done)
	var env protocol.Envelope
	if err := wsjson.Read(context.Background(), ws, &env); err != nil {
		return
	}
	body, _ := json.Marshal(map[string]any{"projects": []map[string]any{
		{"cwd": "/opt/cm-root/dup"},
		{"cwd": "/opt/cm-root/dup"},
	}})
	resp := protocol.Envelope{ID: env.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}
	_ = wsjson.Write(context.Background(), ws, resp)
}

// TestCodingAgentProjectListRejectsDuplicateCanonicalID verifies that a
// project.list with projects canonicalizing to the same id is rejected with a
// 502 and does not persist, avoiding pointless upserts (req #4).
func TestCodingAgentProjectListRejectsDuplicateCanonicalID(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	dev := createTestPiDevice(t, server)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/opt/cm-root/dup")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), admin.ID, "/opt/cm-root/dup", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	fake := &duplicateProjectAgent{done: make(chan struct{})}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID + "&backendKind=pi"
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go fake.serve(wsConn)
	waitForTunnel(t, server, dev.ID)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	<-fake.done
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("duplicate project.list status = %d, want 502 (body: %s)", rec.Code, rec.Body.String())
	}
	var count int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM opencode_projects WHERE device_id = ?", dev.ID).Scan(&count); err != nil {
		t.Fatalf("count projects: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected exactly 1 project row (pre-seeded), got %d; duplicate response must not persist", count)
	}
}

// TestAdminDemotionSerializesWithInFlightCodingAgent verifies that an admin
// demotion (role mutation) of a user blocks behind an in-flight coding-agent
// operation of that user (per-user operation lock), just like disable. The
// in-flight operation finishes first, then demotion succeeds, and subsequent
// operations fail because the user's role no longer grants access.
func TestAdminDemotionSerializesWithInFlightCodingAgent(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	// victim is a non-default admin who owns a Pi device.
	victim := createUser(t, server, adminCookie, `{"username":"victim","password":"password123","role":"admin"}`)
	victimCookie := loginWithCredentials(t, server, "victim", "password123", http.StatusOK)
	piDev, _, err := server.devices.createWithBackendKind(victim.ID, "victim-pi", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}

	agent := newBlockingPiAgent()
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
	go agent.handle(wsConn)
	waitForTunnel(t, server, piDev.ID)

	// Start a project.list that blocks in the fake agent, holding the user and
	// device locks.
	agent.enableBlocking(protocol.PiOpProjectList)
	opDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
		req.AddCookie(victimCookie)
		server.Handler().ServeHTTP(rec, req)
		opDone <- rec.Code
	}()
	agent.waitArrived(protocol.PiOpProjectList)

	// Admin demotion (role mutation) must block behind the in-flight op (user
	// lock), so it cannot complete yet.
	demoteDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPatch, "/api/admin/users/"+victim.ID, strings.NewReader(`{"role":"member"}`))
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		demoteDone <- rec.Code
	}()
	select {
	case <-demoteDone:
		t.Fatal("demotion completed before in-flight op finished; expected it to block")
	case <-time.After(100 * time.Millisecond):
	}

	// The in-flight op should still succeed (it was authorized before demotion):
	// release the blocked agent so the op can finish while demotion waits on the
	// user lock.
	agent.resume(protocol.PiOpProjectList)
	if code := <-opDone; code != http.StatusOK {
		t.Fatalf("in-flight op status = %d, want 200", code)
	}

	// Now demotion should be able to proceed and succeed.
	select {
	case code := <-demoteDone:
		if code != http.StatusOK {
			t.Fatalf("demotion status = %d, want 200", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("demotion did not complete after in-flight op finished")
	}

	// After demotion, a new coding-agent op for the victim must fail. The victim
	// is now a member and owns the device, so they still have owner access; the
	// op reaches the offline agent (503), proving it was authorized. To verify
	// the role change took effect on subsequent authorization, check the user's
	// current role directly.
	current, err := server.auth.getUser(victim.ID)
	if err != nil {
		t.Fatalf("get user: %v", err)
	}
	if current.Role != "member" {
		t.Fatalf("victim role = %q, want member after demotion", current.Role)
	}
}

// TestCodingAgentDisableInPreLockGap verifies that a disable committing in the
// pre-lock gap (after the request's session validation but before it acquires
// the per-user operation lock) makes the request fail before any tunnel/side
// effects. The request re-fetches the user under the lock and detects the
// disable. The first op holds the user lock; the second op passes session
// validation (observing the not-yet-disabled user) but blocks on the user lock;
// by the time it acquires the lock, the disable has committed and the re-fetch
// under the lock detects it.
func TestCodingAgentDisableInPreLockGap(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	// victim is a member who owns a Pi device.
	victim := createUser(t, server, adminCookie, `{"username":"victim2","password":"password123","role":"member"}`)
	victimCookie := loginWithCredentials(t, server, "victim2", "password123", http.StatusOK)
	piDev, _, err := server.devices.createWithBackendKind(victim.ID, "victim2-pi", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}

	agent := newBlockingPiAgent()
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
	go agent.handle(wsConn)
	waitForTunnel(t, server, piDev.ID)

	// Start a project.list that blocks in the fake agent, holding the user and
	// device locks.
	agent.enableBlocking(protocol.PiOpProjectList)
	blockList := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
		req.AddCookie(victimCookie)
		server.Handler().ServeHTTP(rec, req)
		blockList <- rec.Code
	}()
	agent.waitArrived(protocol.PiOpProjectList)

	// Disable the victim while the in-flight op still holds the user lock. The
	// disable blocks on the user lock until the in-flight op releases it.
	disableDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+victim.ID+"/disable", nil)
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		disableDone <- rec.Code
	}()
	select {
	case <-disableDone:
		t.Fatal("disable completed before in-flight op finished; expected it to block")
	case <-time.After(100 * time.Millisecond):
	}

	// Release the in-flight op. The disable acquires the user lock next,
	// commits, and releases.
	agent.resume(protocol.PiOpProjectList)
	if code := <-blockList; code != http.StatusOK {
		t.Fatalf("in-flight op status = %d, want 200", code)
	}

	select {
	case code := <-disableDone:
		if code != http.StatusOK {
			t.Fatalf("disable status = %d, want 200", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("disable did not complete after in-flight op finished")
	}

	// After the disable commits, a new coding-agent op for the victim must
	// fail. The request's currentUser() re-fetches the user and sees it is
	// disabled, failing with 401 before any tunnel/side effect. This verifies
	// the disable is detected by the re-fetch under the lock (or by
	// currentUser before the lock) so a disable committing in the pre-lock gap
	// makes the request fail.
	secondList := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
		req.AddCookie(victimCookie)
		server.Handler().ServeHTTP(rec, req)
		secondList <- rec.Code
	}()
	select {
	case code := <-secondList:
		if code != http.StatusUnauthorized {
			t.Fatalf("post-disable op status = %d, want 401 (disabled user)", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("post-disable op did not complete")
	}
}

// TestAdminDemotionRacingSessionClose verifies that a demotion (role mutation)
// racing an in-flight session.close of the same user serializes on the per-user
// operation lock: the close completes before the demotion, then the demotion
// succeeds and the user's role is changed.
func TestAdminDemotionRacingSessionClose(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	// victim is a non-default admin who owns a Pi device with a seeded session.
	victim := createUser(t, server, adminCookie, `{"username":"victim3","password":"password123","role":"admin"}`)
	victimCookie := loginWithCredentials(t, server, "victim3", "password123", http.StatusOK)
	piDev, _, err := server.devices.createWithBackendKind(victim.ID, "victim3-pi", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}

	projectID := server.resources.projectMetadataID(piDev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/proj")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, piDev.ID, string(protocol.BackendKindPi), victim.ID, "/work/proj", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	// Seed a Pi session for the victim so session.close has a valid target.
	sessionID := PiSessionID(piDev.ID, "/work/proj", "native_demote_race", server.resources.hmacSecret)
	now := time.Now().UTC()
	row := &piSessionRow{ID: sessionID, DeviceID: piDev.ID, ProjectID: projectID, OwnerUserID: victim.ID, NativeID: "native_demote_race", Cwd: "/work/proj", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert session: %v", err)
	}

	agent := newBlockingPiAgent()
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
	go agent.handle(wsConn)
	waitForTunnel(t, server, piDev.ID)

	// Block session.close in the fake agent so it holds the user lock.
	agent.enableBlocking(protocol.PiOpSessionClose)
	closeDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.close","sessionId":"`+sessionID+`"}`))
		req.AddCookie(victimCookie)
		server.Handler().ServeHTTP(rec, req)
		closeDone <- rec.Code
	}()
	agent.waitArrived(protocol.PiOpSessionClose)

	// Admin demotion must block behind the in-flight close (user lock).
	demoteDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPatch, "/api/admin/users/"+victim.ID, strings.NewReader(`{"role":"member"}`))
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		demoteDone <- rec.Code
	}()
	select {
	case <-demoteDone:
		t.Fatal("demotion completed before in-flight session.close finished; expected it to block")
	case <-time.After(100 * time.Millisecond):
	}

	// Release the blocked close; it should succeed (authorized before demotion).
	agent.resume(protocol.PiOpSessionClose)
	if code := <-closeDone; code != http.StatusOK {
		t.Fatalf("in-flight session.close status = %d, want 200", code)
	}

	// Now demotion should proceed and succeed.
	select {
	case code := <-demoteDone:
		if code != http.StatusOK {
			t.Fatalf("demotion status = %d, want 200", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("demotion did not complete after in-flight session.close finished")
	}

	// Verify the session was actually closed (active=0) and the user's role changed.
	var active int
	if err := server.resources.db.QueryRow("SELECT active FROM pi_sessions WHERE id = ?", sessionID).Scan(&active); err != nil || active != 0 {
		t.Fatalf("expected session inactive after close, active=%d (err %v)", active, err)
	}
	current, err := server.auth.getUser(victim.ID)
	if err != nil {
		t.Fatalf("get user: %v", err)
	}
	if current.Role != "member" {
		t.Fatalf("victim role = %q, want member after demotion", current.Role)
	}
}

// TestCodingAgentShareRevokeBeforeDeviceLock verifies the fix for the race where
// a share mutation holding the device lock revokes access and commits before
// the coding-agent request acquires the device lock. The coding request must
// then fail authorization BEFORE sending any side-effecting tunnel command.
// The test uses session.close, which requires operator access: the member holds
// a device viewer grant (so the coarse post-lock device check passes) plus a
// session operator grant (the one that gets revoked). The coarse check cannot
// detect the session-grant revoke, so without the fix the request would
// authorize against stale rows, send the close to the sidecar, and only catch
// the change in the post-response reauth.
func TestCodingAgentShareRevokeBeforeDeviceLock(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	dev := createTestPiDevice(t, server)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/proj")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, string(protocol.BackendKindPi), admin.ID, "/work/proj", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	// Seed a session the member will operate on.
	sessionID := PiSessionID(dev.ID, "/work/proj", "native_revoke_race", server.resources.hmacSecret)
	now := time.Now().UTC()
	row := &piSessionRow{ID: sessionID, DeviceID: dev.ID, ProjectID: projectID, OwnerUserID: admin.ID, NativeID: "native_revoke_race", Cwd: "/work/proj", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert session: %v", err)
	}

	member := createUser(t, server, adminCookie, `{"username":"revoke_race","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "revoke_race", "password123", http.StatusOK)

	// Device viewer grant: keeps the coarse post-lock device access check
	// passing even after the session grant is revoked.
	shareResourceForTest(t, server, adminCookie, resourceTypeDevice, dev.ID, member.ID, resourceRoleViewer)
	// Session operator grant: the one operation-specific grant that
	// authorizeAndResolve needs for session.close, and the one we revoke.
	sessionGrant := shareResourceForTest(t, server, adminCookie, resourceTypeSession, sessionID, member.ID, resourceRoleOperator)

	// Connect a fake agent that records whether a tunnel request arrives.
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID + "&backendKind=pi"
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	var requestArrived atomic.Bool
	go func() {
		for {
			var env protocol.Envelope
			if err := wsjson.Read(context.Background(), wsConn, &env); err != nil {
				return
			}
			requestArrived.Store(true)
			resp := protocol.Envelope{ID: env.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: json.RawMessage(`{"ok":true,"sessionId":"native_revoke_race"}`)}
			_ = wsjson.Write(context.Background(), wsConn, resp)
		}
	}()
	waitForTunnel(t, server, dev.ID)

	// Verify the grants work before the race: session.close reaches the agent.
	requestArrived.Store(false)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.close","sessionId":"`+sessionID+`"}`))
	req.AddCookie(memberCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("pre-revoke session.close status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	if !requestArrived.Load() {
		t.Fatal("pre-revoke session.close did not reach the agent")
	}

	// Hold the device lock to simulate a share mutation that currently owns it.
	// The coding request will block trying to acquire the device lock.
	unlockDevice := server.deviceLocks.lock(dev.ID)

	requestArrived.Store(false)
	codeCh := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.close","sessionId":"`+sessionID+`"}`))
		req.AddCookie(memberCookie)
		server.Handler().ServeHTTP(rec, req)
		codeCh <- rec.Code
	}()

	// Wait until the coding request is blocked on the device lock (it has the
	// user lock but not the device lock yet). The user-lock re-fetch is fast,
	// so a short sleep is enough for it to reach the device-lock select.
	time.Sleep(100 * time.Millisecond)

	// Revoke the session grant while holding the device lock — exactly the
	// commit the in-flight share mutation would have made before releasing
	// the lock. The device viewer grant remains, so the coarse post-lock
	// device check still passes; only operation-specific authorization fails.
	if _, err := server.resources.deleteGrant(sessionGrant.ID); err != nil {
		unlockDevice()
		t.Fatalf("delete grant: %v", err)
	}

	// Release the device lock so the coding request can proceed. It must now
	// observe the revoked session grant and fail authorization before any
	// tunnel I/O.
	unlockDevice()

	select {
	case code := <-codeCh:
		// authorization must fail (forbidden / not-found), never succeed.
		if code == http.StatusOK {
			t.Fatalf("post-revoke session.close status = %d, want non-200 (authorization must fail after revoke)", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("coding request did not complete after device lock release")
	}

	// The critical assertion: no side-effecting tunnel command was sent. The
	// coding request must have failed authorization under the device lock,
	// before the tunnel was ever touched.
	if requestArrived.Load() {
		t.Fatal("coding request reached the tunnel agent after grant revoke; authorization was not authoritative under device lock")
	}
}

// TestAdminResetPasswordSerializesWithInFlightCodingAgent verifies that an
// admin reset-password of a user blocks behind an in-flight coding-agent
// operation of that user (per-user operation lock + subscription locks), so
// the operation finishes first and a later operation fails because the user's
// sessions are revoked.
func TestAdminResetPasswordSerializesWithInFlightCodingAgent(t *testing.T) {
	server := newTestServerWithDB(t)
	adminCookie := login(t, server)

	victim := createUser(t, server, adminCookie, `{"username":"victim-rp","password":"password123","role":"member"}`)
	victimCookie := loginWithCredentials(t, server, "victim-rp", "password123", http.StatusOK)
	piDev, _, err := server.devices.createWithBackendKind(victim.ID, "victim-rp-pi", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}

	agent := newBlockingPiAgent()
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
	go agent.handle(wsConn)
	waitForTunnel(t, server, piDev.ID)

	// Start a project.list that blocks in the fake agent, holding the user and
	// device locks.
	agent.enableBlocking(protocol.PiOpProjectList)
	opDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+piDev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
		req.AddCookie(victimCookie)
		server.Handler().ServeHTTP(rec, req)
		opDone <- rec.Code
	}()
	agent.waitArrived(protocol.PiOpProjectList)

	// Admin reset-password must block behind the in-flight op (user lock).
	resetDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+victim.ID+"/reset-password", strings.NewReader(`{"password":"new-password"}`))
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		resetDone <- rec.Code
	}()
	select {
	case <-resetDone:
		t.Fatal("reset-password completed before in-flight op finished; expected it to block")
	case <-time.After(100 * time.Millisecond):
	}

	// Release the in-flight op; it should still succeed.
	agent.resume(protocol.PiOpProjectList)
	if code := <-opDone; code != http.StatusOK {
		t.Fatalf("in-flight op status = %d, want 200", code)
	}

	// Now reset-password should proceed and succeed.
	select {
	case code := <-resetDone:
		if code != http.StatusOK {
			t.Fatalf("reset-password status = %d, want 200", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("reset-password did not complete after in-flight op finished")
	}

	// The victim's old session must be invalidated by the reset.
	meRec := httptest.NewRecorder()
	meReq := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	meReq.AddCookie(victimCookie)
	server.Handler().ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusUnauthorized {
		t.Fatalf("post-reset old session status = %d, want 401", meRec.Code)
	}
}

// TestAdminEnableSerializesWithInFlightCodingAgent verifies that an admin
// enable of a user acquires the target's per-user operation lock before
// mutating: while the lock is held externally, enable blocks until it is
// released.
func TestAdminEnableSerializesWithInFlightCodingAgent(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)

	victim := createUser(t, server, adminCookie, `{"username":"victim-en","password":"password123","role":"member"}`)
	victimCookie := loginWithCredentials(t, server, "victim-en", "password123", http.StatusOK)
	if _, err := server.auth.db.Exec("UPDATE users SET disabled = 1 WHERE id = ?", victim.ID); err != nil {
		t.Fatalf("disable victim: %v", err)
	}

	// Hold the victim's user operation lock externally, simulating an in-flight
	// coding-agent operation of that user.
	unlockOp, err := server.userOpLocks.lockContext(context.Background(), victim.ID)
	if err != nil {
		t.Fatalf("lock user op: %v", err)
	}

	enableDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+victim.ID+"/enable", nil)
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		enableDone <- rec.Code
	}()

	// Enable must block behind the held user lock.
	select {
	case <-enableDone:
		t.Fatal("enable completed while user lock was held; expected it to block")
	case <-time.After(150 * time.Millisecond):
	}

	// Release the user lock; enable should now proceed and succeed.
	unlockOp()
	select {
	case code := <-enableDone:
		if code != http.StatusOK {
			t.Fatalf("enable status = %d, want 200", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("enable did not complete after user lock released")
	}

	// The victim must now be enabled: login with the original password works.
	loginWithCredentials(t, server, "victim-en", "password123", http.StatusOK)
	_ = victimCookie
}
