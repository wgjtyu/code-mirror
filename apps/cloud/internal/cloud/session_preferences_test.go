package cloud

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestSessionPreferenceMigrationSchema(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES ('user', 'device', 'session', 'project', 'normal', 'now', 'now')`); err == nil {
		t.Fatal("expected normal state to violate the sparse preference check")
	}
	if _, err := db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES ('user', 'device', 'session', 'project', 'starred', 'now', 'now')`); err != nil {
		t.Fatalf("insert starred preference: %v", err)
	}
}

func TestSessionPreferencesArePersonalForOwnersViewersAndOperators(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin, device, projectID, sessionID := seedPreferenceSession(t, server, adminCookie)
	viewer := createUser(t, server, adminCookie, `{"username":"viewer","password":"password123","role":"member"}`)
	operator := createUser(t, server, adminCookie, `{"username":"operator","password":"password123","role":"member"}`)
	viewerCookie := loginWithCredentials(t, server, "viewer", "password123", http.StatusOK)
	operatorCookie := loginWithCredentials(t, server, "operator", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, viewer.ID, resourceRoleViewer)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, operator.ID, resourceRoleOperator)

	if response := putSessionPreference(t, server, viewerCookie, sessionID, device.ID, sessionPreferenceStarred, http.StatusOK); response.Revision != 1 || response.Preference == nil || response.Preference.State != sessionPreferenceStarred {
		t.Fatalf("unexpected viewer update %#v", response)
	}
	if response := putSessionPreference(t, server, operatorCookie, sessionID, device.ID, sessionPreferenceArchived, http.StatusOK); response.Revision != 1 || response.Preference == nil || response.Preference.State != sessionPreferenceArchived {
		t.Fatalf("unexpected operator update %#v", response)
	}
	if preferences := listSessionPreferences(t, server, viewerCookie, projectID, device.ID, http.StatusOK); len(preferences.Preferences) != 1 || preferences.Preferences[0].State != sessionPreferenceStarred {
		t.Fatalf("viewer preferences leaked or missing %#v", preferences)
	}
	if preferences := listSessionPreferences(t, server, operatorCookie, projectID, device.ID, http.StatusOK); len(preferences.Preferences) != 1 || preferences.Preferences[0].State != sessionPreferenceArchived {
		t.Fatalf("operator preferences leaked or missing %#v", preferences)
	}
	if preferences := listSessionPreferences(t, server, adminCookie, projectID, device.ID, http.StatusOK); len(preferences.Preferences) != 0 || preferences.Revision != 0 {
		t.Fatalf("admin received another user's preferences %#v", preferences)
	}
	if admin.ID == viewer.ID || admin.ID == operator.ID {
		t.Fatal("expected distinct users")
	}
}

func TestSessionPreferenceRejectsUnauthenticatedUnknownAndWrongDevice(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	_, device, projectID, sessionID := seedPreferenceSession(t, server, adminCookie)

	putSessionPreference(t, server, nil, sessionID, device.ID, sessionPreferenceStarred, http.StatusUnauthorized)
	putSessionPreference(t, server, adminCookie, "ses_unknown", device.ID, sessionPreferenceStarred, http.StatusNotFound)
	putSessionPreference(t, server, adminCookie, sessionID, "dev_wrong", sessionPreferenceStarred, http.StatusNotFound)
	listSessionPreferences(t, server, nil, projectID, device.ID, http.StatusUnauthorized)
	listSessionPreferences(t, server, adminCookie, "proj_unknown", device.ID, http.StatusNotFound)
	listSessionPreferences(t, server, adminCookie, projectID, "dev_wrong", http.StatusNotFound)
}

func TestSessionPreferenceNormalDeletesRowAndIncrementsRevision(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	_, device, projectID, sessionID := seedPreferenceSession(t, server, adminCookie)

	if response := putSessionPreference(t, server, adminCookie, sessionID, device.ID, sessionPreferenceStarred, http.StatusOK); response.Revision != 1 {
		t.Fatalf("expected first revision 1, got %#v", response)
	}
	if response := putSessionPreference(t, server, adminCookie, sessionID, device.ID, sessionPreferenceArchived, http.StatusOK); response.Revision != 2 || response.Preference == nil || response.Preference.State != sessionPreferenceArchived {
		t.Fatalf("expected mutually exclusive archived state at revision 2, got %#v", response)
	}
	if response := putSessionPreference(t, server, adminCookie, sessionID, device.ID, sessionPreferenceNormal, http.StatusOK); response.Revision != 3 || response.Preference != nil {
		t.Fatalf("expected normal to delete preference at revision 3, got %#v", response)
	}
	if preferences := listSessionPreferences(t, server, adminCookie, projectID, device.ID, http.StatusOK); len(preferences.Preferences) != 0 || preferences.Revision != 3 {
		t.Fatalf("expected deleted sparse row and revision 3, got %#v", preferences)
	}
}

func TestListSessionPreferencesReturnsRowsAndRevisionFromOneSnapshot(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin, device, projectID, sessionID := seedPreferenceSession(t, server, adminCookie)
	if _, err := server.resources.updateSessionPreference(admin.ID, sessionResource{ID: sessionID, DeviceID: device.ID, ProjectID: projectID}, sessionPreferenceStarred); err != nil {
		t.Fatal(err)
	}

	preferences, err := server.resources.listSessionPreferences(admin.ID, device.ID, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(preferences.Preferences) != 1 || preferences.Preferences[0].State != sessionPreferenceStarred || preferences.Revision != 1 {
		t.Fatalf("preference snapshot = %#v", preferences)
	}
}

func TestReconcileArchivedSessionPreferencesUsesLiveActivityAndOneRevision(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cookie := login(t, server)
	admin, device, projectID, sessionID := seedPreferenceSession(t, server, cookie)
	secondID := "ses_preferences_second"
	for _, row := range []struct {
		id, state, changedAt string
	}{{sessionID, sessionPreferenceArchived, "2026-01-01T00:00:00Z"}, {secondID, sessionPreferenceArchived, "2026-01-02T00:00:00Z"}, {"ses_equal", sessionPreferenceArchived, "2026-02-01T00:00:00Z"}, {"ses_older", sessionPreferenceArchived, "2026-03-01T00:00:00Z"}, {"ses_zero", sessionPreferenceArchived, "2026-01-01T00:00:00Z"}, {"ses_starred", sessionPreferenceStarred, "2026-01-01T00:00:00Z"}, {"ses_malformed", sessionPreferenceArchived, "not-a-time"}} {
		_, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, admin.ID, device.ID, row.id, projectID, row.state, row.changedAt, row.changedAt)
		if err != nil {
			t.Fatal(err)
		}
	}
	snapshot, err := server.resources.listSessionPreferences(admin.ID, device.ID, projectID)
	if err != nil {
		t.Fatal(err)
	}
	result, err := server.resources.reconcileArchivedSessionPreferences(admin.ID, device.ID, projectID, []protocol.SessionCatalogCard{{ID: sessionID, LastActivityTime: 1770000000000}, {ID: secondID, LastActivityTime: 1770000000000}, {ID: "ses_equal", LastActivityTime: 1769904000000}, {ID: "ses_older", LastActivityTime: 1769904000000}, {ID: "ses_zero", LastActivityTime: 0}, {ID: "ses_starred", LastActivityTime: 1770000000000}, {ID: "ses_malformed", LastActivityTime: 1770000000000}}, snapshot)
	if err != nil || !result.Changed || result.Revision != 1 {
		t.Fatalf("reconcile result = %#v, %v", result, err)
	}
	remaining, err := server.resources.listSessionPreferences(admin.ID, device.ID, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(remaining.Preferences) != 5 || remaining.Revision != 1 {
		t.Fatalf("remaining preferences = %#v", remaining)
	}
	for _, preference := range remaining.Preferences {
		if preference.State == sessionPreferenceArchived && preference.SessionID != "ses_malformed" && preference.SessionID != "ses_equal" && preference.SessionID != "ses_older" && preference.SessionID != "ses_zero" {
			t.Fatalf("newer archived preference remained: %#v", preference)
		}
		if preference.SessionID == "ses_starred" && preference.State != sessionPreferenceStarred {
			t.Fatalf("starred preference changed: %#v", preference)
		}
	}
	result, err = server.resources.reconcileArchivedSessionPreferences(admin.ID, device.ID, projectID, []protocol.SessionCatalogCard{{ID: "ses_malformed", LastActivityTime: 0}}, remaining)
	if err != nil || result.Changed || result.Revision != 1 {
		t.Fatalf("zero activity changed state: %#v, %v", result, err)
	}
}

func TestReconcileArchivedSessionPreferencesConditionalDeleteLosesToRearchive(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cookie := login(t, server)
	admin, device, projectID, sessionID := seedPreferenceSession(t, server, cookie)
	changedAt := "2026-01-01T00:00:00Z"
	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, ?, ?, 'archived', ?, ?)`, admin.ID, device.ID, sessionID, projectID, changedAt, changedAt); err != nil {
		t.Fatal(err)
	}
	snapshot, err := server.resources.listSessionPreferences(admin.ID, device.ID, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := server.resources.db.Exec(`UPDATE session_preferences SET state_changed_at = '2026-02-01T00:00:00Z', updated_at = '2026-02-01T00:00:00Z' WHERE user_id = ? AND device_id = ? AND session_id = ?`, admin.ID, device.ID, sessionID); err != nil {
		t.Fatal(err)
	}
	result, err := server.resources.reconcileArchivedSessionPreferences(admin.ID, device.ID, projectID, []protocol.SessionCatalogCard{{ID: sessionID, LastActivityTime: 1770000000000}}, snapshot)
	if err != nil || result.Changed || result.Revision != 0 {
		t.Fatalf("stale snapshot won: %#v, %v", result, err)
	}
}

func TestReconcileArchivedSessionPreferencesIgnoresFutureActivity(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cookie := login(t, server)
	admin, device, projectID, sessionID := seedPreferenceSession(t, server, cookie)
	now := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)
	changedAt := now.Add(-time.Hour).Format(time.RFC3339Nano)
	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, ?, ?, 'archived', ?, ?)`, admin.ID, device.ID, sessionID, projectID, changedAt, changedAt); err != nil {
		t.Fatal(err)
	}
	snapshot := sessionPreferencesResponse{Preferences: []sessionPreference{{DeviceID: device.ID, SessionID: sessionID, ProjectID: projectID, State: sessionPreferenceArchived, StateChangedAt: now.Add(-time.Hour), stateChangedAtText: changedAt}}}
	result, err := server.resources.reconcileArchivedSessionPreferencesAt(admin.ID, device.ID, projectID, []protocol.SessionCatalogCard{{ID: sessionID, LastActivityTime: now.Add(6 * time.Minute).UnixMilli()}}, snapshot, now)
	if err != nil || result.Changed || result.Revision != 0 {
		t.Fatalf("future activity changed archive: %#v, %v", result, err)
	}
}

func TestListResourceSessionsIncludesPersonalPreferenceState(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	_, device, projectID, sessionID := seedPreferenceSession(t, server, adminCookie)
	viewer := createUser(t, server, adminCookie, `{"username":"resource-viewer","password":"password123","role":"member"}`)
	viewerCookie := loginWithCredentials(t, server, "resource-viewer", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, viewer.ID, resourceRoleViewer)

	sessions := listResourceSessionsForTest(t, server, adminCookie)
	if len(sessions) != 1 || sessions[0].ID != sessionID || sessions[0].PreferenceState != sessionPreferenceNormal {
		t.Fatalf("default session preference = %#v", sessions)
	}
	putSessionPreference(t, server, adminCookie, sessionID, device.ID, sessionPreferenceStarred, http.StatusOK)
	sessions = listResourceSessionsForTest(t, server, adminCookie)
	if len(sessions) != 1 || sessions[0].PreferenceState != sessionPreferenceStarred {
		t.Fatalf("admin session preference = %#v", sessions)
	}
	putSessionPreference(t, server, viewerCookie, sessionID, device.ID, sessionPreferenceArchived, http.StatusOK)
	sessions = listResourceSessionsForTest(t, server, viewerCookie)
	if len(sessions) != 1 || sessions[0].PreferenceState != sessionPreferenceArchived {
		t.Fatalf("viewer session preference = %#v", sessions)
	}
	sessions = listResourceSessionsForTest(t, server, adminCookie)
	if len(sessions) != 1 || sessions[0].PreferenceState != sessionPreferenceStarred {
		t.Fatalf("preference leaked between users = %#v", sessions)
	}
}

func TestSessionPreferenceUpdateNotifiesOnlyTheAuthenticatedUser(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin, device, projectID, sessionID := seedPreferenceSession(t, server, adminCookie)
	viewer := createUser(t, server, adminCookie, `{"username":"viewer","password":"password123","role":"member"}`)
	viewerCh, releaseViewer := server.preferenceEvents.subscribe(viewer.ID)
	defer releaseViewer()
	adminCh, releaseAdmin := server.preferenceEvents.subscribe(admin.ID)
	defer releaseAdmin()
	agentCh := server.events.subscribe("agent")
	defer server.events.unsubscribe("agent")

	putSessionPreference(t, server, adminCookie, sessionID, device.ID, sessionPreferenceStarred, http.StatusOK)
	select {
	case event := <-adminCh:
		if event.DeviceID != device.ID || event.ProjectID != projectID || event.Revision != 1 {
			t.Fatalf("unexpected preference notification: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("expected authenticated user notification")
	}
	select {
	case event := <-viewerCh:
		t.Fatalf("preference notification leaked to another user: %#v", event)
	case event := <-agentCh:
		t.Fatalf("preference notification was forwarded to agent events: %#v", event)
	case <-time.After(20 * time.Millisecond):
	}
}

func TestSessionPreferencesPersistAcrossServerRestart(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "code-mirror.db")
	firstServer := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	firstCookie := login(t, firstServer)
	_, device, projectID, sessionID := seedPreferenceSession(t, firstServer, firstCookie)
	putSessionPreference(t, firstServer, firstCookie, sessionID, device.ID, sessionPreferenceStarred, http.StatusOK)

	secondServer := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	secondCookie := login(t, secondServer)
	preferences := listSessionPreferences(t, secondServer, secondCookie, projectID, device.ID, http.StatusOK)
	if len(preferences.Preferences) != 1 || preferences.Preferences[0].SessionID != sessionID || preferences.Preferences[0].State != sessionPreferenceStarred || preferences.Revision != 1 {
		t.Fatalf("expected persisted preference, got %#v", preferences)
	}
}

func TestSessionPreferenceRequiresKnownRootSession(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "preference-root-device").Device
	projectDirectory := "/workspace/preferences"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDirectory, "code-mirror-default-resource-secret")
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_raw","worktree":"/workspace/preferences"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDirectory}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_root","title":"Root","directory":"/workspace/preferences"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDirectory}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_child","title":"Child","directory":"/workspace/preferences","parentId":"ses_root"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodPost, Path: "/session", ProjectPath: projectDirectory}, protocol.Envelope{OK: true, Body: []byte(`{"id":"ses_unknown","title":"Unknown","directory":"/workspace/preferences"}`)})

	for _, test := range []struct {
		id, state string
	}{
		{id: "ses_root", state: "root"},
		{id: "ses_child", state: "child"},
		{id: "ses_unknown", state: "unknown"},
	} {
		session, err := server.resources.sessionByID(test.id)
		if err != nil {
			t.Fatal(err)
		}
		if session.ParentState != test.state {
			t.Fatalf("session %s parent state = %q, want %q", test.id, session.ParentState, test.state)
		}
	}

	preferenceEvents, release := server.preferenceEvents.subscribe(admin.ID)
	defer release()
	putSessionPreference(t, server, adminCookie, "ses_child", device.ID, sessionPreferenceStarred, http.StatusNotFound)
	putSessionPreference(t, server, adminCookie, "ses_unknown", device.ID, sessionPreferenceArchived, http.StatusNotFound)
	select {
	case event := <-preferenceEvents:
		t.Fatalf("rejected preference sent an event: %#v", event)
	case <-time.After(50 * time.Millisecond):
	}
	var count int
	for _, sessionID := range []string{"ses_child", "ses_unknown"} {
		if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM session_preferences WHERE user_id = ? AND device_id = ? AND session_id = ?`, admin.ID, device.ID, sessionID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("rejected preference for %s persisted %d rows", sessionID, count)
		}
	}
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM session_preference_revisions WHERE user_id = ? AND device_id = ? AND project_id = ?`, admin.ID, device.ID, projectID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("rejected preference mutated the revision ledger: %d rows", count)
	}

	if response := putSessionPreference(t, server, adminCookie, "ses_root", device.ID, sessionPreferenceStarred, http.StatusOK); response.Revision != 1 || response.Preference == nil || response.Preference.SessionID != "ses_root" || response.Preference.State != sessionPreferenceStarred {
		t.Fatalf("root preference update = %#v", response)
	}
	select {
	case event := <-preferenceEvents:
		if event.DeviceID != device.ID || event.ProjectID != projectID || event.Revision != 1 {
			t.Fatalf("unexpected root preference event %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("expected root preference event")
	}
	select {
	case event := <-preferenceEvents:
		t.Fatalf("unexpected extra preference event: %#v", event)
	case <-time.After(20 * time.Millisecond):
	}
}

func seedPreferenceSession(t *testing.T, server *Server, cookie *http.Cookie) (User, Device, string, string) {
	t.Helper()
	admin := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "preference-device").Device
	projectDirectory := "/workspace/preferences"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDirectory, "code-mirror-default-resource-secret")
	sessionID := "ses_preferences"
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_raw","worktree":"/workspace/preferences"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDirectory}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_preferences","title":"Preferences","directory":"/workspace/preferences"}]`)})
	return admin, device, projectID, sessionID
}

func putSessionPreference(t *testing.T, server *Server, cookie *http.Cookie, sessionID string, deviceID string, state string, expectedStatus int) updateSessionPreferenceResponse {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/api/resources/sessions/"+sessionID+"/preference", bytes.NewBufferString(`{"deviceId":"`+deviceID+`","state":"`+state+`"}`))
	if cookie != nil {
		request.AddCookie(cookie)
	}
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != expectedStatus {
		t.Fatalf("put preference status: expected %d, got %d: %s", expectedStatus, recorder.Code, recorder.Body.String())
	}
	if expectedStatus != http.StatusOK {
		return updateSessionPreferenceResponse{}
	}
	var response updateSessionPreferenceResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode preference update: %v", err)
	}
	return response
}

func listSessionPreferences(t *testing.T, server *Server, cookie *http.Cookie, projectID string, deviceID string, expectedStatus int) sessionPreferencesResponse {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+projectID+"/session-preferences?deviceId="+deviceID, nil)
	if cookie != nil {
		request.AddCookie(cookie)
	}
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != expectedStatus {
		t.Fatalf("list preferences status: expected %d, got %d: %s", expectedStatus, recorder.Code, recorder.Body.String())
	}
	if expectedStatus != http.StatusOK {
		return sessionPreferencesResponse{}
	}
	var response sessionPreferencesResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode preferences: %v", err)
	}
	return response
}
