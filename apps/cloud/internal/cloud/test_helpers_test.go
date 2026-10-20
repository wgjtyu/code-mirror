package cloud

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

// stopTestCloudServer shuts down a standalone test server's live background
// work in a safe order (push dispatcher, then the durable DB) so no background
// goroutine outlives the DB. It is idempotent and is used both from cleanup and
// mid-test before another process opens the same DB (restart tests).
func stopTestCloudServer(t *testing.T, server *Server) {
	t.Helper()
	if server == nil {
		return
	}
	stopDispatcherForTest(t, server)
	if server.pushDB != nil {
		_ = server.pushDB.Close()
	}
}

// newTestCloudServer creates a standalone Cloud server without the direct-close
// worker pool (these tests do not exercise direct leases) and registers a
// cleanup that stops its background work before closing the DB. t.Cleanup runs
// after the test's defers, so httptest servers and agent contexts (and the
// goroutines holding websockets to them) exit before the DB is closed.
func newTestCloudServer(t *testing.T, config Config) *Server {
	t.Helper()
	if config.DBPath == "" {
		config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	}
	server := newServer(config, 0)
	t.Cleanup(func() { stopTestCloudServer(t, server) })
	return server
}

// createDeviceForTestBackend is kept as a compatibility wrapper for tests that
// used to select an OpenCode, Pi, or hybrid ceiling. Pi is now the only
// backend, so the backendKind argument is ignored.
func createDeviceForTestBackend(t *testing.T, server *Server, cookie *http.Cookie, name string, backendKind string) createDeviceResponse {
	t.Helper()
	return createDeviceForTest(t, server, cookie, name)
}

// cacheOpencodeMetadata is a test-only seeding shim for retained tests that
// used to persist OpenCode metadata. It writes the same project and session
// rows into the Pi tables so tests can keep exercising device, grant, direct,
// and lifecycle behavior without an OpenCode runtime.
func (s *Server) cacheOpencodeMetadata(ownerUserID, deviceID string, request protocol.Envelope, response protocol.Envelope) {
	if s == nil || s.resources == nil || s.resources.db == nil {
		return
	}
	body := strings.TrimSpace(string(response.Body))
	entries := []json.RawMessage{}
	if strings.HasPrefix(body, "[") {
		_ = json.Unmarshal(response.Body, &entries)
	} else if body != "" {
		entries = append(entries, json.RawMessage(response.Body))
	}
	for _, raw := range entries {
		var item struct {
			ID        string `json:"id"`
			Worktree  string `json:"worktree"`
			Directory string `json:"directory"`
			Cwd       string `json:"cwd"`
			Title     string `json:"title"`
			UpdatedAt string `json:"updatedAt"`
		}
		if json.Unmarshal(raw, &item) != nil {
			continue
		}
		directory := cleanDirectory(item.Worktree)
		if directory == "" {
			directory = cleanDirectory(item.Cwd)
		}
		if directory == "" {
			directory = cleanDirectory(item.Directory)
		}
		if directory == "" {
			continue
		}
		projectID := s.resources.projectMetadataID(deviceID, directory)
		now := time.Now().UTC().Format(time.RFC3339Nano)
		updatedAt := item.UpdatedAt
		if updatedAt == "" {
			updatedAt = now
		}
		_, _ = s.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, title, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, directory) DO UPDATE SET owner_user_id = excluded.owner_user_id, updated_at = excluded.updated_at`,
			projectID, deviceID, ownerUserID, directory, item.Title, now, updatedAt)
		if item.ID == "" || item.Worktree != "" {
			continue
		}
		_, _ = s.resources.db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, title, message_count, persisted, active, created_at, modified_at, seen_at)
VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET title = excluded.title, modified_at = excluded.modified_at, seen_at = excluded.seen_at`,
			item.ID, deviceID, projectID, ownerUserID, item.ID, directory, item.Title, now, updatedAt, now)
	}
}
func waitForSSE(t *testing.T, reader *bufio.Reader, text string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read event stream: %v", err)
		}
		if strings.Contains(line, text) {
			return
		}
	}
	t.Fatalf("event stream did not contain %q before timeout", text)
}
func waitForCondition(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}

func serverChanNotifications(t *testing.T, server *Server, userID string) []Notification {
	t.Helper()
	notifications, _, _, err := server.notifications.snapshot(userID)
	if err != nil {
		t.Fatal(err)
	}
	return notifications
}
func serverChanOutboxCount(t *testing.T, server *Server, userID string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM serverchan_push_outbox WHERE user_id = ?", userID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func sessionRowCount(t *testing.T, db *sql.DB, id string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pi_sessions WHERE id = ?`, id).Scan(&count); err != nil {
		t.Fatalf("count sessions: %v", err)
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
