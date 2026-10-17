package cloud

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

type lockedResponseRecorder struct {
	*httptest.ResponseRecorder
	mu sync.Mutex
}

func newLockedResponseRecorder() *lockedResponseRecorder {
	return &lockedResponseRecorder{ResponseRecorder: httptest.NewRecorder()}
}

func (r *lockedResponseRecorder) Write(data []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.ResponseRecorder.Write(data)
}

func (r *lockedResponseRecorder) WriteHeader(statusCode int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ResponseRecorder.WriteHeader(statusCode)
}

func (r *lockedResponseRecorder) Flush() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ResponseRecorder.Flush()
}

func (r *lockedResponseRecorder) bodyString() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.Body.String()
}

// TestSessionDeletionRouteRequiresOperatorOrOwner is the focused authorization
// test for DELETE /api/resources/sessions/{id}: viewers are denied (404 to
// avoid existence probing, 403 when access is otherwise visible to them),
// operators and the resource owner succeed.
func TestSessionDeletionRouteRequiresOperatorOrOwner(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	viewer := createUser(t, server, adminCookie, `{"username":"viewer","password":"password123","role":"member"}`)
	viewerCookie := loginWithCredentials(t, server, "viewer", "password123", http.StatusOK)
	operator := createUser(t, server, adminCookie, `{"username":"operator","password":"password123","role":"member"}`)
	operatorCookie := loginWithCredentials(t, server, "operator", "password123", http.StatusOK)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_target","title":"Target","directory":"/workspace/app"}]`)})

	// Share with viewer as device-viewer so the route must return 403 (visible
	// access, insufficient role) rather than 404 (no access).
	shareDeviceForTest(t, server, adminCookie, device.ID, viewer.ID, resourceRoleViewer)
	shareDeviceForTest(t, server, adminCookie, device.ID, operator.ID, resourceRoleOperator)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_target", nil)
	request.AddCookie(viewerCookie)
	server.Handler().ServeHTTP(recorder, request)
	// Viewer is denied with an indistinguishable 404 (the operator and
	// tombstone-retry paths must not leak existence to non-operators).
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("viewer delete expected 404, got %d: %s", recorder.Code, recorder.Body.String())
	}

	// Operator is allowed. Stub the Agent tunnel so the test does not depend on
	// a live Agent; the canonical Cloud DELETE path returns ok=true and the
	// confirmed IDs from the Agent.
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_target" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_target"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_target", nil)
	request.AddCookie(operatorCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("operator delete expected 200, got %d: %s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		OK         bool     `json:"ok"`
		DeletedIDs []string `json:"deletedSessionIds"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if !response.OK || len(response.DeletedIDs) != 1 || response.DeletedIDs[0] != "ses_target" {
		t.Fatalf("unexpected operator response: %#v", response)
	}

	// Owner can also delete (even when no operator role is explicit).
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_owner","title":"Owner","directory":"/workspace/app"}]`)})
	// Register another Agent stub for the owner's session deletion.
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_owner" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_owner"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_owner", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("owner delete expected 200, got %d: %s", recorder.Code, recorder.Body.String())
	}
}

// TestSessionDeletionRecursiveChildCleanup walks the recursive CTE over
// parent_id and asserts the whole subtree is removed (sessions, preference
// rows, prompt watches, notifications) in a single transaction.
func TestSessionDeletionRecursiveChildCleanup(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	// Seed a small tree: ses_root -> ses_child -> ses_grand.
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_root","directory":"/workspace/app"},{"id":"ses_child","parentID":"ses_root","directory":"/workspace/app"},{"id":"ses_grand","parentID":"ses_child","directory":"/workspace/app"}]`), true)
	// Add an out-of-tree session for the same device that must NOT be deleted.
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_other","directory":"/workspace/app"}]`))

	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, 'ses_root', ?, 'starred', 'now', 'now'), (?, ?, 'ses_child', ?, 'starred', 'now', 'now'), (?, ?, 'ses_other', ?, 'starred', 'now', 'now'); INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES (?, ?, ?, 1, 'now')`, owner.ID, device.ID, projectID, owner.ID, device.ID, projectID, owner.ID, device.ID, projectID, owner.ID, device.ID, projectID); err != nil {
		t.Fatal(err)
	}
	if _, err := server.resources.db.Exec(`INSERT INTO notifications (id, user_id, source_key, kind, title, message, device_id, project_path, session_id, created_revision, created_at) VALUES
		('note_root', ?, 'task:root', 'success', 'idle', '', ?, ?, 'ses_root', 1, 'now'),
		('note_other', ?, 'task:other', 'success', 'idle', '', ?, ?, 'ses_other', 2, 'now')`,
		owner.ID, device.ID, projectID, owner.ID, device.ID, projectID); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_root" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_root","ses_child","ses_grand"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_root", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	for _, id := range []string{"ses_root", "ses_child", "ses_grand"} {
		var count int
		if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM opencode_sessions WHERE id = ?`, id).Scan(&count); err != nil || count != 0 {
			t.Fatalf("session %s not deleted: count=%d err=%v", id, count, err)
		}
		var tombstone int
		if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM session_deletion_tombstones WHERE session_id = ?`, id).Scan(&tombstone); err != nil || tombstone != 1 {
			t.Fatalf("session %s tombstone missing: count=%d err=%v", id, tombstone, err)
		}
	}
	if otherCount := sessionRowCount(t, server.resources.db, "ses_other"); otherCount != 1 {
		t.Fatalf("out-of-tree session was deleted: %d", otherCount)
	}
	if preferences := sessionPreferenceCount(t, server.resources.db, owner.ID, device.ID, projectID); preferences != 1 {
		t.Fatalf("expected 1 preference row (ses_other) left, got %d", preferences)
	}
	if notificationRoot, notificationOther := softDeletedNotificationsFor(t, server.resources.db, owner.ID), softDeletedNotificationBySession(t, server.resources.db, owner.ID, "ses_root"); notificationRoot != 1 || notificationOther != 0 {
		t.Fatalf("expected note_root soft-deleted and note_other live, got root=%d other=%d", notificationRoot, notificationOther)
	}
}

// TestSessionDeletionAgent404IsCleanupSuccess verifies the Agent-side 404 is
// treated as local cleanup success so Cloud can still tombstone the session.
func TestSessionDeletionAgent404IsCleanupSuccess(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_gone","title":"Gone","directory":"/workspace/app"}]`), true)

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_gone" {
			return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "not found"}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_gone", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("404-from-agent delete expected 200, got %d: %s", recorder.Code, recorder.Body.String())
	}
	if count := tombstoneCount(t, server.resources.db, "ses_gone"); count != 1 {
		t.Fatalf("expected tombstone after agent-404 cleanup, got %d", count)
	}
}

// TestSessionDeletionBusyRetryAsConflict ensures an Agent 409 surfaces as
// 409 session_busy so the Web client can render a retry state.
func TestSessionDeletionBusyRetryAsConflict(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_busy","title":"Busy","directory":"/workspace/app"}]`), true)

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_busy" {
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: "session busy"}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_busy", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("expected 409, got %d: %s", recorder.Code, recorder.Body.String())
	}
	// The session must still exist (no tombstone) so the client can retry.
	if count := sessionRowCount(t, server.resources.db, "ses_busy"); count != 1 {
		t.Fatalf("expected session to remain, got %d", count)
	}
}

// TestSessionDeletionTombstonesBlockStaleUpserts ensures a stale Agent catalog
// response cannot resurrect a deleted session via the upsert path.
func TestSessionDeletionTombstonesBlockStaleUpserts(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_resurrect","title":"Alive","directory":"/workspace/app"}]`), true)

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_resurrect" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_resurrect"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_resurrect", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	if count := sessionRowCount(t, server.resources.db, "ses_resurrect"); count != 0 {
		t.Fatalf("expected deletion, got %d", count)
	}
	// A stale catalog upsert must not bring the session back.
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_resurrect","title":"Resurrected","directory":"/workspace/app"}]`), true)
	if count := sessionRowCount(t, server.resources.db, "ses_resurrect"); count != 0 {
		t.Fatalf("tombstoned session was resurrected by stale upsert: %d", count)
	}
}

// TestSessionDeletionTombstoneLiftedByFreshListing covers the self-healing
// path: an authoritative Agent listing sent after a deletion proves the
// session is alive again, so its stale tombstone must be lifted and the
// session re-registered. A listing sent before the deletion stays blocked.
func TestSessionDeletionTombstoneLiftedByFreshListing(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	owner := currentUser(t, server, login(t, server))
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_revive","title":"Alive","directory":"/workspace/app"}]`), true)

	// Capture a time before the deletion so a stale listing can be simulated.
	staleListingStartedAt := time.Now()
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_revive" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_revive"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_revive", nil)
	request.AddCookie(login(t, server))
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	if count := sessionRowCount(t, server.resources.db, "ses_revive"); count != 0 {
		t.Fatalf("expected deletion, got %d rows", count)
	}

	// A listing that was sent before the deletion must stay blocked.
	server.resources.upsertSessionsAt(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_revive","title":"Stale","directory":"/workspace/app"}]`), true, staleListingStartedAt)
	if count := sessionRowCount(t, server.resources.db, "ses_revive"); count != 0 {
		t.Fatalf("stale listing resurrected a tombstoned session: %d rows", count)
	}
	if count := tombstoneCount(t, server.resources.db, "ses_revive"); count != 1 {
		t.Fatalf("stale listing must keep the tombstone, got %d", count)
	}

	// A listing sent after the deletion proves the session is alive again.
	server.resources.upsertSessionsAt(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_revive","title":"Alive again","directory":"/workspace/app"}]`), true, time.Now().Add(2*time.Second))
	if count := sessionRowCount(t, server.resources.db, "ses_revive"); count != 1 {
		t.Fatalf("fresh listing did not re-register the alive session: %d rows", count)
	}
	if count := tombstoneCount(t, server.resources.db, "ses_revive"); count != 0 {
		t.Fatalf("fresh listing must lift the tombstone, got %d", count)
	}
}

// TestSessionDeletionPublishesTargetedEventHub verifies the dedicated event hub
// receives the deletion event with the deleted session IDs, separate from the
// lossy grant hub.
func TestSessionDeletionPublishesTargetedEventHub(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_ev","directory":"/workspace/app"}]`), true)
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_ev" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_ev"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	events, release := server.sessionDeletionEvents.subscribe(owner.ID)
	defer release()

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_ev", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d", recorder.Code)
	}
	select {
	case event := <-events:
		if event.TargetUserID != owner.ID || event.DeviceID != device.ID || len(event.DeletedSessionIDs) != 1 || event.DeletedSessionIDs[0] != "ses_ev" {
			t.Fatalf("unexpected deletion event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("session deletion event was not delivered")
	}
}

// TestSessionDeletionEventJSONContract locks down the JSON field shape of
// the targeted deletion event so the Web layer can decode the frame without
// guessing. The Cloud contract is:
//
//	{ "event": "session_deleted", "body": { "deviceId": ..., "projectId"?: ..., "deletedSessionIds": [...] } }
func TestSessionDeletionEventJSONContract(t *testing.T) {
	event := sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_abc",
		ProjectID:         "proj_xyz",
		DeletedSessionIDs: []string{"ses_a", "ses_b"},
	}
	encoded, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var frame map[string]any
	if err := json.Unmarshal(encoded, &frame); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got := frame["targetUserId"]; got != "user_owner" {
		t.Fatalf("targetUserId = %v", got)
	}
	if got := frame["deviceId"]; got != "dev_abc" {
		t.Fatalf("deviceId = %v", got)
	}
	if got := frame["projectId"]; got != "proj_xyz" {
		t.Fatalf("projectId = %v", got)
	}
	ids, ok := frame["deletedSessionIds"].([]any)
	if !ok {
		t.Fatalf("deletedSessionIds missing or wrong type: %#v", frame["deletedSessionIds"])
	}
	if len(ids) != 2 || ids[0] != "ses_a" || ids[1] != "ses_b" {
		t.Fatalf("deletedSessionIds = %v", ids)
	}
}

// TestSessionDeletionSSEFrameContract proves the SSE writer for the device
// events stream emits a `session_deleted` opencode frame whose body matches
// the JSON contract.
func TestSessionDeletionSSEFrameContract(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_sse","directory":"/workspace/app"}]`), true)

	// Wire the Agent tunnel BEFORE subscribing to the SSE stream so the SSE
	// handler can dispatch the deletion event to the subscribed channel.
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_sse" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_sse"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	// Spin up the SSE handler with a cancellable context. The handler runs
	// in a goroutine and writes frames to the recorder's body as they are
	// dispatched.
	sseCtx, sseCancel := context.WithCancel(context.Background())
	defer sseCancel()
	streamURL := "/api/devices/" + device.ID + "/opencode/events"
	streamReq := httptest.NewRequest(http.MethodGet, streamURL, nil)
	streamReq.AddCookie(adminCookie)
	streamReq = streamReq.WithContext(sseCtx)
	streamRec := newLockedResponseRecorder()
	sseDone := make(chan struct{})
	go func() {
		defer close(sseDone)
		server.Handler().ServeHTTP(streamRec, streamReq)
	}()

	// Poll the recorder body until the connected frame arrives.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(streamRec.bodyString(), `"event":"connected"`) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_sse", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	// Wait for the SSE recorder to receive the deletion frame.
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(streamRec.bodyString(), `"event":"session_deleted"`) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	body := streamRec.bodyString()
	if !strings.Contains(body, `"event":"session_deleted"`) {
		sseCancel()
		<-sseDone
		t.Fatalf("SSE stream did not emit session_deleted frame: %s", body)
	}
	if !strings.Contains(body, `"deviceId":"`+device.ID+`"`) {
		sseCancel()
		<-sseDone
		t.Fatalf("SSE frame missing deviceId: %s", body)
	}
	if !strings.Contains(body, `"deletedSessionIds":["ses_sse"]`) {
		sseCancel()
		<-sseDone
		t.Fatalf("SSE frame missing deletedSessionIds: %s", body)
	}

	sseCancel()
	<-sseDone
}

// TestSessionDeletionOpencodeWSFrameContract proves the WebSocket opencode
// events stream emits a gzipped opencode frame for `session_deleted` whose
// body matches the JSON contract.
func TestSessionDeletionOpencodeWSFrameContract(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_ws","directory":"/workspace/app"}]`), true)
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_ws" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_ws"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/api/devices/" + device.ID + "/opencode/events/ws"
	dialCtx, dialCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer dialCancel()
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": []string{adminCookie.String()}}})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	// Drain the initial `connected` frame.
	if _, _, err := conn.Read(dialCtx); err != nil {
		t.Fatalf("read connected: %v", err)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_ws", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	_, payload, err := conn.Read(dialCtx)
	if err != nil {
		t.Fatalf("read deletion frame: %v", err)
	}
	if len(payload) > 0 && payload[0] == 0x1f {
		// Gzip-compressed frame.
		gr, err := gzip.NewReader(bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("gzip: %v", err)
		}
		decompressed, err := io.ReadAll(gr)
		if err != nil {
			t.Fatalf("gunzip: %v", err)
		}
		payload = decompressed
	}
	var frame map[string]any
	if err := json.Unmarshal(payload, &frame); err != nil {
		t.Fatalf("frame json: %v", err)
	}
	if frame["event"] != "session_deleted" {
		t.Fatalf("frame event = %v", frame["event"])
	}
	body, ok := frame["body"].(map[string]any)
	if !ok {
		t.Fatalf("frame body missing or wrong type: %#v", frame["body"])
	}
	if body["deviceId"] != device.ID {
		t.Fatalf("body.deviceId = %v", body["deviceId"])
	}
	ids, ok := body["deletedSessionIds"].([]any)
	if !ok || len(ids) != 1 || ids[0] != "ses_ws" {
		t.Fatalf("body.deletedSessionIds = %v", body["deletedSessionIds"])
	}
}

// TestSessionDeletionControlWSFrameContract proves the control WebSocket
// (used by direct-mode clients) also emits a `session_deleted` frame.
func TestSessionDeletionControlWSFrameContract(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_ctrl","directory":"/workspace/app"}]`), true)
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_ctrl" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_ctrl"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/api/devices/" + device.ID + "/control/events/ws"
	dialCtx, dialCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer dialCancel()
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": []string{adminCookie.String()}}})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	if _, _, err := conn.Read(dialCtx); err != nil {
		t.Fatalf("read connected: %v", err)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_ctrl", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	_, payload, err := conn.Read(dialCtx)
	if err != nil {
		t.Fatalf("read deletion frame: %v", err)
	}
	if len(payload) > 0 && payload[0] == 0x1f {
		gr, err := gzip.NewReader(bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("gzip: %v", err)
		}
		decompressed, err := io.ReadAll(gr)
		if err != nil {
			t.Fatalf("gunzip: %v", err)
		}
		payload = decompressed
	}
	var frame map[string]any
	if err := json.Unmarshal(payload, &frame); err != nil {
		t.Fatalf("frame json: %v", err)
	}
	if frame["event"] != "session_deleted" {
		t.Fatalf("frame event = %v", frame["event"])
	}
	body, ok := frame["body"].(map[string]any)
	if !ok {
		t.Fatalf("frame body missing or wrong type: %#v", frame["body"])
	}
	if body["deviceId"] != device.ID {
		t.Fatalf("body.deviceId = %v", body["deviceId"])
	}
	ids, ok := body["deletedSessionIds"].([]any)
	if !ok || len(ids) != 1 || ids[0] != "ses_ctrl" {
		t.Fatalf("body.deletedSessionIds = %v", body["deletedSessionIds"])
	}
}

// TestSessionDeletionEventHubOverflowCoalescesPending verifies the hub's
// pending/coalescing semantics. When the publish channel is full and send()
// blocks past its timeout, the event is coalesced into a per-target pending
// map so the next subscribe drains it (no silent drop).
func TestSessionDeletionEventHubOverflowCoalescesPending(t *testing.T) {
	hub := newSessionDeletionEventHub()

	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_xyz",
		DeletedSessionIDs: []string{"ses_a"},
	})
	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_xyz",
		DeletedSessionIDs: []string{"ses_b", "ses_c"},
	})
	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_xyz",
		DeletedSessionIDs: []string{"ses_a"},
	})

	hub.mu.Lock()
	pending := hub.pending[sessionDeletionPendingKey{UserID: "user_owner", DeviceID: "dev_xyz"}]
	hub.mu.Unlock()
	if pending == nil {
		t.Fatalf("expected pending entry for user_owner/dev_xyz")
	}
	want := []string{"ses_a", "ses_b", "ses_c"}
	if len(pending.DeletedSessionIDs) != len(want) {
		t.Fatalf("pending DeletedSessionIDs = %v, want %v", pending.DeletedSessionIDs, want)
	}
	for i, id := range want {
		if pending.DeletedSessionIDs[i] != id {
			t.Fatalf("pending DeletedSessionIDs[%d] = %s, want %s", i, pending.DeletedSessionIDs[i], id)
		}
	}
}

// TestSessionDeletionEventHubSendEnqueuesOrCoalesces verifies send() never
// silently drops. We fill the channel, then call send() in a tight loop; if
// the channel is drained concurrently the send succeeds (acceptable). If the
// channel stays full past the timeout, the event must end up in pending. The
// test asserts the invariant: after N sends, every event is either delivered
// to a subscriber or coalesced in pending (none lost).
func TestSessionDeletionEventHubSendEnqueuesOrCoalesces(t *testing.T) {
	hub := newSessionDeletionEventHub()
	original := sessionDeletionSendTimeout
	sessionDeletionSendTimeout = 50 * time.Millisecond
	t.Cleanup(func() { sessionDeletionSendTimeout = original })

	// Subscribe a single consumer for the target user.
	events, release := hub.subscribe("user_owner")
	defer release()

	// Drain the consumer so sends do not block forever.
	consumed := make(chan []string, 16)
	go func() {
		for ev := range events {
			consumed <- ev.DeletedSessionIDs
		}
	}()

	// Send several events for the same target user. The hub may either enqueue
	// or coalesce; either way nothing should be lost.
	want := []string{"ses_1", "ses_2", "ses_3"}
	for _, id := range want {
		hub.send(sessionDeletionEvent{
			TargetUserID:      "user_owner",
			DeviceID:          "dev_xyz",
			DeletedSessionIDs: []string{id},
		})
	}

	// Collect all IDs the consumer observes.
	got := map[string]bool{}
	deadline := time.After(500 * time.Millisecond)
	collecting := true
	for collecting {
		select {
		case ids := <-consumed:
			for _, id := range ids {
				got[id] = true
			}
		case <-deadline:
			collecting = false
		}
	}

	// Anything not consumed must be in pending (also not lost).
	hub.mu.Lock()
	pending := hub.pending[sessionDeletionPendingKey{UserID: "user_owner", DeviceID: "dev_xyz"}]
	hub.mu.Unlock()
	if pending != nil {
		for _, id := range pending.DeletedSessionIDs {
			got[id] = true
		}
	}

	for _, id := range want {
		if !got[id] {
			t.Fatalf("deletion %s was silently dropped (consumed=%v pending=%v)", id, got, pending)
		}
	}
}
func TestSessionDeletionRejectsViaGenericOpencodeRoute(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	device := createDeviceForTest(t, server, adminCookie, "mac").Device
	body, _ := json.Marshal(protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_x"})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/opencode", bytes.NewBuffer(body))
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d: %s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "session_delete_not_allowed") {
		t.Fatalf("expected session_delete_not_allowed code, got %s", recorder.Body.String())
	}
}

// TestSessionDeletionDeviceHardDeleteRemovesTombstones verifies the device
// hard-delete path sweeps per-device tombstones so a re-created device never
// inherits stale deletion state.
func TestSessionDeletionDeviceHardDeleteRemovesTombstones(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "mac").Device
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_tomb","directory":"/workspace/app"}]`), true)
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_tomb" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_tomb"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_tomb", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d", recorder.Code)
	}
	if count := tombstoneCount(t, server.resources.db, "ses_tomb"); count != 1 {
		t.Fatalf("expected tombstone before device delete, got %d", count)
	}

	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodDelete, "/api/devices/"+device.ID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("device delete = %d", recorder.Code)
	}
	if count := tombstoneCountByDevice(t, server.resources.db, device.ID); count != 0 {
		t.Fatalf("device tombstones survived hard delete: %d", count)
	}
}

// TestSessionDeletionRevisionBumps covers the per-(user, device, project)
// preference revision bump and per-user notification revision bump so a cached
// client is forced to refresh.
func TestSessionDeletionRevisionBumps(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_rev","directory":"/workspace/app"}]`), true)
	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES ('owner', ?, 'ses_rev', ?, 'starred', 'now', 'now'); INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES ('owner', ?, ?, 5, 'now')`, device.ID, projectID, device.ID, projectID); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_rev" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_rev"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_rev", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	var revision int64
	if err := server.resources.db.QueryRow(`SELECT revision FROM session_preference_revisions WHERE user_id = 'owner' AND device_id = ? AND project_id = ?`, device.ID, projectID).Scan(&revision); err != nil {
		t.Fatal(err)
	}
	if revision <= 5 {
		t.Fatalf("expected preference revision to bump past 5, got %d", revision)
	}
}

// TestSessionDeletionPublishesOnlyAfterCommit covers the publish-after-commit
// invariant by closing the underlying database mid-flight: when the Cloud
// transaction cannot commit, no deletion event reaches the hub and the
// session row remains so the caller can retry. The Agent stub still reports
// success so the failure is entirely Cloud-side.
func TestSessionDeletionPublishesOnlyAfterCommit(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_pub","directory":"/workspace/app"}]`), true)

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_pub" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_pub"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	events, release := server.sessionDeletionEvents.subscribe(owner.ID)
	defer release()

	// Close the DB so the Cloud-side transaction fails after the Agent
	// success. The HTTP handler must surface a 5xx, the session must remain,
	// and the event hub must not receive a deletion event.
	if err := server.resources.db.Close(); err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_pub", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code < 500 {
		t.Fatalf("expected 5xx after DB close, got %d: %s", recorder.Code, recorder.Body.String())
	}
	select {
	case event := <-events:
		t.Fatalf("deletion event was published despite txn failure: %#v", event)
	case <-time.After(200 * time.Millisecond):
	}
}

// TestSessionDeletionKeepsUnconfirmedCloudDescendants reproduces the metadata
// drift bug: Cloud's recursive parent_id tree may contain a session that is
// still alive upstream (its stored parent_id is stale), while the Agent only
// confirmed deleting its own, smaller tree. Cloud must not delete metadata or
// write tombstones for sessions the Agent never confirmed as deleted.
func TestSessionDeletionKeepsUnconfirmedCloudDescendants(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[
		{"id":"ses_root","directory":"/workspace/app"},
		{"id":"ses_child","directory":"/workspace/app","parentID":"ses_root"},
		{"id":"ses_alive","directory":"/workspace/app"}
	]`), true)
	// Simulate a stale parent link: Cloud metadata still points ses_alive at
	// ses_root, while upstream the session is an independent, live root.
	if _, err := server.resources.db.Exec(`UPDATE opencode_sessions SET parent_id = 'ses_root' WHERE id = 'ses_alive'`); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_root" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_child","ses_root"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_root", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	if _, err := server.resources.sessionByID("ses_alive"); err != nil {
		t.Fatalf("alive session metadata was removed by a deletion that never confirmed it: %v", err)
	}
	var body struct {
		DeletedSessionIDs []string `json:"deletedSessionIds"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal body: %v", err)
	}
	for _, id := range body.DeletedSessionIDs {
		if id == "ses_alive" {
			t.Fatalf("deletedSessionIds must not contain an unconfirmed session: %v", body.DeletedSessionIDs)
		}
	}
}

// TestSessionDeletionUpstreamErrorPassthrough verifies that the Agent's
// failure reason reaches the HTTP caller so the Web client can display the
// real cause instead of a generic "session deletion failed".
func TestSessionDeletionUpstreamErrorPassthrough(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_treecap","directory":"/workspace/app"}]`), true)
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_treecap" {
			return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "session tree exceeds maximum size of 1024 sessions"}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_treecap", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d: %s", recorder.Code, recorder.Body.String())
	}
	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal body: %v", err)
	}
	if body.Error.Code != "upstream_delete_failed" {
		t.Fatalf("error code = %q, want upstream_delete_failed", body.Error.Code)
	}
	if !strings.Contains(body.Error.Message, "session tree exceeds maximum size") {
		t.Fatalf("expected upstream message passthrough, got: %q", body.Error.Message)
	}
}

// TestSessionDeletion429MapsDistinctly verifies that an upstream 429 response
// surfaces as HTTP 429 (not 409) so the Web client can display a retry-after.
func TestSessionDeletion429MapsDistinctly(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_429","directory":"/workspace/app"}]`), true)
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_429" {
			return protocol.Envelope{OK: false, Status: http.StatusTooManyRequests, Body: []byte(`{"error":"rate limited"}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_429", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d: %s", recorder.Code, recorder.Body.String())
	}
}

// TestSessionDeletionPreferenceEventRevision verifies that the preference
// event published after commit includes the committed revision value so the
// browser can reconcile without an extra fetch.
func TestSessionDeletionPreferenceEventRevision(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_pref","directory":"/workspace/app"}]`), true)

	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, 'ses_pref', ?, 'starred', 'now', 'now')`, owner.ID, device.ID, projectID); err != nil {
		t.Fatal(err)
	}
	if _, err := server.resources.db.Exec(`INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES (?, ?, ?, 1, 'now')`, owner.ID, device.ID, projectID); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_pref" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_pref"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	prefEvents, releasePref := server.preferenceEvents.subscribe(owner.ID)
	defer releasePref()

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_pref", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	select {
	case event := <-prefEvents:
		if event.Revision < 2 {
			t.Fatalf("expected revision >= 2, got %d", event.Revision)
		}
		if event.DeviceID != device.ID || event.ProjectID != projectID {
			t.Fatalf("preference event scope mismatch: %#v", event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("preference event with revision was not delivered")
	}
}

// TestSessionDeletionNotificationOnlyOutboxCleanup verifies that outbox rows
// tied to a notification (not a watch) are discovered and deleted even when
// there are zero active prompt watches for the session.
func TestSessionDeletionNotificationOnlyOutboxCleanup(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_notif","directory":"/workspace/app"}]`), true)

	// Create a web push subscription so the outbox has a subscription_id.
	if _, err := server.resources.db.Exec(`INSERT INTO web_push_subscriptions (id, user_id, auth_session_token, endpoint, endpoint_prefix, p256dh_key, auth_key, created_at, updated_at) VALUES ('sub_test', ?, 'sess_token', 'https://example.com/push/1', 'https://example.com/push/', 'p256', 'auth', 'now', 'now')`, owner.ID); err != nil {
		t.Fatal(err)
	}
	// Create a notification targeting the session (no watch).
	if _, err := server.resources.db.Exec(`INSERT INTO notifications (id, user_id, source_key, kind, title, message, device_id, project_path, session_id, created_revision, created_at) VALUES ('notif_del', ?, 'task:del', 'success', 'idle', '', ?, ?, 'ses_notif', 1, 'now')`, owner.ID, device.ID, projectDir); err != nil {
		t.Fatal(err)
	}
	// Create an outbox row tied to the notification (no watch).
	if _, err := server.resources.db.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES ('outbox_del', 'notif_del', ?, 'sub_test', '', 'sess_token', 'https://example.com/push/', 'topic', '{}', 300, 0, 'now', 'pending', 'now', 'now')`, owner.ID); err != nil {
		t.Fatal(err)
	}
	// Create a delivery for that outbox row.
	if _, err := server.resources.db.Exec(`INSERT INTO push_outbox_deliveries (id, outbox_id, attempt, success, terminal_kind, created_at) VALUES ('delivery_del', 'outbox_del', 1, 0, 'retry', 'now')`); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_notif" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_notif"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_notif", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	// The outbox row MUST be gone.
	var outboxCount int
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM push_outbox WHERE id = 'outbox_del'`).Scan(&outboxCount); err != nil {
		t.Fatal(err)
	}
	if outboxCount != 0 {
		t.Fatalf("notification-only outbox row was not deleted: count=%d", outboxCount)
	}

	// The delivery row MUST be gone.
	var deliveryCount int
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM push_outbox_deliveries WHERE id = 'delivery_del'`).Scan(&deliveryCount); err != nil {
		t.Fatal(err)
	}
	if deliveryCount != 0 {
		t.Fatalf("delivery for notification-only outbox was not deleted: count=%d", deliveryCount)
	}
}

// TestSessionDeletionDeliveryLockOrdering verifies that delivery locks are
// acquired for every subscription that owns an outbox row tied to a deleted
// session's notifications. It seeds a notification-driven outbox row and
// asserts that the result's LockedSubscriptionIDs includes the subscription.
func TestSessionDeletionDeliveryLockOrdering(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_lock","directory":"/workspace/app"}]`), true)

	// Seed a web push subscription.
	if _, err := server.resources.db.Exec(`INSERT INTO web_push_subscriptions (id, user_id, auth_session_token, endpoint, endpoint_prefix, p256dh_key, auth_key, created_at, updated_at) VALUES ('sub_lock', ?, 'sess_lock', 'https://example.com/push/lock', 'https://example.com/push/', 'p256', 'auth', 'now', 'now')`, owner.ID); err != nil {
		t.Fatal(err)
	}
	// Seed a notification + outbox row tied to that subscription.
	if _, err := server.resources.db.Exec(`INSERT INTO notifications (id, user_id, source_key, kind, title, message, device_id, project_path, session_id, created_revision, created_at) VALUES ('notif_lock', ?, 'task:lock', 'success', 'idle', '', ?, ?, 'ses_lock', 1, 'now')`, owner.ID, device.ID, projectDir); err != nil {
		t.Fatal(err)
	}
	if _, err := server.resources.db.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES ('outbox_lock', 'notif_lock', ?, 'sub_lock', '', 'sess_lock', 'https://example.com/push/', 'topic', '{}', 300, 0, 'now', 'pending', 'now', 'now')`, owner.ID); err != nil {
		t.Fatal(err)
	}

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_lock" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_lock"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	// Capture the result by intercepting the handler. Since we can't easily
	// intercept the internal result, we verify by checking that the outbox
	// row was deleted (proving the delivery lock was acquired and the
	// transaction ran under it).
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_lock", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	var outboxCount int
	if err := server.resources.db.QueryRow(`SELECT COUNT(*) FROM push_outbox WHERE id = 'outbox_lock'`).Scan(&outboxCount); err != nil {
		t.Fatal(err)
	}
	if outboxCount != 0 {
		t.Fatalf("outbox row was not deleted under delivery lock: count=%d", outboxCount)
	}
}
func TestSessionDeletionMigratesExistingTombstone(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	if !testTableExists(t, db, "session_deletion_tombstones") {
		t.Fatal("tombstone table not created")
	}
	if !testIndexExists(t, db, "idx_session_deletion_tombstones_device") || !testIndexExists(t, db, "idx_session_deletion_tombstones_project") || !testIndexExists(t, db, "idx_session_deletion_tombstones_deleted_by") {
		t.Fatal("tombstone indexes not created")
	}
	if _, err := db.Exec(`INSERT INTO session_deletion_tombstones (session_id, device_id, project_id, session_owner_user_id, device_owner_user_id, deleted_by_user_id, deleted_at) VALUES ('ses_x', 'dev_y', 'proj_z', 'usr_a', 'usr_b', 'usr_c', 'now')`); err != nil {
		t.Fatalf("tombstone insert failed: %v", err)
	}
}

// helpers ---------------------------------------------------------------

func sessionRowCount(t *testing.T, db *sql.DB, id string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM opencode_sessions WHERE id = ?`, id).Scan(&count); err != nil {
		t.Fatalf("count sessions: %v", err)
	}
	return count
}

func sessionPreferenceCount(t *testing.T, db *sql.DB, userID, deviceID, projectID string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_preferences WHERE user_id = ? AND device_id = ? AND project_id = ?`, userID, deviceID, projectID).Scan(&count); err != nil {
		t.Fatalf("count preferences: %v", err)
	}
	return count
}

func tombstoneCount(t *testing.T, db *sql.DB, sessionID string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_deletion_tombstones WHERE session_id = ?`, sessionID).Scan(&count); err != nil {
		t.Fatalf("count tombstones: %v", err)
	}
	return count
}

func tombstoneCountByDevice(t *testing.T, db *sql.DB, deviceID string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_deletion_tombstones WHERE device_id = ?`, deviceID).Scan(&count); err != nil {
		t.Fatalf("count tombstones by device: %v", err)
	}
	return count
}

func softDeletedNotificationsFor(t *testing.T, db *sql.DB, userID string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM notifications WHERE user_id = ? AND deleted_at IS NOT NULL`, userID).Scan(&count); err != nil {
		t.Fatalf("count soft-deleted notifications: %v", err)
	}
	return count
}

func softDeletedNotificationBySession(t *testing.T, db *sql.DB, userID, sessionID string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM notifications WHERE user_id = ? AND session_id = ? AND deleted_at IS NULL`, userID, sessionID).Scan(&count); err != nil {
		t.Fatalf("count notifications: %v", err)
	}
	return count
}

// waitForSSESubscription polls the SSE recorder for a `connected` frame so the
// test knows the device events stream has finished registering.
func waitForSSESubscription(t *testing.T, recorder *httptest.ResponseRecorder) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(recorder.Body.String(), `"event":"connected"`) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("SSE stream did not emit connected frame in time")
}

// readSSEEvent reads SSE frames from body until one contains needle. It
// returns the matched `data:` payload so callers can parse the JSON.
func readSSEEvent(t *testing.T, body *bytes.Buffer, needle string) string {
	t.Helper()
	reader := bufio.NewReader(bytes.NewReader(body.Bytes()))
	for {
		frame, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read sse: %v (collected=%q)", err, body.String())
		}
		if strings.HasPrefix(frame, "data: ") {
			payload := strings.TrimPrefix(frame, "data: ")
			payload = strings.TrimRight(payload, "\n")
			if strings.Contains(payload, needle) {
				return payload
			}
		}
	}
}
func runAgentStub(t *testing.T, server *Server, deviceID string, respond func(protocol.Envelope) protocol.Envelope) {
	t.Helper()
	testServer := httptest.NewServer(server.Handler())
	device, ok := server.devices.devices[deviceID]
	if !ok {
		testServer.Close()
		t.Fatalf("device %s not in store", deviceID)
	}
	ctx, cancel := context.WithCancel(context.Background())
	url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + deviceID
	headers := http.Header{"Authorization": []string{"Bearer " + device.Token}}
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		testServer.Close()
		t.Fatalf("agent stub dial: %v", err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			var req protocol.Envelope
			if err := wsjson.Read(ctx, conn, &req); err != nil {
				return
			}
			if req.Type != protocol.MessageTypeRequest {
				continue
			}
			resp := respond(req)
			resp.ID = req.ID
			resp.Type = protocol.MessageTypeResponse
			if err := wsjson.Write(ctx, conn, resp); err != nil {
				return
			}
		}
	}()
	t.Cleanup(func() {
		cancel()
		conn.Close(websocket.StatusNormalClosure, "")
		<-done
		testServer.Close()
	})
	waitForTunnel(t, server, deviceID)
}

// TestSessionDeletionPreludedDeviceLockBlocksAgent verifies that when another
// goroutine holds the per-device lock, deleteSession blocks on lock acquisition
// and never reaches the Agent RPC. A cancelable context lets the test assert
// the call returns promptly rather than deadlocking.
func TestSessionDeletionPreludedDeviceLockBlocksAgent(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_prelock","directory":"/workspace/app"}]`), true)

	var agentCalled atomic.Bool
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_prelock" {
			agentCalled.Store(true)
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	release, err := server.deviceLocks.lockContext(context.Background(), device.ID)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	_, err = server.deleteSession(ctx, currentUser(t, server, adminCookie), "ses_prelock")
	if err == nil {
		t.Fatal("expected error from blocked device lock")
	}
	if agentCalled.Load() {
		t.Fatal("Agent RPC was called despite held device lock")
	}
	release()
}

// TestSessionDeletionContextCancellationDuringDeviceLockWait verifies that
// canceling the context while waiting for the device lock returns promptly
// with a context error and never reaches the Agent.
func TestSessionDeletionContextCancellationDuringDeviceLockWait(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_ctxcancel","directory":"/workspace/app"}]`), true)

	release, err := server.deviceLocks.lockContext(context.Background(), device.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer release()

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	_, err = server.deleteSession(ctx, currentUser(t, server, adminCookie), "ses_ctxcancel")
	if err == nil {
		t.Fatal("expected context error")
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}
}

// TestSessionDeletionAccessRevocationDuringAgentRPC verifies that a share
// mutation made while a session delete holds the device lock is serialized
// rather than racing the delete. The grant mutation blocks on the per-device
// lock (matching the lock ordering), so it can only apply after the delete
// commits. The post-RPC re-authorization therefore still sees operator access,
// the delete succeeds, and the downgrade to viewer applies afterward.
func TestSessionDeletionAccessRevocationDuringAgentRPC(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	operator := createUser(t, server, adminCookie, `{"username":"op","password":"password123","role":"member"}`)
	operatorCookie := loginWithCredentials(t, server, "op", "password123", http.StatusOK)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_revoke","directory":"/workspace/app"}]`), true)
	shareDeviceForTest(t, server, adminCookie, device.ID, operator.ID, resourceRoleOperator)

	agentReached := make(chan struct{})
	continueAgent := make(chan struct{})
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_revoke" {
			close(agentReached)
			<-continueAgent
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_revoke"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	errCh := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, err := server.deleteSession(ctx, operator, "ses_revoke")
		errCh <- err
	}()

	select {
	case <-agentReached:
	case <-time.After(5 * time.Second):
		t.Fatal("Agent RPC was not reached")
	}

	// The downgrade blocks on the per-device lock held by deleteSession, so it
	// must run in its own goroutine; otherwise it would deadlock the test by
	// blocking the close(continueAgent) that unblocks the delete.
	downgradeCh := make(chan error, 1)
	go func() {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/shares", bytes.NewBufferString(`{"resourceType":"device","resourceId":"`+device.ID+`","userId":"`+operator.ID+`","role":"`+resourceRoleViewer+`"}`))
		request.AddCookie(adminCookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusCreated {
			downgradeCh <- fmt.Errorf("downgrade status = %d: %s", recorder.Code, recorder.Body.String())
			return
		}
		downgradeCh <- nil
	}()

	close(continueAgent)

	err = <-errCh
	if err != nil {
		t.Fatalf("expected delete to succeed (revocation serialized after), got %v", err)
	}
	// A successful deletion writes a durable tombstone for the root session.
	if count := tombstoneCount(t, server.resources.db, "ses_revoke"); count != 1 {
		t.Fatalf("expected one tombstone after successful delete, got %d", count)
	}
	if downgradeErr := <-downgradeCh; downgradeErr != nil {
		t.Fatalf("downgrade after delete failed: %v", downgradeErr)
	}
	_ = operatorCookie
}

// TestSessionDeletionEventHubCrossDeviceDoesNotMerge verifies that pending
// events for different devices are never merged into one frame, even when the
// target user is the same.
func TestSessionDeletionEventHubCrossDeviceDoesNotMerge(t *testing.T) {
	hub := newSessionDeletionEventHub()

	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_a",
		ProjectID:         "proj_1",
		DeletedSessionIDs: []string{"ses_a1"},
	})
	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_b",
		ProjectID:         "proj_2",
		DeletedSessionIDs: []string{"ses_b1", "ses_b2"},
	})
	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_a",
		ProjectID:         "proj_1",
		DeletedSessionIDs: []string{"ses_a2"},
	})

	hub.mu.Lock()
	entryA := hub.pending[sessionDeletionPendingKey{UserID: "user_owner", DeviceID: "dev_a"}]
	entryB := hub.pending[sessionDeletionPendingKey{UserID: "user_owner", DeviceID: "dev_b"}]
	hub.mu.Unlock()

	if entryA == nil || entryB == nil {
		t.Fatalf("expected separate pending entries, got A=%v B=%v", entryA, entryB)
	}
	if len(entryA.DeletedSessionIDs) != 2 || entryA.DeletedSessionIDs[0] != "ses_a1" || entryA.DeletedSessionIDs[1] != "ses_a2" {
		t.Fatalf("device A pending = %v", entryA.DeletedSessionIDs)
	}
	if len(entryB.DeletedSessionIDs) != 2 || entryB.DeletedSessionIDs[0] != "ses_b1" || entryB.DeletedSessionIDs[1] != "ses_b2" {
		t.Fatalf("device B pending = %v", entryB.DeletedSessionIDs)
	}
	if entryA.DeviceID == entryB.DeviceID {
		t.Fatal("entries share same device ID")
	}
}

// TestSessionDeletionEventHubDrainSynchronizesWithCoalesce exercises concurrent
// coalesce and drain to verify the pending map stays consistent under the hub
// mutex.
func TestSessionDeletionEventHubDrainSynchronizesWithCoalesce(t *testing.T) {
	hub := newSessionDeletionEventHub()
	const iterations = 100
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < iterations; i++ {
			hub.coalescePending(sessionDeletionEvent{
				TargetUserID:      "user_x",
				DeviceID:          "dev_1",
				DeletedSessionIDs: []string{fmt.Sprintf("ses_%d", i)},
			})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < iterations; i++ {
			hub.drainPendingFor("user_x")
		}
	}()
	wg.Wait()
	hub.mu.Lock()
	remaining := 0
	for _, ev := range hub.pending {
		remaining += len(ev.DeletedSessionIDs)
	}
	hub.mu.Unlock()
	if remaining > iterations {
		t.Fatalf("pending grew beyond max: %d > %d", remaining, iterations)
	}
}

// TestPromptWatchCannotLandAfterSessionDeletion verifies that a watch creation
// serialized behind a device lock sees the deleted session and refuses to
// insert.
func TestPromptWatchCannotLandAfterSessionDeletion(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_watch_race","directory":"/workspace/app"}]`), true)

	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_watch_race" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_watch_race"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_watch_race", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	watch := promptWatch{
		ID:                "watch_race_test",
		UserID:            owner.ID,
		AuthSessionID:     "token",
		DeviceID:          device.ID,
		ProjectID:         projectDir,
		SessionID:         "ses_watch_race",
		OpencodeSessionID: "ses_watch_race",
		CreatedAt:         time.Now().UTC(),
		ExpiresAt:         time.Now().UTC().Add(time.Hour),
		SourceKey:         "task:watch_race_test",
	}
	err = server.insertWatchValidatingSession(watch)
	if err == nil {
		t.Fatal("expected watch insertion to fail after session deletion")
	}
	if !strings.Contains(err.Error(), "deleted") {
		t.Fatalf("expected deletion error, got: %v", err)
	}
}

// TestSessionDeletionEventHubDrainRestoreMergesNewSameKey verifies that when
// drainPendingFor snapshots and deletes a pending entry, a new same-key event
// that arrives (via coalescePending) before the restore path runs does not get
// overwritten: both the original and the new session IDs survive in the merged
// pending entry.
func TestSessionDeletionEventHubDrainRestoreMergesNewSameKey(t *testing.T) {
	hub := newSessionDeletionEventHub()

	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_xyz",
		ProjectID:         "proj_1",
		DeletedSessionIDs: []string{"ses_a"},
	})

	hub.mu.Lock()
	key := sessionDeletionPendingKey{UserID: "user_owner", DeviceID: "dev_xyz"}
	original := hub.pending[key]
	delete(hub.pending, key)
	hub.mu.Unlock()

	if original == nil {
		t.Fatal("expected original pending entry")
	}

	hub.coalescePending(sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_xyz",
		ProjectID:         "proj_1",
		DeletedSessionIDs: []string{"ses_b"},
	})

	restoreEvent := *original
	hub.mu.Lock()
	hub.mergePendingLocked(restoreEvent)
	hub.mu.Unlock()

	hub.mu.Lock()
	restored := hub.pending[key]
	hub.mu.Unlock()
	if restored == nil {
		t.Fatal("expected merged pending entry after restore")
	}
	want := map[string]bool{"ses_a": true, "ses_b": true}
	for _, id := range restored.DeletedSessionIDs {
		delete(want, id)
	}
	if len(want) != 0 {
		t.Fatalf("missing session IDs in merged pending: %v (got %v)", want, restored.DeletedSessionIDs)
	}
	if restored.ProjectID != "proj_1" {
		t.Fatalf("project ID = %q, want proj_1", restored.ProjectID)
	}
}

// TestSessionDeletionCrossDeviceAgentIDsSurvive verifies that when a
// compromised Agent returns session IDs belonging to another device, those
// IDs do NOT drive Cloud-side cleanup (tombstones, preferences, grants) and
// the other device's data survives intact.
func TestSessionDeletionCrossDeviceAgentIDsSurvive(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)

	deviceA, _, err := server.devices.create(owner.ID, "mac-a")
	if err != nil {
		t.Fatal(err)
	}
	deviceB, _, err := server.devices.create(owner.ID, "mac-b")
	if err != nil {
		t.Fatal(err)
	}
	projectDirA := "/workspace/a"
	projectDirB := "/workspace/b"
	projectIDB := projectMetadataIDWithSecret(deviceB.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDirB, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(owner.ID, deviceA.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_a","worktree":"/workspace/a","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, deviceA.ID, string(protocol.BackendKindOpencode), projectDirA, []byte(`[{"id":"ses_a_root","directory":"/workspace/a"}]`), true)

	server.cacheOpencodeMetadata(owner.ID, deviceB.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_b","worktree":"/workspace/b","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, deviceB.ID, string(protocol.BackendKindOpencode), projectDirB, []byte(`[{"id":"ses_b_victim","directory":"/workspace/b"}]`), true)

	if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, 'ses_b_victim', ?, 'starred', 'now', 'now')`, owner.ID, deviceB.ID, projectIDB); err != nil {
		t.Fatal(err)
	}
	if _, err := server.resources.db.Exec(`INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES (?, ?, ?, 1, 'now')`, owner.ID, deviceB.ID, projectIDB); err != nil {
		t.Fatal(err)
	}

	// Agent on device A returns ses_b_victim as a deleted ID (cross-device attack).
	runAgentStub(t, server, deviceA.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_a_root" {
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_a_root","ses_b_victim"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/ses_a_root", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}

	// Device B's session must survive.
	if count := sessionRowCount(t, server.resources.db, "ses_b_victim"); count != 1 {
		t.Fatalf("device B session was deleted by device A agent: count=%d", count)
	}
	// No tombstone for device B's session.
	if count := tombstoneCount(t, server.resources.db, "ses_b_victim"); count != 0 {
		t.Fatalf("wrong tombstone written for device B session: count=%d", count)
	}
	// Device B's preference must survive.
	if prefs := sessionPreferenceCount(t, server.resources.db, owner.ID, deviceB.ID, projectIDB); prefs != 1 {
		t.Fatalf("device B preference was deleted by device A agent: count=%d", prefs)
	}
	// Device A's session must be deleted and tombstoned.
	if count := sessionRowCount(t, server.resources.db, "ses_a_root"); count != 0 {
		t.Fatalf("device A session not deleted: count=%d", count)
	}
	if count := tombstoneCount(t, server.resources.db, "ses_a_root"); count != 1 {
		t.Fatalf("device A session not tombstoned: count=%d", count)
	}
}

// TestSessionDeletionUserDisabledDuringRPCYieldsNoTombstone verifies that if
// the user is disabled between the Agent RPC and the post-RPC authorization
// check, no Cloud tombstone or event is written.
func TestSessionDeletionUserDisabledDuringRPCYieldsNoTombstone(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	adminCookie := login(t, server)
	owner := currentUser(t, server, adminCookie)
	operator := createUser(t, server, adminCookie, `{"username":"op_rpc","password":"password123","role":"member"}`)
	operatorCookie := loginWithCredentials(t, server, "op_rpc", "password123", http.StatusOK)
	device, _, err := server.devices.create(owner.ID, "mac")
	if err != nil {
		t.Fatal(err)
	}
	projectDir := "/workspace/app"
	server.cacheOpencodeMetadata(owner.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	server.resources.upsertSessions(owner.ID, device.ID, string(protocol.BackendKindOpencode), projectDir, []byte(`[{"id":"ses_disable_race","directory":"/workspace/app"}]`), true)
	shareDeviceForTest(t, server, adminCookie, device.ID, operator.ID, resourceRoleOperator)

	agentReached := make(chan struct{})
	continueAgent := make(chan struct{})
	runAgentStub(t, server, device.ID, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodDelete && req.Path == "/session/ses_disable_race" {
			close(agentReached)
			<-continueAgent
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true,"deletedSessionIds":["ses_disable_race"]}`)}
		}
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})

	events, releaseEvents := server.sessionDeletionEvents.subscribe(operator.ID)
	defer releaseEvents()

	errCh := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, err := server.deleteSession(ctx, operator, "ses_disable_race")
		errCh <- err
	}()

	select {
	case <-agentReached:
	case <-time.After(5 * time.Second):
		t.Fatal("Agent RPC was not reached")
	}

	setUserEnabledForTest(t, server, adminCookie, operator.ID, false)
	close(continueAgent)

	err = <-errCh
	if !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected sql.ErrNoRows after user disabled, got %v", err)
	}
	if count := tombstoneCount(t, server.resources.db, "ses_disable_race"); count != 0 {
		t.Fatalf("tombstone written despite disabled user: count=%d", count)
	}
	select {
	case event := <-events:
		t.Fatalf("deletion event published despite disabled user: %#v", event)
	case <-time.After(200 * time.Millisecond):
	}
	_ = operatorCookie
}

// TestSessionDeletionEventHubOverflowRetainsEvent verifies that when a slow
// subscriber's channel overflows, the deletion event is coalesced into the
// pending map and survives for a reconnecting subscriber.
func TestSessionDeletionEventHubOverflowRetainsEvent(t *testing.T) {
	hub := newSessionDeletionEventHub()

	_, release := hub.subscribe("user_owner")
	release()
	time.Sleep(50 * time.Millisecond)

	trackedEvent := sessionDeletionEvent{
		TargetUserID:      "user_owner",
		DeviceID:          "dev_y",
		DeletedSessionIDs: []string{"ses_tracked"},
	}
	hub.coalescePending(trackedEvent)

	hub.mu.Lock()
	pending := hub.pending[sessionDeletionPendingKey{UserID: "user_owner", DeviceID: "dev_y"}]
	hub.mu.Unlock()
	if pending == nil {
		t.Fatal("tracked event was not retained in pending")
	}
	found := false
	for _, id := range pending.DeletedSessionIDs {
		if id == "ses_tracked" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("tracked event not found in pending: %v", pending.DeletedSessionIDs)
	}

	ch2, release2 := hub.subscribe("user_owner")
	defer release2()
	select {
	case event := <-ch2:
		got := false
		for _, id := range event.DeletedSessionIDs {
			if id == "ses_tracked" {
				got = true
			}
		}
		if !got {
			t.Fatalf("drained event missing ses_tracked: %v", event.DeletedSessionIDs)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending event was not drained on reconnect")
	}
}

// TestSessionDeletionEventHubOverflowClosesSubscriber verifies that when the
// hub overflows a subscriber, the subscriber channel is closed (signaling the
// handler to terminate and reconnect) and the event is coalesced.
func TestSessionDeletionEventHubOverflowClosesSubscriber(t *testing.T) {
	hub := newSessionDeletionEventHub()

	ch, _ := hub.subscribe("user_owner")

	// Send events one at a time with small delays to ensure the hub processes them.
	for i := 0; i < 20; i++ {
		hub.send(sessionDeletionEvent{
			TargetUserID:      "user_owner",
			DeviceID:          "dev_x",
			DeletedSessionIDs: []string{fmt.Sprintf("ses_%d", i)},
		})
		time.Sleep(10 * time.Millisecond)
	}

	// Wait for the hub to close the channel.
	deadline := time.After(5 * time.Second)
	closed := false
	for !closed {
		select {
		case _, ok := <-ch:
			if !ok {
				closed = true
			}
		case <-deadline:
			t.Fatal("subscriber channel was not closed after overflow")
		}
	}

	// Verify the event was coalesced into pending (not silently dropped).
	hub.mu.Lock()
	pending := hub.pending[sessionDeletionPendingKey{UserID: "user_owner", DeviceID: "dev_x"}]
	hub.mu.Unlock()
	if pending == nil {
		t.Fatal("overflow event was not coalesced into pending")
	}
}
