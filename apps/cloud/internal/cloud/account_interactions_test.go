package cloud

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestAccountInteractionEventsRequiresAuth(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/interactions/events", nil))
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", recorder.Code)
	}
}

func TestAccountInteractionScopeBackendMatrixAndRevocation(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	opencode := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	pi := createDeviceForTestBackend(t, server, cookie, "pi", string(protocol.BackendKindPi)).Device
	hybrid := createDeviceForTestBackend(t, server, cookie, "hybrid", string(protocol.BackendKindHybrid)).Device

	scope := server.accountInteractionScope(admin)
	want := []accountInteractionSourceKey{
		{DeviceID: opencode.ID, Backend: accountInteractionOpencode},
		{DeviceID: pi.ID, Backend: accountInteractionPi},
		{DeviceID: hybrid.ID, Backend: accountInteractionOpencode},
		{DeviceID: hybrid.ID, Backend: accountInteractionPi},
	}
	if len(scope.sources) != len(want) {
		t.Fatalf("sources = %#v", scope.sources)
	}
	for _, key := range want {
		if !scope.sources[key] {
			t.Errorf("missing source %#v", key)
		}
	}
	if err := server.devices.revoke(admin, hybrid.ID); err != nil {
		t.Fatal(err)
	}
	scope = server.accountInteractionScope(admin)
	for key := range scope.sources {
		if key.DeviceID == hybrid.ID {
			t.Fatalf("revoked hybrid source remains: %#v", key)
		}
	}
}

func TestAccountOpencodeInteractionUsesCurrentScopeAndTrustedDeviceID(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "opencode", string(protocol.BackendKindOpencode)).Device
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}
	envelope := protocol.Envelope{
		Event: "opencode",
		Body:  json.RawMessage(`{"type":"permission.asked","deviceId":"forged","properties":{"deviceID":"nested-forged","sessionID":"ses_1"}}`),
	}
	recorder := httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, admin, source, envelope) {
		t.Fatal("authorized interaction was not written")
	}
	body := recorder.Body.String()
	if !strings.Contains(body, `"deviceId":"`+device.ID+`"`) || strings.Contains(body, "forged") {
		t.Fatalf("untrusted device ID was retained: %s", body)
	}
	for _, eventType := range []string{
		"permission.asked", "permission.updated", "permission.replied",
		"question.asked", "question.updated", "question.replied", "question.rejected",
	} {
		recorder = httptest.NewRecorder()
		envelope.Body = json.RawMessage(`{"type":"` + eventType + `","properties":{"sessionID":"ses_1"}}`)
		if !server.writeAccountInteractionEnvelope(recorder, admin, source, envelope) {
			t.Errorf("interaction %q was not written", eventType)
		}
	}
	recorder = httptest.NewRecorder()
	envelope.Body = json.RawMessage(`{"type":"session.status","sessionID":"ses_1"}`)
	if server.writeAccountInteractionEnvelope(recorder, admin, source, envelope) || recorder.Body.Len() != 0 {
		t.Fatalf("non-interaction event was forwarded: %s", recorder.Body.String())
	}
}

func TestAccountOpencodeInteractionProjectSessionAndCrossDeviceAuthorization(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"opencode-viewer","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, adminCookie, "shared", string(protocol.BackendKindOpencode)).Device
	otherDevice := createDeviceForTestBackend(t, server, adminCookie, "other", string(protocol.BackendKindOpencode)).Device
	directory := "/workspace/shared"
	server.cacheOpencodeMetadata(admin.ID, device.ID,
		protocol.Envelope{Method: http.MethodGet, Path: "/project"},
		protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_shared","worktree":"/workspace/shared","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID,
		protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: directory},
		protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared","title":"Shared","directory":"/workspace/shared"},{"id":"ses_private","title":"Private","directory":"/workspace/shared"}]`)})
	server.cacheOpencodeMetadata(admin.ID, otherDevice.ID,
		protocol.Envelope{Method: http.MethodGet, Path: "/project"},
		protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_other","worktree":"/workspace/other","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, otherDevice.ID,
		protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: "/workspace/other"},
		protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_other","title":"Other","directory":"/workspace/other"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, "ses_shared", member.ID, resourceRoleOperator)

	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionOpencode}
	shared := protocol.Envelope{ProjectPath: directory, Body: []byte(`{"type":"permission.asked","properties":{"sessionID":"ses_shared"}}`)}
	if !server.writeAccountInteractionEnvelope(httptest.NewRecorder(), member, source, shared) {
		t.Fatal("session-granted interaction was denied")
	}
	private := protocol.Envelope{ProjectPath: directory, Body: []byte(`{"type":"permission.asked","properties":{"sessionID":"ses_private"}}`)}
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), member, source, private) {
		t.Fatal("same-project private interaction was forwarded through a session grant")
	}
	other := protocol.Envelope{ProjectPath: "/workspace/other", Body: []byte(`{"type":"permission.asked","properties":{"sessionID":"ses_other"}}`)}
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), member, accountInteractionSourceKey{DeviceID: otherDevice.ID, Backend: accountInteractionOpencode}, other) {
		t.Fatal("cross-device interaction was forwarded")
	}
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), admin, source, other) {
		t.Fatal("full-device source accepted another device's known session")
	}
	questionMutation := protocol.Envelope{Method: http.MethodPost, Path: "/question/q_shared/reply", ProjectPath: directory, Query: url.Values{"sessionId": {"ses_shared"}}.Encode()}
	if allowed, _ := server.canAccessOpencodeResource(member, device.ID, questionMutation, resourceRoleOperator); !allowed {
		t.Fatal("session operator could not authorize a session-bound question response")
	}

	conflicting := protocol.Envelope{ProjectPath: directory, Body: []byte(`{"type":"permission.asked","properties":{"sessionID":"ses_shared","permission":{"id":"per_private","sessionID":"ses_private"}}}`)}
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), member, source, conflicting) {
		t.Fatal("interaction with conflicting outer and nested session identities was forwarded")
	}
	snapshot := protocol.Envelope{
		Event: "opencode-interaction-snapshot", ProjectPath: directory,
		Body: []byte(`{"permissions":[{"id":"per_shared","sessionID":"ses_shared","deviceId":"forged"},{"id":"per_private","sessionID":"ses_private"}],"questions":[]}`),
	}
	recorder := httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, member, source, snapshot) {
		t.Fatal("authorized OpenCode snapshot was denied")
	}
	snapshotBody := recorder.Body.String()
	if !strings.Contains(snapshotBody, "per_shared") || strings.Contains(snapshotBody, "per_private") || strings.Contains(snapshotBody, "forged") {
		t.Fatalf("OpenCode snapshot was not filtered and canonicalized: %s", snapshotBody)
	}
	projectID := server.resources.projectMetadataID(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), directory)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleViewer)
	if !server.writeAccountInteractionEnvelope(httptest.NewRecorder(), member, source, private) {
		t.Fatal("project-granted interaction was denied")
	}
}

func TestPiInteractionScopeAndIndexCanonicalization(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	projectViewer := createUser(t, server, adminCookie, `{"username":"project-viewer","password":"password123","role":"member"}`)
	sessionViewer := createUser(t, server, adminCookie, `{"username":"session-viewer","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi", string(protocol.BackendKindPi)).Device
	projectSession := insertPiEventSession(t, server, device, admin.ID, "/native/project-secret", "native_project")
	privateSession := insertPiEventSession(t, server, device, admin.ID, "/native/session-secret", "native_session")
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectSession.ProjectID, projectViewer.ID, resourceRoleViewer)
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, privateSession.ID, sessionViewer.ID, resourceRoleViewer)

	projectScope, err := server.piInteractionScope(projectViewer, device.ID)
	if err != nil {
		t.Fatal(err)
	}
	if projectScope.FullDevice || projectScope.ByExact[piInteractionExactKey{Cwd: projectSession.Cwd, NativeID: projectSession.NativeID}] == nil || projectScope.ByExact[piInteractionExactKey{Cwd: privateSession.Cwd, NativeID: privateSession.NativeID}] != nil {
		t.Fatalf("project scope = %#v", projectScope)
	}
	sessionScope, err := server.piInteractionScope(sessionViewer, device.ID)
	if err != nil {
		t.Fatal(err)
	}
	if sessionScope.FullDevice || sessionScope.ByExact[piInteractionExactKey{Cwd: privateSession.Cwd, NativeID: privateSession.NativeID}] == nil || sessionScope.ByExact[piInteractionExactKey{Cwd: projectSession.Cwd, NativeID: projectSession.NativeID}] != nil {
		t.Fatalf("session scope = %#v", sessionScope)
	}
	beforeAdditionalGrant := server.accountInteractionScope(projectViewer)
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, privateSession.ID, projectViewer.ID, resourceRoleViewer)
	afterAdditionalGrant := server.accountInteractionScope(projectViewer)
	if sameAccountInteractionScope(beforeAdditionalGrant, afterAdditionalGrant) {
		t.Fatal("same-device Pi session grant did not change the account scope revision")
	}

	envelope := piApprovalIndexEnvelope([]protocol.PiApprovalIndexRef{
		{Cwd: projectSession.Cwd, SessionID: projectSession.NativeID},
		{Cwd: privateSession.Cwd, SessionID: privateSession.NativeID},
	})
	canonical, unknown, ok := canonicalPiApprovalIndex(projectScope, device.ID, envelope)
	if !ok || !unknown || len(canonical.Refs) != 1 {
		t.Fatalf("canonical index = %#v unknown=%t ok=%t", canonical, unknown, ok)
	}
	if canonical.Refs[0].SessionID != projectSession.ID || canonical.Refs[0].ProjectID != projectSession.ProjectID || canonical.Refs[0].DeviceID != device.ID || canonical.Refs[0].PendingCount != 1 {
		t.Fatalf("canonical ref = %#v", canonical.Refs[0])
	}
	encoded, _ := json.Marshal(canonical)
	for _, secret := range []string{projectSession.Cwd, privateSession.Cwd, projectSession.NativeID, privateSession.NativeID} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("canonical index leaked %q: %s", secret, encoded)
		}
	}
	statusEnvelope := piSessionStatusIndexEnvelope([]protocol.PiSessionStatusIndexRef{
		{Cwd: projectSession.Cwd, SessionID: projectSession.NativeID, Status: "busy"},
		{Cwd: privateSession.Cwd, SessionID: privateSession.NativeID, Status: "idle"},
	})
	canonicalStatus, unknown, ok := canonicalPiSessionStatusIndex(projectScope, device.ID, statusEnvelope)
	if !ok || !unknown || len(canonicalStatus.Refs) != 1 || canonicalStatus.Refs[0].SessionID != projectSession.ID || canonicalStatus.Refs[0].Status != "busy" {
		t.Fatalf("canonical status index = %#v unknown=%t ok=%t", canonicalStatus, unknown, ok)
	}
	statusJSON, _ := json.Marshal(canonicalStatus)
	for _, secret := range []string{projectSession.Cwd, privateSession.Cwd, projectSession.NativeID, privateSession.NativeID} {
		if strings.Contains(string(statusJSON), secret) {
			t.Fatalf("canonical status index leaked %q: %s", secret, statusJSON)
		}
	}
	statusRecorder := httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(statusRecorder, sessionViewer, accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}, statusEnvelope) {
		t.Fatal("authorized Pi status index was not written")
	}
	if body := statusRecorder.Body.String(); !strings.Contains(body, "event: pi_session_status") || !strings.Contains(body, `"sessionId":"`+privateSession.ID+`"`) || strings.Contains(body, privateSession.Cwd) || strings.Contains(body, privateSession.NativeID) {
		t.Fatalf("unsafe Pi status SSE: %s", body)
	}

	approval := piEventEnvelope("pi-approval", piApprovalReplacementEvent(privateSession.NativeID, "pia_private", "/approval/path"))
	approval.ProjectPath = privateSession.Cwd
	canonicalApproval, ok := server.canonicalPiApprovalForInteractionScope(sessionScope, approval)
	if !ok || canonicalApproval.SessionID != privateSession.ID || canonicalApproval.Approvals[0].SessionID != privateSession.ID {
		t.Fatalf("canonical approval = %#v ok=%t", canonicalApproval, ok)
	}
	approvalJSON, _ := json.Marshal(canonicalApproval)
	if strings.Contains(string(approvalJSON), privateSession.NativeID) || strings.Contains(string(approvalJSON), privateSession.Cwd) {
		t.Fatalf("canonical approval leaked native metadata: %s", approvalJSON)
	}
	recorder := httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, sessionViewer, accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}, approval) {
		t.Fatal("authorized Pi fallback event was not written")
	}
	if strings.Contains(recorder.Body.String(), privateSession.NativeID) || !strings.Contains(recorder.Body.String(), `"sessionId":"`+privateSession.ID+`"`) {
		t.Fatalf("unsafe Pi fallback SSE: %s", recorder.Body.String())
	}
	oversized := protocol.Envelope{Event: "pi-approval", Body: []byte(strings.Repeat("x", protocol.MaxPiApprovalSnapshotBytes+1))}
	if event, ok := server.canonicalPiApprovalForInteractionScope(sessionScope, oversized); ok {
		t.Fatalf("oversized Pi approval event accepted: %#v", event)
	}
	conflicting := piEventEnvelope("pi-approval", piApprovalReplacementEvent(privateSession.NativeID, "pia_conflict", "/approval/path"))
	var conflictingBody protocol.PiApprovalEvent
	if err := json.Unmarshal(conflicting.Body, &conflictingBody); err != nil {
		t.Fatal(err)
	}
	conflictingBody.Cwd = privateSession.Cwd
	conflicting.Body, _ = json.Marshal(conflictingBody)
	conflicting.ProjectPath = projectSession.Cwd
	if event, ok := server.canonicalPiApprovalForInteractionScope(sessionScope, conflicting); ok {
		t.Fatalf("conflicting account Pi cwd accepted: %#v", event)
	}
}

func TestPiApprovalIndexUnknownSessionMaterializesForFullDevice(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"viewer","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi", string(protocol.BackendKindPi)).Device
	meta := insertPiEventSession(t, server, device, admin.ID, "/known/cwd", "known_native")
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, meta.ID, member.ID, resourceRoleViewer)
	envelope := piApprovalIndexEnvelope([]protocol.PiApprovalIndexRef{{Cwd: "/unknown/secret", SessionID: "unknown_native"}})

	memberScope, err := server.piInteractionScope(member, device.ID)
	if err != nil {
		t.Fatal(err)
	}
	canonical, unknown, ok := canonicalPiApprovalIndex(memberScope, device.ID, envelope)
	if !ok || !unknown || memberScope.FullDevice || len(canonical.Refs) != 0 {
		t.Fatalf("partial canonical = %#v unknown=%t ok=%t", canonical, unknown, ok)
	}
	adminScope, err := server.piInteractionScope(admin, device.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, unknown, ok := canonicalPiApprovalIndex(adminScope, device.ID, envelope); !ok || !unknown || !adminScope.FullDevice {
		t.Fatalf("full-device unknown handling: unknown=%t ok=%t scope=%#v", unknown, ok, adminScope)
	}

	recorder := httptest.NewRecorder()
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	if !server.writeAccountInteractionEnvelope(recorder, admin, source, envelope) {
		t.Fatal("full-device unknown replacement was not emitted")
	}
	body := recorder.Body.String()
	if !strings.Contains(body, "event: pi_approval_index") || strings.Contains(body, "event: source_resync") || strings.Contains(body, `"refs":[]`) || strings.Contains(body, "/unknown/secret") || strings.Contains(body, "unknown_native") {
		t.Fatalf("unsafe full-device replacement payload: %s", body)
	}
	canonicalID := PiSessionID(device.ID, "/unknown/secret", "unknown_native", server.resources.hmacSecret)
	if !strings.Contains(body, `"sessionId":"`+canonicalID+`"`) {
		t.Fatalf("materialized session missing from replacement: %s", body)
	}
	var materialized int
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM pi_sessions WHERE id = ? AND device_id = ? AND cwd = ? AND native_id = ?`, canonicalID, device.ID, "/unknown/secret", "unknown_native").Scan(&materialized); err != nil || materialized != 1 {
		t.Fatalf("materialized session count = %d, err = %v", materialized, err)
	}
	recorder = httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, member, source, envelope) {
		t.Fatal("partial empty replacement was not emitted")
	}
	if strings.Contains(recorder.Body.String(), "source_resync") {
		t.Fatalf("partial scope received unknown-session resync: %s", recorder.Body.String())
	}
}

func TestPiApprovalIndexUnknownSessionMaterializesForAuthorizedProject(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"project-operator","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi", string(protocol.BackendKindPi)).Device
	known := insertPiEventSession(t, server, device, admin.ID, "/authorized/project", "known_native")
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, known.ProjectID, member.ID, resourceRoleOperator)
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	envelope := piApprovalIndexEnvelope([]protocol.PiApprovalIndexRef{
		{Cwd: known.Cwd, SessionID: "new_native"},
		{Cwd: "/private/project", SessionID: "private_native"},
	})
	recorder := httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, member, source, envelope) {
		t.Fatal("authorized project replacement was not emitted")
	}
	body := recorder.Body.String()
	authorizedID := PiSessionID(device.ID, known.Cwd, "new_native", server.resources.hmacSecret)
	privateID := PiSessionID(device.ID, "/private/project", "private_native", server.resources.hmacSecret)
	if !strings.Contains(body, authorizedID) || strings.Contains(body, privateID) || strings.Contains(body, "new_native") || strings.Contains(body, known.Cwd) {
		t.Fatalf("project-scoped replacement was not canonical and isolated: %s", body)
	}
	var privateCount int
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM pi_sessions WHERE id = ?`, privateID).Scan(&privateCount); err != nil || privateCount != 0 {
		t.Fatalf("unauthorized session materialized: count=%d err=%v", privateCount, err)
	}
}

func TestPiInteractionScopeRejectsCrossDeviceProjectRelationship(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	first := createDeviceForTestBackend(t, server, cookie, "first", string(protocol.BackendKindPi)).Device
	second := createDeviceForTestBackend(t, server, cookie, "second", string(protocol.BackendKindPi)).Device
	firstMeta := insertPiEventSession(t, server, first, admin.ID, "/first", "native_first")
	cwd := "/cross-device-secret"
	nativeID := "native_cross"
	canonicalID := PiSessionID(second.ID, cwd, nativeID, server.resources.hmacSecret)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := server.resources.db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, active, created_at, modified_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`, canonicalID, second.ID, firstMeta.ProjectID, admin.ID, nativeID, cwd, now, now, now); err != nil {
		t.Fatal(err)
	}
	scope, err := server.piInteractionScope(admin, second.ID)
	if err != nil {
		t.Fatal(err)
	}
	if scope.ByExact[piInteractionExactKey{Cwd: cwd, NativeID: nativeID}] != nil {
		t.Fatal("cross-device project relationship was accepted")
	}
}

func TestPiInteractionScopeRejectsProjectMetadataMismatch(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", string(protocol.BackendKindPi)).Device
	meta := insertPiEventSession(t, server, device, admin.ID, "/expected", "native_mismatch")
	if _, err := server.resources.db.Exec(`UPDATE pi_sessions SET cwd = ? WHERE id = ?`, "/wrong", meta.ID); err != nil {
		t.Fatal(err)
	}
	scope, err := server.piInteractionScope(admin, device.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(scope.ByExact) != 0 {
		t.Fatalf("mismatched project/session metadata was authorized: %#v", scope.ByExact)
	}
}

func TestDecodePiApprovalIndexIsStrict(t *testing.T) {
	valid := `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[]}`
	if _, ok := decodePiApprovalIndex([]byte(valid)); !ok {
		t.Fatal("valid index rejected")
	}
	invalid := []string{
		`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1}`,
		`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":null}`,
		`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[],"unknown":true}`,
		`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"sequence":2,"refs":[]}`,
		`{"type":"approval-index.replaced","epoch":"bad epoch","sequence":1,"refs":[]}`,
		`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"cwd":"/work","sessionId":"native","unknown":true}]}`,
		`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"cwd":"relative/work","sessionId":"native","pendingCount":1}]}`,
		`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"cwd":"/work","sessionId":"native","pendingCount":0}]}`,
	}
	for i, body := range invalid {
		if event, ok := decodePiApprovalIndex([]byte(body)); ok {
			t.Errorf("invalid index %d accepted: %#v", i, event)
		}
	}
}

func TestAccountInteractionFanInOverflowRequiresReconnect(t *testing.T) {
	output := make(chan accountInteractionIncoming, 1)
	slow := make(chan struct{}, 1)
	if !enqueueAccountInteraction(output, slow, accountInteractionIncoming{kind: "event"}) {
		t.Fatal("first event was not queued")
	}
	if enqueueAccountInteraction(output, slow, accountInteractionIncoming{kind: "event"}) {
		t.Fatal("overflowed event was reported as queued")
	}
	select {
	case <-slow:
	case <-time.After(time.Second):
		t.Fatal("overflow did not request account stream reconnect")
	}
}

func TestAccountInteractionSnapshotDecodersEnforceItemLimits(t *testing.T) {
	if _, ok := decodeBoundedProjectMetadataArray([]byte(`[{"id":"a"},{"id":"b"}]`), 1); ok {
		t.Fatal("project decoder accepted too many items")
	}
	if _, ok := decodeBoundedRawArray([]byte(`[{},{}]`), 1); ok {
		t.Fatal("snapshot decoder accepted too many items")
	}
	if values, ok := decodeBoundedRawArray([]byte(`[]`), 0); !ok || len(values) != 0 {
		t.Fatalf("empty snapshot = %#v, %v", values, ok)
	}
	if _, ok := decodeBoundedRawArray([]byte(`[] {}`), 1); ok {
		t.Fatal("snapshot decoder accepted trailing JSON")
	}
}

func TestAccountInteractionHybridUsesBothBridgesAndRecoversFromOffline(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	created := createDeviceForTestBackend(t, server, cookie, "hybrid", string(protocol.BackendKindHybrid))
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	request, err := http.NewRequest(http.MethodGet, testServer.URL+"/api/interactions/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", response.StatusCode)
	}
	reader := bufio.NewReader(response.Body)
	readAccountSSE(t, reader, "connected")
	scopeData := readAccountSSE(t, reader, "scope_replaced")
	if !strings.Contains(scopeData, created.Device.ID) || !strings.Contains(scopeData, "opencode") || !strings.Contains(scopeData, "pi") {
		t.Fatalf("hybrid scope = %s", scopeData)
	}
	readAccountSSE(t, reader, "source_offline")
	readAccountSSE(t, reader, "source_offline")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	requests := make(chan protocol.Envelope, 8)
	go runAccountInteractionAgent(ctx, testServer.URL, created.Device.ID, created.Token, requests)
	waitForTunnel(t, server, created.Device.ID)
	targets := map[protocol.RouteTarget]bool{}
	deadline := time.After(6 * time.Second)
	for len(targets) < 2 {
		select {
		case request := <-requests:
			if request.Method == http.MethodGet && request.Path == "/event" {
				targets[request.Target] = true
			}
		case <-deadline:
			t.Fatalf("upstream targets = %#v", targets)
		}
	}
	if !targets[protocol.RouteTargetOpencode] || !targets[protocol.RouteTargetPi] {
		t.Fatalf("upstream targets = %#v", targets)
	}
	readAccountSSE(t, reader, "source_resync")
	readAccountSSE(t, reader, "source_resync")
	cancel()
	readAccountSSE(t, reader, "source_offline")
	readAccountSSE(t, reader, "source_offline")
}

func TestAccountInteractionEventsReplaceScopeOnGrantChanges(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"grant-viewer","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "grant-viewer", "password123", http.StatusOK)
	device := createDeviceForTestBackend(t, server, adminCookie, "opencode", string(protocol.BackendKindOpencode)).Device
	server.cacheOpencodeMetadata(admin.ID, device.ID,
		protocol.Envelope{Method: http.MethodGet, Path: "/project"},
		protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_native","worktree":"/workspace/granted","vcs":"git"}]`)})
	projectID := server.resources.projectMetadataID(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/workspace/granted")

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/interactions/events", nil)
	request.AddCookie(memberCookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	reader := bufio.NewReader(response.Body)
	readAccountSSE(t, reader, "connected")
	initial := readAccountSSE(t, reader, "scope_replaced")
	if strings.Contains(initial, device.ID) {
		t.Fatalf("unauthorized initial scope = %s", initial)
	}

	grant := shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleViewer)
	granted := readAccountSSE(t, reader, "scope_replaced")
	if !strings.Contains(granted, device.ID) || !strings.Contains(granted, "opencode") {
		t.Fatalf("granted scope = %s", granted)
	}
	readAccountSSE(t, reader, "source_offline")

	deleteRecorder := httptest.NewRecorder()
	deleteRequest := httptest.NewRequest(http.MethodDelete, "/api/shares/"+grant.ID, nil)
	deleteRequest.AddCookie(adminCookie)
	server.Handler().ServeHTTP(deleteRecorder, deleteRequest)
	if deleteRecorder.Code != http.StatusOK {
		t.Fatalf("delete grant status = %d: %s", deleteRecorder.Code, deleteRecorder.Body.String())
	}
	revoked := readAccountSSE(t, reader, "scope_replaced")
	if strings.Contains(revoked, device.ID) {
		t.Fatalf("revoked scope = %s", revoked)
	}
}

func piApprovalIndexEnvelope(refs []protocol.PiApprovalIndexRef) protocol.Envelope {
	for index := range refs {
		if refs[index].PendingCount == 0 {
			refs[index].PendingCount = 1
		}
	}
	body, _ := json.Marshal(protocol.PiApprovalIndexEvent{
		Type: "approval-index.replaced", Epoch: "abcdefghijklmnop", Sequence: 1, Refs: refs,
	})
	return protocol.Envelope{Type: protocol.MessageTypeEvent, Event: "pi-approval-index", Body: body}
}

func piSessionStatusIndexEnvelope(refs []protocol.PiSessionStatusIndexRef) protocol.Envelope {
	body, _ := json.Marshal(protocol.PiSessionStatusIndexEvent{
		Type: protocol.PiSessionStatusIndexEventReplaced, Epoch: "abcdefghijklmnop", Sequence: 1, Refs: refs,
	})
	return protocol.Envelope{Type: protocol.MessageTypeEvent, Event: "pi-session-status-index", Body: body}
}

func readAccountSSE(t *testing.T, reader *bufio.Reader, name string) string {
	t.Helper()
	eventName := ""
	data := ""
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read account SSE %q: %v", name, err)
		}
		line = strings.TrimSuffix(line, "\n")
		switch {
		case strings.HasPrefix(line, "event: "):
			eventName = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			data = strings.TrimPrefix(line, "data: ")
		case line == "" && eventName == name:
			return data
		case line == "":
			eventName, data = "", ""
		}
	}
}

func runAccountInteractionAgent(ctx context.Context, serverURL, deviceID, token string, requests chan<- protocol.Envelope) {
	connectURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(deviceID) + "&backendKind=hybrid"
	conn, _, err := websocket.Dial(ctx, connectURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	var writeMu sync.Mutex
	for {
		var request protocol.Envelope
		if wsjson.Read(ctx, conn, &request) != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		requests <- request
		writeMu.Lock()
		err := wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK})
		writeMu.Unlock()
		if err != nil {
			return
		}
	}
}
