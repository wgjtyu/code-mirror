package cloud

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"code-mirror/packages/protocol"
)

func TestProjectDeletionCascadesSessionsAndAssociatedResources(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_root","directory":"/workspace/app"},{"id":"ses_child","parentID":"ses_root","directory":"/workspace/app"}]`), true)
	project, err := server.resources.projectByDirectory(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir)
	if err != nil {
		t.Fatal(err)
	}
	shared := createUser(t, server, adminCookie, `{"username":"shared","password":"password123","role":"member"}`)
	projectGrant := shareResourceForTest(t, server, adminCookie, resourceTypeProject, project.ID, shared.ID, resourceRoleViewer)
	sessionGrant := shareResourceForTest(t, server, adminCookie, resourceTypeSession, "ses_root", shared.ID, resourceRoleViewer)
	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, 'ses_root', ?, 'starred', 'now', 'now'); INSERT INTO notifications (id, user_id, source_key, kind, title, message, device_id, project_path, session_id, created_revision, created_at) VALUES ('note_project', ?, 'task:project', 'success', 'idle', '', ?, ?, 'ses_root', 1, 'now'); INSERT INTO prompt_watches (id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, source_key, backend_kind) VALUES ('watch_project', ?, 'auth', ?, ?, 'ses_root', 'ses_root', 1, 'now', 'later', 'task:watch_project', 'opencode')`, owner.ID, device.ID, project.ID, owner.ID, device.ID, project.ID, owner.ID, device.ID, project.ID); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_root" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_root","ses_child"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/projects/"+project.ID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete project = %d: %s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		OK         bool     `json:"ok"`
		ProjectID  string   `json:"projectId"`
		DeletedIDs []string `json:"deletedSessionIds"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if !response.OK || response.ProjectID != project.ID || len(response.DeletedIDs) != 2 {
		t.Fatalf("unexpected delete response: %#v", response)
	}

	if _, err := server.resources.projectByID(project.ID); err == nil {
		t.Fatal("project row still exists")
	}
	for _, sessionID := range []string{"ses_root", "ses_child"} {
		if count := sessionRowCount(t, server.resources.db, sessionID); count != 0 {
			t.Fatalf("session %s still exists: %d", sessionID, count)
		}
		if count := tombstoneCount(t, server.resources.db, sessionID); count != 1 {
			t.Fatalf("session %s tombstone = %d", sessionID, count)
		}
	}
	for _, check := range []struct {
		name  string
		query string
		args  []any
		want  int
	}{
		{"project tombstone", `SELECT COUNT(*) FROM project_deletion_tombstones WHERE project_id = ?`, []any{project.ID}, 1},
		{"project grant", `SELECT COUNT(*) FROM resource_grants WHERE id = ?`, []any{projectGrant.ID}, 0},
		{"session grant", `SELECT COUNT(*) FROM resource_grants WHERE id = ?`, []any{sessionGrant.ID}, 0},
		{"watch", `SELECT COUNT(*) FROM prompt_watches WHERE id = 'watch_project'`, nil, 0},
		{"preference", `SELECT COUNT(*) FROM session_preferences WHERE session_id = 'ses_root'`, nil, 0},
	} {
		var count int
		if err := server.resources.db.QueryRow(check.query, check.args...).Scan(&count); err != nil {
			t.Fatalf("%s count: %v", check.name, err)
		}
		if count != check.want {
			t.Fatalf("%s = %d, want %d", check.name, count, check.want)
		}
	}
	if live := liveNotificationsBySession(t, server.resources.db, "ses_root"); live != 0 {
		t.Fatalf("session notification still live: %d", live)
	}

	// A later catalog response from the same Agent must not recreate the
	// project, its sessions, or its directory visibility.
	server.resources.upsertProjects(owner.ID, device.ID, string(protocol.BackendKindOpencode), []byte(`[{"id":"proj_raw","worktree":"/workspace/app"}]`))
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_root","directory":"/workspace/app"}]`), true)
	if _, err := server.resources.projectByDirectory(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir); err == nil {
		t.Fatal("project was recreated by a catalog upsert")
	}
	if count := sessionRowCount(t, server.resources.db, "ses_root"); count != 0 {
		t.Fatalf("session was recreated by a catalog upsert: %d", count)
	}
	filtered := server.filterProjectResponse(owner, device.ID, []byte(`[{"id":"proj_raw","worktree":"/workspace/app"}]`), false)
	if string(filtered) != "[]" {
		t.Fatalf("deleted project still visible in /project response: %s", filtered)
	}

	// Explicitly opening the path again is the only way to clear the project
	// tombstone, so a user can restore a workspace intentionally.
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`{"id":"proj_raw","worktree":"/workspace/app"}`)})
	if _, err := server.resources.projectByDirectory(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir); err != nil {
		t.Fatalf("explicit current project did not revive the workspace: %v", err)
	}
}

func TestProjectDeletionRequiresOwnerAndRejectsPiProjects(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	operator := createUser(t, server, adminCookie, `{"username":"operator","password":"password123","role":"member"}`)
	operatorCookie := loginWithCredentials(t, server, "operator", "password123", http.StatusOK)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app"}]`)})
	project, err := server.resources.projectByDirectory(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/workspace/app")
	if err != nil {
		t.Fatal(err)
	}
	shareDeviceForTest(t, server, adminCookie, device.ID, operator.ID, resourceRoleOperator)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/projects/"+project.ID, nil)
	request.AddCookie(operatorCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("operator project delete = %d, want 404: %s", recorder.Code, recorder.Body.String())
	}

	piProjectID := "pip_project"
	if _, err := server.resources.db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at) VALUES (?, ?, 'pi', ?, '/workspace/pi', ?, 'Pi project', '', 'now', 'now')`, piProjectID, device.ID, owner.ID, piProjectID); err != nil {
		t.Fatal(err)
	}
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodDelete, "/api/resources/projects/"+piProjectID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("Pi project delete = %d, want 404: %s", recorder.Code, recorder.Body.String())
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
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_busy","directory":"/workspace/app"}]`), true)
	project, err := server.resources.projectByDirectory(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/workspace/app")
	if err != nil {
		t.Fatal(err)
	}
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete {
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: "session busy"}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/projects/"+project.ID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("busy project delete = %d, want 409: %s", recorder.Code, recorder.Body.String())
	}
	if _, err := server.resources.projectByID(project.ID); err != nil {
		t.Fatalf("project was removed after a busy failure: %v", err)
	}
	if count := sessionRowCount(t, server.resources.db, "ses_busy"); count != 1 {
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
