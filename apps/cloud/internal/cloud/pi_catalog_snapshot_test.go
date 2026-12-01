package cloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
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

func TestPushedPiCatalogRequiresCompleteProjectBaseline(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "catalog_native")

	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "Pushed title", 1)
	recorder := listProjectSessionsRequest(t, server, cookie, meta.ProjectID, device.ID)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("single backend snapshot served without a complete baseline: %d %s", recorder.Code, recorder.Body)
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
	if err := server.resources.db.QueryRow(`SELECT COALESCE(title, '') FROM coding_sessions WHERE id = ?`, meta.ID).Scan(&title); err != nil {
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

func insertEmptyPiProject(t *testing.T, server *Server, device Device, owner User, directory string) string {
	t.Helper()
	projectID := server.resources.projectMetadataID(device.ID, directory)
	if _, err := server.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, owner.ID, directory, "empty", time.Now().UTC().Format(time.RFC3339Nano), time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	return projectID
}

func TestPiCatalogSnapshotDoesNotServeUnmarkedEmptyProject(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "catalog_native")
	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "Pushed title", 1)

	// 同一快照下创建一个没有会话的项目；没有权威空结果标记时不能替代隧道读取。
	emptyProjectID := insertEmptyPiProject(t, server, device, owner, "/work/empty")
	recorder := listProjectSessionsRequest(t, server, cookie, emptyProjectID, device.ID)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("unmarked empty snapshot served without tunnel: status = %d body = %s", recorder.Code, recorder.Body.String())
	}
}

// TestDerivedEmptyPiCatalogServesEmptyProject 证明一次权威 session.list 返回空
// 结果后，短时间内的目录请求可以直接复用空目录，不再每次回退到设备。
func TestDerivedEmptyPiCatalogServesEmptyProject(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	emptyProjectID := insertEmptyPiProject(t, server, device, owner, "/work/empty")

	server.mergePiCatalogProjectSnapshot(device.ID, "/work/empty", nil)

	recorder := listProjectSessionsRequest(t, server, cookie, emptyProjectID, device.ID)
	if recorder.Code != http.StatusOK {
		t.Fatalf("derived empty catalog status = %d body = %s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		Items []json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode empty catalog: %v", err)
	}
	if response.Items == nil || len(response.Items) != 0 {
		t.Fatalf("empty catalog items = %#v", response.Items)
	}
}

// TestPiCatalogEmptyProjectClearsWhenSessionAppears 证明状态索引带来新会话时，
// 空目录标记立即失效，目录返回新会话。
func TestPiCatalogEmptyProjectClearsWhenSessionAppears(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	emptyProjectID := insertEmptyPiProject(t, server, device, owner, "/work/empty")
	server.mergePiCatalogProjectSnapshot(device.ID, "/work/empty", nil)

	now := time.Now().UTC()
	meta := &piSessionRow{
		ID: "empty_later", DeviceID: device.ID, ProjectID: emptyProjectID,
		OwnerUserID: owner.ID, NativeID: "empty_later", Cwd: "/work/empty",
		Title: "Pi session", CreatedAt: now, ModifiedAt: now, SeenAt: now, Active: true,
	}
	if err := server.upsertPiSession(meta); err != nil {
		t.Fatalf("insert Pi session: %v", err)
	}
	pushPiCatalogIndex(t, server, device, owner, meta.NativeID, meta.Cwd, "Later title", 2)

	recorder := listProjectSessionsRequest(t, server, cookie, emptyProjectID, device.ID)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
	}
	if body := recorder.Body.String(); !strings.Contains(body, meta.ID) || !strings.Contains(body, "Later title") {
		t.Fatalf("empty catalog cache hid the new session: %s", body)
	}
}

func TestInvalidatedEmptyCatalogRetainsBaseline(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	const directory = "/work/empty"
	projectID := insertEmptyPiProject(t, server, device, owner, directory)
	server.mergePiCatalogProjectSnapshot(device.ID, directory, nil)
	server.invalidatePiCatalogProject(device.ID, directory)
	_, fresh, exists := server.completeProjectCatalog(device.ID, projectResource{ID: projectID, Directory: directory})
	if fresh || !exists {
		t.Fatalf("invalidated empty catalog: fresh=%t exists=%t", fresh, exists)
	}
	recorder := listProjectSessionsRequest(t, server, cookie, projectID, device.ID)
	if recorder.Code != http.StatusOK {
		t.Fatalf("last complete empty directory: %d %s", recorder.Code, recorder.Body)
	}
}

// TestDerivedPiCatalogSnapshotServesProjectWithoutTunnel 证明一次权威
// session.list 结果可以支撑后续目录请求，不再回退到设备重新列举。
func TestDerivedPiCatalogSnapshotServesProjectWithoutTunnel(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	meta := insertPiEventSession(t, server, device, owner.ID, "/work/proj", "derived_native")
	if _, err := server.resources.db.Exec(`UPDATE coding_sessions SET title = ? WHERE id = ?`, "Derived title", meta.ID); err != nil {
		t.Fatalf("update title: %v", err)
	}
	row, err := server.piSessionByID(meta.ID)
	if err != nil {
		t.Fatalf("reload session: %v", err)
	}
	server.mergePiCatalogProjectSnapshot(device.ID, meta.Cwd, []*piSessionRow{row})

	recorder := listProjectSessionsRequest(t, server, cookie, meta.ProjectID, device.ID)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if !strings.Contains(body, "Derived title") || !strings.Contains(body, meta.ID) {
		t.Fatalf("derived snapshot response missing session: %s", body)
	}
}

// TestDerivedPiCatalogSnapshotKeepsOtherProjects 证明补建一个项目不会丢掉其他
// 项目已经推送的 refs。
func TestDerivedPiCatalogSnapshotKeepsOtherProjects(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	first := insertPiEventSession(t, server, device, owner.ID, "/work/one", "derived_one")
	server.mergePiCatalogProjectSnapshot(device.ID, first.Cwd, nil)
	pushPiCatalogIndex(t, server, device, owner, first.NativeID, first.Cwd, "First title", 1)
	second := insertPiEventSession(t, server, device, owner.ID, "/work/two", "derived_two")
	secondRow, err := server.piSessionByID(second.ID)
	if err != nil {
		t.Fatalf("reload second session: %v", err)
	}
	server.mergePiCatalogProjectSnapshot(device.ID, second.Cwd, []*piSessionRow{secondRow})

	firstRecorder := listProjectSessionsRequest(t, server, cookie, first.ProjectID, device.ID)
	if firstRecorder.Code != http.StatusOK {
		t.Fatalf("first project status = %d body = %s", firstRecorder.Code, firstRecorder.Body.String())
	}
	if !strings.Contains(firstRecorder.Body.String(), "First title") {
		t.Fatalf("first project lost its pushed refs: %s", firstRecorder.Body.String())
	}
	secondRecorder := listProjectSessionsRequest(t, server, cookie, second.ProjectID, device.ID)
	if secondRecorder.Code != http.StatusOK {
		t.Fatalf("second project status = %d body = %s", secondRecorder.Code, secondRecorder.Body.String())
	}
	if !strings.Contains(secondRecorder.Body.String(), second.ID) {
		t.Fatalf("second project missing derived session: %s", secondRecorder.Body.String())
	}
}

// TestProjectCatalogServesFromDerivedSnapshot 证明目录请求在第一次回退读取设备后，
// 会使用补建的快照继续服务，不再重复列举设备。
func TestProjectCatalogServesFromDerivedSnapshot(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	device := createTestPiDevice(t, server)
	cookie := login(t, server)

	fakeAgent := newFakePiAgent()
	fakeAgent.setSeededSessions([]seededSession{{nativeId: "derived_native", cwd: "/opt/cm-root/proj1"}})
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + device.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+device.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go fakeAgent.handle(wsConn)
	waitForTunnel(t, server, device.ID)

	// project.list 落库项目，供目录接口解析。
	listProjects := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	listProjects.AddCookie(cookie)
	projectsRecorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(projectsRecorder, listProjects)
	if projectsRecorder.Code != http.StatusOK {
		t.Fatalf("project.list status = %d body = %s", projectsRecorder.Code, projectsRecorder.Body.String())
	}
	var projects struct {
		Projects []struct {
			ID string `json:"id"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(projectsRecorder.Body).Decode(&projects); err != nil || len(projects.Projects) == 0 {
		t.Fatalf("decode projects: %v", err)
	}
	projectID := projects.Projects[0].ID

	fakeAgent.mu.Lock()
	fakeAgent.missingListBackends = []string{protocol.BackendCodex}
	fakeAgent.mu.Unlock()
	partial := listProjectSessionsRequest(t, server, cookie, projectID, device.ID)
	if partial.Code != http.StatusServiceUnavailable || !strings.Contains(partial.Body.String(), "session_catalog_incomplete") ||
		strings.Contains(partial.Body.String(), "derived_native") {
		t.Fatalf("partial list must not be published: %d %s", partial.Code, partial.Body)
	}
	fakeAgent.mu.Lock()
	fakeAgent.missingListBackends = nil
	fakeAgent.mu.Unlock()

	first := listProjectSessionsRequest(t, server, cookie, projectID, device.ID)
	if first.Code != http.StatusOK {
		t.Fatalf("first catalog status = %d body = %s", first.Code, first.Body.String())
	}
	fakeAgent.mu.Lock()
	firstLists := fakeAgent.listCallCount
	fakeAgent.mu.Unlock()
	if firstLists != 2 {
		t.Fatalf("partial result must not become a reusable baseline, listCallCount = %d", firstLists)
	}

	second := listProjectSessionsRequest(t, server, cookie, projectID, device.ID)
	if second.Code != http.StatusOK {
		t.Fatalf("second catalog status = %d body = %s", second.Code, second.Body.String())
	}
	fakeAgent.mu.Lock()
	secondLists := fakeAgent.listCallCount
	fakeAgent.mu.Unlock()
	if secondLists != firstLists {
		t.Fatalf("second catalog must use the derived snapshot, listCallCount = %d", secondLists)
	}

	const directory = "/opt/cm-root/proj1"
	fakeAgent.setSeededSessions([]seededSession{{nativeId: "refreshed_native", cwd: directory}})
	server.invalidatePiCatalogProject(device.ID, directory)
	stale := listProjectSessionsRequest(t, server, cookie, projectID, device.ID)
	if stale.Code != http.StatusOK || !strings.Contains(stale.Body.String(), "derived_native") {
		t.Fatalf("stale complete catalog disappeared: %d %s", stale.Code, stale.Body)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		next := listProjectSessionsRequest(t, server, cookie, projectID, device.ID)
		if strings.Contains(next.Body.String(), "refreshed_native") {
			if strings.Contains(next.Body.String(), "derived_native") {
				t.Fatalf("refreshed catalog included removed session: %s", next.Body)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("background refresh did not replace the complete catalog")
}

// TestInvalidatePiCatalogProjectDropsOnlyThatProject 证明写入失效只影响目标项目。
func TestInvalidatePiCatalogProjectDropsOnlyThatProject(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	first := insertPiEventSession(t, server, device, owner.ID, "/work/one", "invalidate_one")
	second := insertPiEventSession(t, server, device, owner.ID, "/work/two", "invalidate_two")
	firstRow, err := server.piSessionByID(first.ID)
	if err != nil {
		t.Fatalf("reload first session: %v", err)
	}
	secondRow, err := server.piSessionByID(second.ID)
	if err != nil {
		t.Fatalf("reload second session: %v", err)
	}
	server.mergePiCatalogProjectSnapshot(device.ID, first.Cwd, []*piSessionRow{firstRow})
	server.mergePiCatalogProjectSnapshot(device.ID, second.Cwd, []*piSessionRow{secondRow})

	server.invalidatePiCatalogProject(device.ID, first.Cwd)
	if _, _, ok := server.piCatalogCards(device.ID, projectResource{ID: first.ProjectID, Directory: first.Cwd}); ok {
		t.Fatalf("invalidated project must fall back to the device")
	}
	if _, _, ok := server.piCatalogCards(device.ID, projectResource{ID: second.ProjectID, Directory: second.Cwd}); !ok {
		t.Fatalf("other project must keep its derived snapshot")
	}
}

func TestPiCatalogSnapshotMergesBackends(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	scope, err := server.piInteractionScope(owner, device.ID)
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	const projectDir = "/work/backend-merge"
	pushPiCatalogIndex(t, server, device, owner, "sess-pi", projectDir, "Pi session", 1)

	agyEvent := protocol.PiSessionStatusIndexEvent{
		Type:     protocol.PiSessionStatusIndexEventReplaced,
		Backend:  protocol.BackendAgy,
		Epoch:    "agyabcdefghijklmn",
		Sequence: 1,
		Refs: []protocol.PiSessionStatusIndexRef{{
			SessionID: "sess-agy", Backend: protocol.BackendAgy, Cwd: projectDir,
			Status: "idle", Title: "Antigravity session",
		}},
	}
	server.applyPiCatalogIndex(device.ID, agyEvent, scope)

	snapshot, ok := server.cachedPiCatalogSnapshot(device.ID)
	if !ok {
		t.Fatal("snapshot missing")
	}
	if len(snapshot.Refs) != 2 {
		t.Fatalf("refs = %+v", snapshot.Refs)
	}
	var agyRowBackend string
	if err := server.resources.db.QueryRow(`SELECT COALESCE(backend, '') FROM coding_sessions WHERE id = ?`, "sess-agy").Scan(&agyRowBackend); err != nil {
		t.Fatalf("read agy row: %v", err)
	}
	if agyRowBackend != protocol.BackendAgy {
		t.Fatalf("agy row backend = %q", agyRowBackend)
	}

	projectID := server.resources.projectMetadataID(device.ID, projectDir)
	cards, _, ok := server.piCatalogCards(device.ID, projectResource{ID: projectID, Directory: projectDir})
	if !ok {
		t.Fatal("catalog cards missing")
	}
	backends := map[string]string{}
	for _, card := range cards {
		backends[card.ID] = card.Backend
	}
	if backends["sess-pi"] != protocol.BackendPi || backends["sess-agy"] != protocol.BackendAgy {
		t.Fatalf("card backends = %+v", backends)
	}

	// 删除后的会话即使仍在索引里，也不能出现在目录卡片中。
	if _, err := server.resources.db.Exec(`INSERT INTO session_deletion_tombstones (session_id, device_id, deleted_by_user_id, deleted_at) VALUES (?, ?, ?, ?)`,
		"sess-agy", device.ID, owner.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("insert tombstone: %v", err)
	}
	cards, _, ok = server.piCatalogCards(device.ID, projectResource{ID: projectID, Directory: projectDir})
	if !ok {
		t.Fatal("catalog cards missing after tombstone")
	}
	for _, card := range cards {
		if card.ID == "sess-agy" {
			t.Fatalf("deleted session still in catalog: %+v", card)
		}
	}
}

func TestProjectCatalogKeepsAllBackendsWhenOnlyCodexPushes(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	owner := currentUser(t, server, cookie)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	const directory = "/work/printHub"
	meta := insertPiEventSession(t, server, device, owner.ID, directory, "pi-session")
	stamp := time.Now().UTC()
	server.piCatalogMu.Lock()
	server.storeCompletePiCatalogLocked(device.ID, directory, []protocol.SessionCatalogCard{
		{ID: meta.ID, Backend: protocol.BackendPi, LastActivityTime: stamp.UnixMilli()},
		{ID: "agy-session", Backend: protocol.BackendAgy, LastActivityTime: stamp.UnixMilli()},
		{ID: "codex-session", Backend: protocol.BackendCodex, LastActivityTime: stamp.UnixMilli()},
	})
	server.piCatalogMu.Unlock()
	server.invalidatePiCatalogProject(device.ID, directory)
	server.storePiCatalogSnapshot(device.ID, protocol.PiSessionStatusIndexEvent{
		Type: protocol.PiSessionStatusIndexEventReplaced, Backend: protocol.BackendCodex,
		Epoch: "codexabcdefghijk", Sequence: 1,
		Refs: []protocol.PiSessionStatusIndexRef{{
			SessionID: "codex-session", Backend: protocol.BackendCodex, Cwd: directory, Status: "busy",
		}},
	})
	recorder := listProjectSessionsRequest(t, server, cookie, meta.ProjectID, device.ID)
	var result projectSessionsResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil || recorder.Code != http.StatusOK {
		t.Fatalf("catalog response: %d %s err=%v", recorder.Code, recorder.Body, err)
	}
	backends := make(map[string]bool)
	for _, item := range result.Items {
		backends[item.Backend] = true
	}
	if len(result.Items) != 3 || !backends[protocol.BackendPi] || !backends[protocol.BackendAgy] || !backends[protocol.BackendCodex] {
		t.Fatalf("partial push replaced complete directory: %s", recorder.Body)
	}
}
