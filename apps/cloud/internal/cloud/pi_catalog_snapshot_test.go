package cloud

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func pushPiCatalogIndex(t *testing.T, server *Server, device Device, owner User, nativeID, cwd, title string, sequence uint64) protocol.PiSessionStatusIndexEvent {
	t.Helper()
	scope, err := server.piInteractionScope(owner, device.ID)
	if err != nil {
		t.Fatalf("pi interaction scope: %v", err)
	}
	event := protocol.PiSessionStatusIndexEvent{
		Type:     protocol.PiSessionStatusIndexEventReplaced,
		Epoch:    "abcdefghijklmnop",
		Sequence: sequence,
		Refs: []protocol.PiSessionStatusIndexRef{{
			SessionID:  nativeID,
			Cwd:        cwd,
			Status:     "idle",
			Title:      title,
			CreatedAt:  "2026-01-01T00:00:00Z",
			ModifiedAt: "2026-01-02T00:00:00Z",
		}},
	}
	server.applyPiCatalogIndex(device.ID, event, scope)
	return event
}

func listProjectSessionsRequest(t *testing.T, server *Server, cookie *http.Cookie, projectID, deviceID string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+projectID+"/sessions?deviceId="+deviceID+"&section=active&limit=30", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func TestPiCatalogSnapshotServesProjectWithoutTunnel(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "catalog_native")

	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "Pushed title", 1)

	// 没有隧道：只有快照命中才能返回 200。
	recorder := listProjectSessionsRequest(t, server, cookie, meta.ProjectID, device.ID)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if !strings.Contains(body, "Pushed title") || !strings.Contains(body, meta.ID) {
		t.Fatalf("catalog did not use the pushed snapshot: %s", body)
	}
}

func TestPiCatalogSnapshotUpdatesTitleAndFallsBackWhenStale(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "catalog_native")

	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "First title", 1)
	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "Second title", 2)

	var title string
	if err := server.resources.db.QueryRow(`SELECT COALESCE(title, '') FROM pi_sessions WHERE id = ?`, meta.ID).Scan(&title); err != nil {
		t.Fatal(err)
	}
	if title != "Second title" {
		t.Fatalf("title = %q, want the pushed title", title)
	}

	// 过期快照必须回退到隧道读取；设备离线时应报 503 而不是返回旧数据。
	server.piCatalogMu.Lock()
	snapshot := server.piCatalog[device.ID]
	snapshot.AppliedAt = time.Now().Add(-3 * piCatalogMaxAge)
	server.piCatalog[device.ID] = snapshot
	server.piCatalogMu.Unlock()

	recorder := listProjectSessionsRequest(t, server, cookie, meta.ProjectID, device.ID)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("stale snapshot status = %d body = %s", recorder.Code, recorder.Body.String())
	}
}

func TestPiResetClearsCatalogSnapshot(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "catalog_native")
	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "Title", 1)

	server.clearPiCatalogSnapshot(device.ID)
	if _, ok := server.cachedPiCatalogSnapshot(device.ID); ok {
		t.Fatal("snapshot survived a runtime reset")
	}
}

func TestPiCatalogSnapshotDoesNotServeEmptyProject(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "catalog_native")
	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "Pushed title", 1)

	// 同一快照下创建一个没有会话的项目；空快照不能替代隧道读取。
	emptyProjectID := server.resources.projectMetadataID(device.ID, "/work/empty")
	if _, err := server.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		emptyProjectID, device.ID, owner.ID, "/work/empty", "empty", time.Now().UTC().Format(time.RFC3339Nano), time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	recorder := listProjectSessionsRequest(t, server, cookie, emptyProjectID, device.ID)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("empty snapshot served without tunnel: status = %d body = %s", recorder.Code, recorder.Body.String())
	}
}
