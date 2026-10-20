package cloud

import (
	"bufio"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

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

func TestAccountInteractionEventsRequiresAuth(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/interactions/events", nil))
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", recorder.Code)
	}
}

func TestAccountInteractionScopePiSourcesAndRevocation(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	pi := createDeviceForTest(t, server, cookie, "pi").Device

	scope := server.accountInteractionScope(admin)
	want := accountInteractionSourceKey{DeviceID: pi.ID, Backend: accountInteractionPi}
	if !scope.sources[want] {
		t.Fatalf("missing Pi source %#v", want)
	}
	if len(scope.authorizations) == 0 {
		t.Fatal("Pi authorizations must be present for the browser inbox stream")
	}
	if err := server.devices.revoke(admin, pi.ID); err != nil {
		t.Fatal(err)
	}
	scope = server.accountInteractionScope(admin)
	if len(scope.sources) != 0 {
		t.Fatalf("revoked Pi source remains: %#v", scope.sources)
	}
}

func TestPiInteractionScopeAndIndexCanonicalization(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	projectViewer := createUser(t, server, adminCookie, `{"username":"project-viewer","password":"password123","role":"member"}`)
	sessionViewer := createUser(t, server, adminCookie, `{"username":"session-viewer","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, adminCookie, "pi", "").Device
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
	// Pi 授权重新进入账户交互 scope（ADR-0105）：新增会话授权必须改变 scope
	// 修订号，否则浏览器不会重建索引快照。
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
	device := createDeviceForTestBackend(t, server, adminCookie, "pi", "").Device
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
	device := createDeviceForTestBackend(t, server, adminCookie, "pi", "").Device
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
	first := createDeviceForTestBackend(t, server, cookie, "first", "").Device
	second := createDeviceForTestBackend(t, server, cookie, "second", "").Device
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
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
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

func TestAccountPiSessionActivityScopeAndPayload(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	projectViewer := createUser(t, server, cookie, `{"username":"activity-project","password":"password123","role":"member"}`)
	sessionViewer := createUser(t, server, cookie, `{"username":"activity-session","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/secret/project", "native_secret")
	other := insertPiEventSession(t, server, device, owner.ID, "/secret/other", meta.NativeID)
	sibling := *meta
	sibling.NativeID = "native_sibling"
	sibling.ID = PiSessionID(device.ID, sibling.Cwd, sibling.NativeID, server.resources.hmacSecret)
	if err := server.upsertPiSession(&sibling); err != nil {
		t.Fatal(err)
	}
	shareResourceForTest(t, server, cookie, resourceTypeProject, meta.ProjectID, projectViewer.ID, resourceRoleViewer)
	grant := shareResourceForTest(t, server, cookie, resourceTypeSession, meta.ID, sessionViewer.ID, resourceRoleViewer)
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	for _, tc := range []struct {
		name string
		user User
		meta *piSessionRow
		want bool
	}{
		{"owner", owner, meta, true},
		{"owner other cwd", owner, other, true},
		{"project", projectViewer, meta, true},
		{"project sibling", projectViewer, &sibling, true},
		{"project other cwd", projectViewer, other, false},
		{"session", sessionViewer, meta, true},
		{"session sibling", sessionViewer, &sibling, false},
		{"session other cwd", sessionViewer, other, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, status := range []string{"busy", "idle"} {
				for _, kind := range []string{"chat.replaced", "chat.resync"} {
					event := piReplacementEvent(tc.meta.NativeID, "secret assistant text")
					event.Cwd, event.Status, event.Type, event.Sequence = tc.meta.Cwd, status, kind, 37
					event.Messages[0].Tools = []protocol.PiToolCall{{
						ID: "pit_secret", Name: "read", Input: map[string]any{"path": "secret/tool-input"}, Status: "completed", Output: "secret tool output",
					}}
					if kind == "chat.resync" {
						event.Messages = nil
					}
					if err := event.Validate(); err != nil {
						t.Fatal(err)
					}
					envelope := piEventEnvelope("pi", event)
					envelope.Headers = map[string]string{"deviceId": "forged-device"}
					envelope.ProjectID = "forged-project"
					recorder := httptest.NewRecorder()
					if got := server.writeAccountInteractionEnvelope(recorder, tc.user, source, envelope); got != tc.want {
						t.Fatalf("%s/%s: emitted=%t want=%t: %s", kind, status, got, tc.want, recorder.Body.String())
					}
					if !tc.want {
						if recorder.Body.Len() != 0 {
							t.Fatal("denied activity wrote SSE")
						}
						continue
					}
					assertPiSessionActivityPayload(t, recorder, tc.meta, event)
					if strings.Count(recorder.Body.String(), "event: ") != 1 {
						t.Fatalf("known activity emitted extra hints: %s", recorder.Body.String())
					}
				}
			}
		})
	}
	before, err := server.piSessionByID(meta.ID)
	if err != nil || before.Title != meta.Title || !before.ModifiedAt.Equal(meta.ModifiedAt) {
		t.Fatalf("activity changed persisted metadata: %#v, %v", before, err)
	}
	request := httptest.NewRequest(http.MethodDelete, "/api/shares/"+grant.ID, nil)
	request.AddCookie(cookie)
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("revoke: %d", recorder.Code)
	}
	event := piReplacementEvent(meta.NativeID, "revoked secret")
	event.Cwd = meta.Cwd
	recorder = httptest.NewRecorder()
	if server.writeAccountInteractionEnvelope(recorder, sessionViewer, source, piEventEnvelope("pi", event)) || recorder.Body.Len() != 0 {
		t.Fatal("activity did not recheck revoked session grant")
	}
	otherDevice := createDeviceForTestBackend(t, server, cookie, "other pi", "").Device
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), projectViewer, accountInteractionSourceKey{DeviceID: otherDevice.ID, Backend: accountInteractionPi}, piEventEnvelope("pi", event)) {
		t.Fatal("cross-device activity leaked")
	}
}

func TestAccountPiSessionActivityUnknownTupleDiscovery(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	projectViewer := createUser(t, server, cookie, `{"username":"discovery-project","password":"password123","role":"member"}`)
	sessionViewer := createUser(t, server, cookie, `{"username":"discovery-session","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	known := insertPiEventSession(t, server, device, owner.ID, "/known/project", "known_native")
	shareResourceForTest(t, server, cookie, resourceTypeProject, known.ProjectID, projectViewer.ID, resourceRoleViewer)
	shareResourceForTest(t, server, cookie, resourceTypeSession, known.ID, sessionViewer.ID, resourceRoleViewer)
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	for _, tc := range []struct {
		name   string
		user   User
		cwd    string
		native string
		want   bool
	}{
		{"session sibling denied", sessionViewer, known.Cwd, "unknown_sibling", false},
		{"session outside denied", sessionViewer, "/private/project", "unknown_private", false},
		{"project outside denied", projectViewer, "/private/project", "unknown_private", false},
		{"project sibling discovery", projectViewer, known.Cwd, "unknown_sibling", true},
		{"session still cannot access discovered sibling", sessionViewer, known.Cwd, "unknown_sibling", false},
		{"owner discovery", owner, "/private/project", "unknown_private", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			event := piReplacementEvent(tc.native, "discovery body must not persist")
			event.Cwd = tc.cwd
			id := PiSessionID(device.ID, tc.cwd, tc.native, server.resources.hmacSecret)
			_, beforeErr := server.piSessionByID(id)
			recorder := httptest.NewRecorder()
			if got := server.writeAccountInteractionEnvelope(recorder, tc.user, source, piEventEnvelope("pi", event)); got != tc.want {
				t.Fatalf("emitted=%t want=%t: %s", got, tc.want, recorder.Body.String())
			}
			meta, err := server.piSessionByID(id)
			if !tc.want {
				if recorder.Body.Len() != 0 || (beforeErr != nil && err == nil) {
					t.Fatal("unauthorized tuple emitted a hint or materialized")
				}
				return
			}
			if err != nil || meta.OwnerUserID != owner.ID || meta.Title != "" {
				t.Fatalf("unsafe discovery metadata: %#v, %v", meta, err)
			}
			assertPiSessionActivityPayload(t, recorder, meta, event)
			refresh := readAccountSSE(t, bufio.NewReader(strings.NewReader(recorder.Body.String())), "source_refresh")
			var hint map[string]string
			if json.Unmarshal([]byte(refresh), &hint) != nil || len(hint) != 3 || hint["backend"] != "pi" || hint["deviceId"] != device.ID || hint["reason"] != "pi_session_discovered" {
				t.Fatalf("unsafe refresh hint: %s", refresh)
			}
		})
	}
}

func TestAccountPiSessionActivityLegacyAndCwd(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	viewer := createUser(t, server, cookie, `{"username":"legacy-viewer","password":"password123","role":"member"}`)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/legacy/one", "legacy_native")
	shareResourceForTest(t, server, cookie, resourceTypeSession, meta.ID, viewer.ID, resourceRoleViewer)
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	event := piReplacementEvent(meta.NativeID, "legacy secret")
	legacy := piEventEnvelope("pi", event)
	recorder := httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, viewer, source, legacy) {
		t.Fatal("unique legacy tuple rejected")
	}
	assertPiSessionActivityPayload(t, recorder, meta, event)
	insertPiEventSession(t, server, device, owner.ID, "/legacy/two", meta.NativeID)
	for _, user := range []User{viewer, owner} {
		recorder = httptest.NewRecorder()
		if server.writeAccountInteractionEnvelope(recorder, user, source, legacy) || recorder.Body.Len() != 0 {
			t.Fatal("legacy native ID ambiguous outside user scope was accepted")
		}
	}
	envelopeScoped := legacy
	envelopeScoped.ProjectPath = meta.Cwd
	recorder = httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, viewer, source, envelopeScoped) {
		t.Fatal("envelope cwd did not resolve exact tuple")
	}
	assertPiSessionActivityPayload(t, recorder, meta, event)
	event.Cwd = meta.Cwd
	conflicting := piEventEnvelope("pi", event)
	conflicting.ProjectPath = "/legacy/two"
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), owner, source, conflicting) {
		t.Fatal("conflicting native cwd accepted")
	}
	unknownLegacy := piEventEnvelope("pi", piReplacementEvent("unknown_legacy", "secret"))
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), owner, source, unknownLegacy) {
		t.Fatal("unknown legacy tuple was guessed")
	}
}

func TestAccountPiSessionActivityRejectsInvalidJSONAndProtocol(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	event := piReplacementEvent("unknown_native", "secret text")
	event.Cwd = "/unknown/secret"
	valid := string(piEventEnvelope("pi", event).Body)
	invalid := map[string]string{
		"empty": "", "null": "null", "array": "[]", "malformed": "{",
		"trailing JSON": valid + `{}`, "trailing garbage": valid + `x`,
		"oversized":            valid + strings.Repeat(" ", protocol.MaxPiEventBytes),
		"unknown field":        strings.Replace(valid, `"type":`, `"body":"secret","type":`, 1),
		"duplicate cursor":     strings.Replace(valid, `"sequence":1`, `"sequence":1,"sequence":2`, 1),
		"duplicate identity":   strings.Replace(valid, `"sessionId":`, `"sessionId":"other","sessionId":`, 1),
		"case alias":           strings.Replace(valid, `"sessionId":`, `"SessionId":"other","sessionId":`, 1),
		"escaped duplicate":    strings.Replace(valid, `"sessionId":`, `"session\u0049d":"other","sessionId":`, 1),
		"duplicate nested key": strings.Replace(valid, `"text":`, `"text":"other","text":`, 1),
		"unknown nested field": strings.Replace(valid, `"text":`, `"raw":"secret","text":`, 1),
		"invalid UTF8":         strings.Replace(valid, "secret text", string([]byte{0xff}), 1),
		"wrong epoch":          strings.Replace(valid, event.Epoch, "bad epoch", 1),
		"long epoch":           strings.Replace(valid, event.Epoch, strings.Repeat("a", 129), 1),
		"zero sequence":        strings.Replace(valid, `"sequence":1`, `"sequence":0`, 1),
		"negative sequence":    strings.Replace(valid, `"sequence":1`, `"sequence":-1`, 1),
		"fraction sequence":    strings.Replace(valid, `"sequence":1`, `"sequence":1.5`, 1),
		"overflow sequence":    strings.Replace(valid, `"sequence":1`, `"sequence":18446744073709551616`, 1),
		"wrong status":         strings.Replace(valid, `"idle"`, `"pending"`, 1),
		"wrong type":           strings.Replace(valid, `"chat.replaced"`, `"session.updated"`, 1),
		"resync with body":     strings.Replace(valid, `"chat.replaced"`, `"chat.resync"`, 1),
		"relative cwd":         strings.Replace(valid, event.Cwd, "relative/path", 1),
		"unclean cwd":          strings.Replace(valid, event.Cwd, "/unknown/../secret", 1),
		"long cwd":             strings.Replace(valid, event.Cwd, "/"+strings.Repeat("a", protocol.MaxPiApprovalIndexCWDBytes), 1),
		"invalid native":       strings.Replace(valid, event.SessionID, "native/secret", 1),
		"long native":          strings.Replace(valid, event.SessionID, strings.Repeat("a", protocol.MaxPiNativeIDBytes+1), 1),
		"invalid role":         strings.Replace(valid, `"assistant"`, `"system"`, 1),
		"long message":         strings.Replace(valid, "secret text", strings.Repeat("a", protocol.MaxPiPromptBytes+1), 1),
		"invalid timestamp":    strings.Replace(valid, event.Messages[0].CreatedAt, "bad-time", 1),
	}
	duplicate := event
	duplicate.Messages = append(append([]protocol.PiChatMessage{}, event.Messages...), event.Messages...)
	invalid["duplicate message ID"] = string(piEventEnvelope("pi", duplicate).Body)
	tooMany := event
	tooMany.Messages = make([]protocol.PiChatMessage, protocol.MaxPiHistoryMessages+1)
	invalid["too many messages"] = string(piEventEnvelope("pi", tooMany).Body)
	withTool := piReplacementEvent(event.SessionID, "secret text")
	withTool.Cwd = event.Cwd
	withTool.Messages[0].Tools = []protocol.PiToolCall{{ID: "pit_secret", Name: "read", Input: map[string]any{"path": "secret/file"}, Status: "completed"}}
	toolJSON := string(piEventEnvelope("pi", withTool).Body)
	invalid["duplicate tool input key"] = strings.Replace(toolJSON, `"path":`, `"path":"other","path":`, 1)
	invalid["unknown tool input"] = strings.Replace(toolJSON, `"path":`, `"command":"secret command","path":`, 1)
	invalid["unknown tool field"] = strings.Replace(toolJSON, `"name":"read"`, `"name":"read","raw":"secret"`, 1)
	invalid["invalid tool name"] = strings.Replace(toolJSON, `"name":"read"`, `"name":"unknown"`, 1)
	withTool.Messages[0].Tools = append(withTool.Messages[0].Tools, withTool.Messages[0].Tools[0])
	invalid["duplicate tool ID"] = string(piEventEnvelope("pi", withTool).Body)
	missing := event
	missing.Messages = nil
	invalid["null replacement messages"] = string(piEventEnvelope("pi", missing).Body)
	for name, body := range invalid {
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			if server.writeAccountInteractionEnvelope(recorder, owner, source, protocol.Envelope{Event: "pi", Body: []byte(body)}) || recorder.Body.Len() != 0 {
				t.Fatal("invalid event emitted account SSE")
			}
		})
	}
	fallback := piEventEnvelope("pi", piReplacementEvent(event.SessionID, "secret"))
	fallback.ProjectPath = "relative/path"
	if server.writeAccountInteractionEnvelope(httptest.NewRecorder(), owner, source, fallback) {
		t.Fatal("invalid envelope cwd materialized")
	}
	var sessions, projects int
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM pi_sessions`).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM projects`).Scan(&projects); err != nil {
		t.Fatal(err)
	}
	if sessions != 0 || projects != 0 {
		t.Fatalf("invalid input materialized metadata: sessions=%d projects=%d", sessions, projects)
	}
}

func TestAccountPiSessionActivityResyncAndStatusSeparation(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/secret/cwd", "secret_native")
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	for _, envelope := range []protocol.Envelope{
		piSessionStatusIndexEnvelope([]protocol.PiSessionStatusIndexRef{{Cwd: meta.Cwd, SessionID: meta.NativeID, Status: "busy"}}),
		piApprovalIndexEnvelope([]protocol.PiApprovalIndexRef{{Cwd: meta.Cwd, SessionID: meta.NativeID}}),
		{Event: "pi.reset"},
	} {
		recorder := httptest.NewRecorder()
		if !server.writeAccountInteractionEnvelope(recorder, owner, source, envelope) || strings.Contains(recorder.Body.String(), "pi_session_activity") {
			t.Fatalf("status/approval/reset became content activity: %s", recorder.Body.String())
		}
	}
	if _, err := server.resources.db.Exec(`UPDATE projects SET directory = ? WHERE id = ?`, "/mismatched/project", meta.ProjectID); err != nil {
		t.Fatal(err)
	}
	event := piReplacementEvent(meta.NativeID, "body secret")
	event.Cwd = meta.Cwd
	recorder := httptest.NewRecorder()
	if !server.writeAccountInteractionEnvelope(recorder, owner, source, piEventEnvelope("pi", event)) {
		t.Fatal("unresolvable owner tuple did not request resync")
	}
	data := readAccountSSE(t, bufio.NewReader(strings.NewReader(recorder.Body.String())), "source_resync")
	var hint map[string]string
	if json.Unmarshal([]byte(data), &hint) != nil || len(hint) != 3 || hint["backend"] != "pi" || hint["deviceId"] != device.ID || hint["reason"] != "unknown_pi_session_activity" || strings.Contains(recorder.Body.String(), "pi_session_activity\n") {
		t.Fatalf("unsafe unresolved tuple hint: %s", recorder.Body.String())
	}
}

func assertPiSessionActivityPayload(t *testing.T, recorder *httptest.ResponseRecorder, meta *piSessionRow, event protocol.PiChatEvent) {
	t.Helper()
	data := readAccountSSE(t, bufio.NewReader(strings.NewReader(recorder.Body.String())), "pi_session_activity")
	var fields map[string]json.RawMessage
	var got canonicalPiSessionActivity
	if json.Unmarshal([]byte(data), &fields) != nil || len(fields) != 8 || decodeJSONStrict(&got, []byte(data)) != nil {
		t.Fatalf("activity must contain exactly the eight public metadata fields: %s", data)
	}
	want := canonicalPiSessionActivity{
		Backend: "pi", DeviceID: meta.DeviceID, ProjectID: meta.ProjectID,
		ProjectPath: "pi-project:" + meta.ProjectID, SessionID: meta.ID,
		Epoch: event.Epoch, Sequence: event.Sequence, Status: event.Status,
	}
	if got != want || !strings.HasPrefix(got.SessionID, "pis_") {
		t.Fatalf("activity = %#v, want %#v", got, want)
	}
	for _, secret := range []string{meta.Cwd, meta.NativeID, `"body"`, `"messages"`, `"text"`, `"tools"`, `"input"`, `"output"`, `"cwd"`, "secret assistant text", "secret tool output", "secret/tool-input", "forged-device", "forged-project"} {
		if strings.Contains(recorder.Body.String(), secret) {
			t.Fatalf("account activity leaked %q: %s", secret, recorder.Body.String())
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

func TestAccountPiSessionActivityDeduplicatesRepeatedSequence(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", "").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "dedupe_native")
	source := accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}
	cursors := map[string]uint64{}
	write := func(event protocol.PiChatEvent) *httptest.ResponseRecorder {
		t.Helper()
		recorder := httptest.NewRecorder()
		if !server.writeAccountInteractionEnvelope(recorder, owner, source, piEventEnvelope("pi", event), accountInteractionWriteOptions{ActivityCursors: cursors}) {
			t.Fatalf("activity write failed for sequence %d", event.Sequence)
		}
		return recorder
	}

	event := piReplacementEvent(meta.NativeID, "answer")
	event.Cwd = meta.Cwd
	if body := write(event).Body.String(); !strings.Contains(body, "pi_session_activity") {
		t.Fatalf("first activity missing: %s", body)
	}
	if body := write(event).Body.String(); body != "" {
		t.Fatalf("duplicate sequence wrote an activity frame: %s", body)
	}

	// 新序列照常转发。
	event.Sequence = 2
	if body := write(event).Body.String(); !strings.Contains(body, "pi_session_activity") {
		t.Fatalf("new sequence was dropped: %s", body)
	}

	// 新 epoch 的序列从头计数，必须重新转发。
	event.Epoch = "qrstuvwxyzabcdef"
	event.Sequence = 1
	if body := write(event).Body.String(); !strings.Contains(body, "pi_session_activity") {
		t.Fatalf("new epoch was dropped: %s", body)
	}
}
