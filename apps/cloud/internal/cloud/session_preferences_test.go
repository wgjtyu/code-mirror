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

func seedPreferenceSession(t *testing.T, server *Server, cookie *http.Cookie) (User, Device, string, string) {
	t.Helper()
	admin := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "preference-device").Device
	projectDirectory := "/workspace/preferences"
	projectID := projectMetadataIDWithSecret(device.ID, projectDirectory, "code-mirror-default-resource-secret")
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
