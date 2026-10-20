package cloud

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func seedPiProjectAndSession(t *testing.T, server *Server, ownerID, deviceID, dir, sessionID, nativeID string) (string, string) {
	t.Helper()
	projectID := server.resources.projectMetadataID(deviceID, dir)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := server.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, title, created_at, updated_at)
VALUES (?, ?, ?, ?, 'app', ?, ?)`, projectID, deviceID, ownerID, dir, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := server.resources.db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, title, message_count, persisted, active, created_at, modified_at, seen_at)
VALUES (?, ?, ?, ?, ?, ?, 'app', 0, 0, 1, ?, ?, ?)`, sessionID, deviceID, projectID, ownerID, nativeID, dir, now, now, now); err != nil {
		t.Fatal(err)
	}
	return projectID, sessionID
}

func TestProjectDeletionCascadesPiSessionsAndAssociatedResources(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	networkID := PiSessionID(device.ID, "/workspace/app", "native_root", server.resources.hmacSecret)
	projectID, sessionID := seedPiProjectAndSession(t, server, owner.ID, device.ID, "/workspace/app", networkID, "native_root")
	shared := createUser(t, server, adminCookie, `{"username":"shared","password":"password123","role":"member"}`)
	projectGrant := shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, shared.ID, resourceRoleViewer)
	sessionGrant := shareResourceForTest(t, server, adminCookie, resourceTypeSession, sessionID, shared.ID, resourceRoleViewer)
	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, ?, ?, 'starred', 'now', 'now'); INSERT INTO notifications (id, user_id, source_key, kind, title, message, device_id, project_path, session_id, created_revision, created_at) VALUES ('note_project', ?, 'task:project', 'success', 'idle', '', ?, ?, ?, 1, 'now')`, owner.ID, device.ID, sessionID, projectID, owner.ID, device.ID, projectID, sessionID); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method != http.MethodPost || req.Path != "/cm/coding-agent" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
		}
		body, _ := json.Marshal(protocol.PiSessionCloseResult{Ok: true, SessionID: "native_root"})
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/projects/"+projectID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete project = %d: %s", recorder.Code, recorder.Body.String())
	}
	if _, err := server.resources.projectByID(projectID); err == nil {
		t.Fatal("project row still exists")
	}
	if count := sessionRowCount(t, server.resources.db, sessionID); count != 0 {
		t.Fatalf("session still exists: %d", count)
	}
	if count := tombstoneCount(t, server.resources.db, sessionID); count != 1 {
		t.Fatalf("session tombstone = %d", count)
	}
	for _, check := range []struct {
		name  string
		query string
		args  []any
		want  int
	}{
		{"project tombstone", `SELECT COUNT(*) FROM project_deletion_tombstones WHERE project_id = ?`, []any{projectID}, 1},
		{"project grant", `SELECT COUNT(*) FROM resource_grants WHERE id = ?`, []any{projectGrant.ID}, 0},
		{"session grant", `SELECT COUNT(*) FROM resource_grants WHERE id = ?`, []any{sessionGrant.ID}, 0},
		{"preference", `SELECT COUNT(*) FROM session_preferences WHERE session_id = ?`, []any{sessionID}, 0},
	} {
		var count int
		if err := server.resources.db.QueryRow(check.query, check.args...).Scan(&count); err != nil {
			t.Fatalf("%s count: %v", check.name, err)
		}
		if count != check.want {
			t.Fatalf("%s = %d, want %d", check.name, count, check.want)
		}
	}
	if live := liveNotificationsBySession(t, server.resources.db, sessionID); live != 0 {
		t.Fatalf("session notification still live: %d", live)
	}
}

func TestProjectDeletionRequiresOwner(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	operator := createUser(t, server, adminCookie, `{"username":"operator","password":"password123","role":"member"}`)
	operatorCookie := loginWithCredentials(t, server, "operator", "password123", http.StatusOK)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectID, _ := seedPiProjectAndSession(t, server, owner.ID, device.ID, "/workspace/app", PiSessionID(device.ID, "/workspace/app", "native", server.resources.hmacSecret), "native")
	shareDeviceForTest(t, server, adminCookie, device.ID, operator.ID, resourceRoleOperator)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/projects/"+projectID, nil)
	request.AddCookie(operatorCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("operator project delete = %d, want 404: %s", recorder.Code, recorder.Body.String())
	}
}

func TestProjectDeletionBusySessionLeavesCloudStateIntact(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	sessionID := PiSessionID(device.ID, "/workspace/app", "native_busy", server.resources.hmacSecret)
	projectID, _ := seedPiProjectAndSession(t, server, owner.ID, device.ID, "/workspace/app", sessionID, "native_busy")
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodPost && req.Path == "/cm/coding-agent" {
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: "session busy"}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/projects/"+projectID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("busy project delete = %d, want 409: %s", recorder.Code, recorder.Body.String())
	}
	if _, err := server.resources.projectByID(projectID); err != nil {
		t.Fatalf("project was removed after a busy failure: %v", err)
	}
	if count := sessionRowCount(t, server.resources.db, sessionID); count != 1 {
		t.Fatalf("session was removed after a busy failure: %d", count)
	}
}

func liveNotificationsBySession(t *testing.T, db *sql.DB, sessionID string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM notifications WHERE deleted_at IS NULL AND session_id = ?`, sessionID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}
