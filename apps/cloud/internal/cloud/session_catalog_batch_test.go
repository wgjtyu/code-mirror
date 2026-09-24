package cloud

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	moderncsqlite "modernc.org/sqlite"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

// countingDriver wraps the sqlite driver and counts transactions and statements
// so tests can assert bounded batching without per-row or per-card queries.
type countingDriver struct {
	base  driver.Driver
	stats *countingStats
}

type countingStats struct {
	mu       sync.Mutex
	begins   int
	execs    int
	queries  int
	prepares int
}

func (s *countingStats) begin()   { s.mu.Lock(); s.begins++; s.mu.Unlock() }
func (s *countingStats) exec()    { s.mu.Lock(); s.execs++; s.mu.Unlock() }
func (s *countingStats) query()   { s.mu.Lock(); s.queries++; s.mu.Unlock() }
func (s *countingStats) prepare() { s.mu.Lock(); s.prepares++; s.mu.Unlock() }

func (s *countingStats) snapshot() (begins, execs, queries int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.begins, s.execs, s.queries
}

func (s *countingStats) reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.begins, s.execs, s.queries, s.prepares = 0, 0, 0, 0
}

func (d *countingDriver) Open(name string) (driver.Conn, error) {
	conn, err := d.base.Open(name)
	if err != nil {
		return nil, err
	}
	return &countingConn{conn: conn, stats: d.stats}, nil
}

func (d *countingDriver) connector(dsn string) driver.Connector {
	return countingConnector{driver: d, dsn: dsn}
}

type countingConnector struct {
	driver driver.Driver
	dsn    string
}

func (c countingConnector) Connect(ctx context.Context) (driver.Conn, error) {
	return c.driver.Open(c.dsn)
}

func (c countingConnector) Driver() driver.Driver {
	return c.driver
}

func openCountingDB(t *testing.T, stats *countingStats) *sql.DB {
	t.Helper()
	drv := &countingDriver{base: &moderncsqlite.Driver{}, stats: stats}
	db := sql.OpenDB(drv.connector(filepath.Join(t.TempDir(), "counting.db")))
	t.Cleanup(func() { _ = db.Close() })
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	return db
}

type countingConn struct {
	conn  driver.Conn
	stats *countingStats
}

var _ driver.Conn = (*countingConn)(nil)
var _ driver.ConnBeginTx = (*countingConn)(nil)
var _ driver.ConnPrepareContext = (*countingConn)(nil)
var _ driver.ExecerContext = (*countingConn)(nil)
var _ driver.QueryerContext = (*countingConn)(nil)
var _ driver.Pinger = (*countingConn)(nil)

func (c *countingConn) Prepare(query string) (driver.Stmt, error) {
	stmt, err := c.conn.Prepare(query)
	if err != nil {
		return nil, err
	}
	return &countingStmt{stmt: stmt, stats: c.stats}, nil
}

func (c *countingConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	c.stats.prepare()
	if pc, ok := c.conn.(driver.ConnPrepareContext); ok {
		stmt, err := pc.PrepareContext(ctx, query)
		if err != nil {
			return nil, err
		}
		return &countingStmt{stmt: stmt, stats: c.stats}, nil
	}
	return c.Prepare(query)
}

func (c *countingConn) Close() error { return c.conn.Close() }
func (c *countingConn) Ping(ctx context.Context) error {
	if p, ok := c.conn.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

func (c *countingConn) Begin() (driver.Tx, error) {
	c.stats.begin()
	return c.conn.Begin()
}

func (c *countingConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	c.stats.begin()
	if bc, ok := c.conn.(driver.ConnBeginTx); ok {
		return bc.BeginTx(ctx, opts)
	}
	return c.conn.Begin()
}

func (c *countingConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	c.stats.exec()
	if ec, ok := c.conn.(driver.ExecerContext); ok {
		return ec.ExecContext(ctx, query, args)
	}
	stmt, err := c.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer stmt.Close()
	return stmt.(*countingStmt).ExecContext(ctx, args)
}

func (c *countingConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.stats.query()
	if qc, ok := c.conn.(driver.QueryerContext); ok {
		return qc.QueryContext(ctx, query, args)
	}
	stmt, err := c.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	return stmt.(*countingStmt).QueryContext(ctx, args)
}

type countingStmt struct {
	stmt  driver.Stmt
	stats *countingStats
}

var _ driver.Stmt = (*countingStmt)(nil)

func (s *countingStmt) Close() error  { return s.stmt.Close() }
func (s *countingStmt) NumInput() int { return s.stmt.NumInput() }
func (s *countingStmt) Exec(args []driver.Value) (driver.Result, error) {
	s.stats.exec()
	return s.stmt.Exec(args)
}
func (s *countingStmt) Query(args []driver.Value) (driver.Rows, error) {
	s.stats.query()
	return s.stmt.Query(args)
}
func (s *countingStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	s.stats.exec()
	if sc, ok := s.stmt.(driver.StmtExecContext); ok {
		return sc.ExecContext(ctx, args)
	}
	values := make([]driver.Value, len(args))
	for i, arg := range args {
		values[i] = arg.Value
	}
	return s.stmt.Exec(values)
}
func (s *countingStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	s.stats.query()
	if sc, ok := s.stmt.(driver.StmtQueryContext); ok {
		return sc.QueryContext(ctx, args)
	}
	values := make([]driver.Value, len(args))
	for i, arg := range args {
		values[i] = arg.Value
	}
	return s.stmt.Query(values)
}

func TestLargeSessionCatalogUsesBoundedBatchedWrites(t *testing.T) {
	stats := &countingStats{}
	db := openCountingDB(t, stats)
	store := newResourceStore(db, "test")
	if _, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, created_at, updated_at) VALUES ('project', 'device', 'opencode', 'user', '/app', 'App', 'now', 'now')`); err != nil {
		t.Fatal(err)
	}
	const rows = 1200
	sessions := make([]sessionMetadata, rows)
	for i := range sessions {
		sessions[i] = sessionMetadata{ID: "ses_batch_" + strconv.Itoa(i), Title: "Session", Directory: "/app", LastActivityTime: int64(i)}
	}
	stats.reset()
	if err := store.upsertSessionBatch(context.Background(), "user", "device", string(protocol.BackendKindOpencode), "/app", sessions, true); err != nil {
		t.Fatal(err)
	}
	begins, execs, _ := stats.snapshot()
	if begins != 1 {
		t.Fatalf("transactions opened = %d, want exactly 1 bounded transaction", begins)
	}
	wantBatches := (rows + sessionMetadataBatchSize - 1) / sessionMetadataBatchSize
	if execs != wantBatches {
		t.Fatalf("upsert statements = %d, want %d bounded batches for %d rows", execs, wantBatches, rows)
	}
	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM opencode_sessions").Scan(&count); err != nil || count != rows {
		t.Fatalf("persisted sessions = %d, %v", count, err)
	}
}

func TestVisibleSessionCatalogAuthorizationIsBounded(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "catalog-device")
	server.cacheOpencodeMetadata(user.ID, created.Device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_catalog","worktree":"/workspace/catalog"}]`)})
	project, err := server.resources.projectByDirectory(created.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/workspace/catalog")
	if err != nil {
		t.Fatal(err)
	}
	const cards = 1200
	sessions := make([]sessionMetadata, cards)
	cardList := make([]protocol.SessionCatalogCard, cards)
	for i := range sessions {
		id := "ses_auth_" + strconv.Itoa(i)
		sessions[i] = sessionMetadata{ID: id, Title: "Session", Directory: project.Directory, LastActivityTime: int64(i)}
		cardList[i] = protocol.SessionCatalogCard{ID: id, LastActivityTime: int64(i)}
	}
	server.resources.upsertSessionBatch(context.Background(), user.ID, created.Device.ID, string(protocol.BackendKindOpencode), project.Directory, sessions, true)
	viewer := User{ID: "viewer", Role: "member"}
	stats := &countingStats{}
	drv := &countingDriver{base: &moderncsqlite.Driver{}, stats: stats}
	countingDB := sql.OpenDB(drv.connector(dbPath))
	defer countingDB.Close()
	server.resources.db = countingDB
	stats.reset()
	visible := server.visibleSessionCatalog(viewer, cardList)
	if len(visible) != 0 {
		t.Fatalf("unshared viewer saw %d sessions", len(visible))
	}
	_, _, queries := stats.snapshot()
	if queries <= 0 || queries > 15 {
		t.Fatalf("authorization queries = %d, want a small bounded number for %d cards", queries, cards)
	}
	if queries*10 >= cards {
		t.Fatalf("authorization still scaled per card: %d queries for %d cards", queries, cards)
	}
}

func TestSessionCatalogPersistStopsOnCanceledContext(t *testing.T) {
	stats := &countingStats{}
	db := openCountingDB(t, stats)
	store := newResourceStore(db, "test")
	const rows = 1200
	sessions := make([]sessionMetadata, rows)
	for i := range sessions {
		sessions[i] = sessionMetadata{ID: "ses_cancel_" + strconv.Itoa(i), Title: "Session", Directory: "/app"}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := store.upsertSessionBatch(ctx, "user", "device", string(protocol.BackendKindOpencode), "/app", sessions, true)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled batch error = %v, want context.Canceled", err)
	}
	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM opencode_sessions").Scan(&count); err != nil || count != 0 {
		t.Fatalf("canceled batch wrote %d rows, %v", count, err)
	}
}

func TestAnotherDeviceLifecycleNotBlockedByInFlightCatalogPersist(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	a := createDeviceForTest(t, server, cookie, "device-a").Device
	b := createDeviceForTest(t, server, cookie, "device-b").Device
	// A large catalog persist for device A holds only device A's lifecycle lock.
	unlockA := server.deviceLocks.lock(a.ID)
	defer unlockA()
	done := make(chan int, 1)
	go func() {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/devices/"+b.ID+"/credentials/rotate", nil)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		done <- recorder.Code
	}()
	select {
	case code := <-done:
		if code != http.StatusOK {
			t.Fatalf("device B rotate = %d while device A persist in flight", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("device B lifecycle operation was blocked by device A in-flight catalog persist")
	}
}

func TestSameDeviceLifecycleWaitsForInFlightCatalogPersist(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook").Device
	// A catalog persist for this device holds the device lock; a same-device
	// delete must wait so it cannot race the persist and leave stale rows.
	unlock := server.deviceLocks.lock(device.ID)
	done := make(chan int, 1)
	go func() {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodDelete, "/api/devices/"+device.ID, nil)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		done <- recorder.Code
	}()
	select {
	case <-done:
		unlock()
		t.Fatal("same-device delete completed while the catalog persist held the device lock")
	case <-time.After(150 * time.Millisecond):
	}
	unlock()
	select {
	case code := <-done:
		if code != http.StatusOK {
			t.Fatalf("same-device delete after persist = %d", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("same-device delete did not resume after the catalog persist finished")
	}
}

func TestDeviceDeleteDuringCatalogRequestCannotPersistStaleRows(t *testing.T) {
	server, cookie, _, device, project := seedSessionCatalogProject(t)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID)
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + device.Token}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)
	requestSeen := make(chan struct{})
	go func() {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			return
		}
		close(requestSeen)
		<-ctx.Done()
	}()
	responseCh := make(chan *http.Response, 1)
	errCh := make(chan error, 1)
	go func() {
		request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID, nil)
		request.AddCookie(cookie)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			errCh <- err
			return
		}
		responseCh <- response
	}()
	select {
	case <-requestSeen:
	case <-time.After(2 * time.Second):
		t.Fatal("catalog request did not reach the agent")
	}
	recorder := httptest.NewRecorder()
	deleteRequest := httptest.NewRequest(http.MethodDelete, "/api/devices/"+device.ID, nil)
	deleteRequest.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, deleteRequest)
	if recorder.Code != http.StatusOK {
		t.Fatalf("device delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	select {
	case response := <-responseCh:
		defer response.Body.Close()
		if response.StatusCode == http.StatusOK {
			t.Fatal("catalog request succeeded after the device was deleted")
		}
	case err := <-errCh:
		t.Fatalf("catalog request failed with transport error: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("catalog request did not finish after the device was deleted")
	}
	var count int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM opencode_sessions").Scan(&count); err != nil || count != 0 {
		t.Fatalf("stale session rows persisted after device deletion: %d, %v", count, err)
	}
}

func TestPiCatalogPreservesActivityBeforeCreation(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	created := createDeviceForTestBackend(t, server, cookie, "pi-device", string(protocol.BackendKindPi))
	device := created.Device
	projectID := server.resources.projectMetadataID(device.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/workspace/pi")
	if _, err := server.resources.db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, string(protocol.BackendKindPi), admin.ID, "/workspace/pi", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID) + "&backendKind=pi"
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + created.Token}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	const createdAt = "2026-01-03T00:00:00Z"
	const modifiedAt = "2026-01-01T00:00:00Z"
	agentDone := make(chan error, 1)
	go func() {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			agentDone <- err
			return
		}
		// 导入的历史消息可早于会话容器创建时间，目录必须保留 SDK 的真实活动时间。
		body := json.RawMessage(`{"sessions":[{"nativeId":"native_imported","cwd":"/workspace/pi","title":"Imported history","messageCount":1,"createdAt":"` + createdAt + `","modifiedAt":"` + modifiedAt + `","persisted":true,"active":false}]}`)
		agentDone <- wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body})
	}()

	request := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+projectID+"/sessions?deviceId="+device.ID, nil).WithContext(ctx)
	request.AddCookie(cookie)
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if err := <-agentDone; err != nil {
		t.Fatalf("agent response: %v", err)
	}
	if recorder.Code != http.StatusOK {
		t.Fatalf("catalog status = %d, body: %s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		Items []struct {
			ID        string `json:"id"`
			CreatedAt string `json:"createdAt"`
			UpdatedAt string `json:"updatedAt"`
		} `json:"items"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Items) != 1 {
		t.Fatalf("catalog sessions = %d, want 1", len(response.Items))
	}
	session := response.Items[0]
	if session.CreatedAt != createdAt || session.UpdatedAt != modifiedAt {
		t.Fatalf("catalog timestamps = created %q updated %q, want %q and %q", session.CreatedAt, session.UpdatedAt, createdAt, modifiedAt)
	}
	var storedCreatedAt, storedModifiedAt string
	if err := server.resources.db.QueryRow("SELECT created_at, modified_at FROM pi_sessions WHERE id = ?", session.ID).Scan(&storedCreatedAt, &storedModifiedAt); err != nil {
		t.Fatal(err)
	}
	if storedCreatedAt != createdAt || storedModifiedAt != modifiedAt {
		t.Fatalf("stored timestamps = created %q modified %q, want %q and %q", storedCreatedAt, storedModifiedAt, createdAt, modifiedAt)
	}
}

func TestPiCatalogRequestAllowsSameDeviceTunnelReplacement(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	created := createDeviceForTestBackend(t, server, cookie, "pi-device", string(protocol.BackendKindPi))
	device := created.Device
	projectID := server.resources.projectMetadataID(device.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/workspace/pi")
	if _, err := server.resources.db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, string(protocol.BackendKindPi), admin.ID, "/workspace/pi", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID) + "&backendKind=pi"
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + created.Token}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	requestSeen := make(chan protocol.Envelope, 1)
	releaseResponse := make(chan struct{})
	go func() {
		var request protocol.Envelope
		if wsjson.Read(ctx, conn, &request) != nil {
			return
		}
		requestSeen <- request
		<-releaseResponse
		body := json.RawMessage(`{"sessions":[{"nativeId":"native_serialized","cwd":"/workspace/pi","title":"Pi session","messageCount":1,"createdAt":"2026-01-01T00:00:00Z","modifiedAt":"2026-01-02T00:00:00Z","persisted":true,"active":false}]}`)
		_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body})
	}()

	catalogDone := make(chan int, 1)
	go func() {
		request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/resources/projects/"+projectID+"/sessions?deviceId="+device.ID, nil)
		request.AddCookie(cookie)
		response, requestErr := http.DefaultClient.Do(request)
		if requestErr != nil {
			catalogDone <- 0
			return
		}
		defer response.Body.Close()
		catalogDone <- response.StatusCode
	}()
	select {
	case request := <-requestSeen:
		if request.Target != protocol.RouteTargetPi {
			t.Fatalf("catalog target = %q, want pi", request.Target)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Pi catalog request did not reach the agent")
	}
	operationContext, cancelOperation := context.WithTimeout(t.Context(), 100*time.Millisecond)
	if unlockOperation, lockErr := server.piOperationLocks.lockContext(operationContext, device.ID); lockErr == nil {
		unlockOperation()
		cancelOperation()
		t.Fatal("Pi catalog request did not serialize the device operation stream")
	}
	cancelOperation()

	replacement := newAgentTunnel(nil)
	replaceDone := make(chan struct{})
	go func() {
		unlock := server.deviceLocks.lock(device.ID)
		previous := server.tunnels.take(device.ID)
		if previous != nil {
			previous.closePending(ErrTunnelClosed)
		}
		server.tunnels.install(device.ID, replacement)
		unlock()
		close(replaceDone)
	}()
	select {
	case <-replaceDone:
	case <-time.After(2 * time.Second):
		t.Fatal("same-device tunnel replacement was blocked by Pi catalog request")
	}

	close(releaseResponse)
	select {
	case code := <-catalogDone:
		if code == http.StatusOK {
			t.Fatal("Pi catalog succeeded after its tunnel was replaced")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Pi catalog request did not finish after tunnel replacement")
	}
	var count int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM pi_sessions WHERE device_id = ?", device.ID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("stale Pi sessions persisted after tunnel replacement: count=%d err=%v", count, err)
	}
}

func TestPiCatalogCancellationWhileWaitingForLifecycleLockDoesNotPersist(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	admin := currentUser(t, server, cookie)
	created := createDeviceForTestBackend(t, server, cookie, "pi-device", string(protocol.BackendKindPi))
	device := created.Device
	projectID := server.resources.projectMetadataID(device.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/workspace/pi")
	if _, err := server.resources.db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, string(protocol.BackendKindPi), admin.ID, "/workspace/pi", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	project, err := server.resources.projectByID(projectID)
	if err != nil {
		t.Fatal(err)
	}

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	connectionContext, cancelConnection := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancelConnection()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID) + "&backendKind=pi"
	conn, _, err := websocket.Dial(connectionContext, address, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + created.Token}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	responseWritten := make(chan struct{})
	go func() {
		var request protocol.Envelope
		if wsjson.Read(connectionContext, conn, &request) != nil {
			return
		}
		body := json.RawMessage(`{"sessions":[{"nativeId":"native_canceled","cwd":"/workspace/pi","title":"Pi session","messageCount":1,"createdAt":"2026-01-01T00:00:00Z","modifiedAt":"2026-01-02T00:00:00Z","persisted":true,"active":false}]}`)
		if wsjson.Write(connectionContext, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}) == nil {
			close(responseWritten)
		}
	}()

	server.deviceLifecycleMu.Lock()
	requestContext, cancelRequest := context.WithCancel(t.Context())
	requestDone := make(chan error, 1)
	go func() {
		_, _, _, requestErr := server.requestPiSessionCatalog(requestContext, admin, device.ID, project, server.tunnels.get(device.ID))
		requestDone <- requestErr
	}()
	select {
	case <-responseWritten:
	case <-time.After(2 * time.Second):
		server.deviceLifecycleMu.Unlock()
		t.Fatal("Pi catalog response was not written")
	}
	cancelRequest()
	server.deviceLifecycleMu.Unlock()
	if err := <-requestDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("Pi catalog cancellation error = %v, want context canceled", err)
	}
	var count int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM pi_sessions WHERE device_id = ?", device.ID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("canceled Pi catalog persisted rows: count=%d err=%v", count, err)
	}
}

func TestReplacedTunnelCannotPersistStaleSessionMetadata(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook").Device
	first := newAgentTunnel(nil)
	second := newAgentTunnel(nil)
	unlock := server.deviceLocks.lock(device.ID)
	server.tunnels.install(device.ID, first)
	server.devices.setOnline(device.ID, true)
	unlock()

	request := protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: "/workspace/app"}
	if err := server.cacheOpencodeMetadataForTunnel(context.Background(), device.OwnerUserID, device.ID, first, request, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_before"}]`)}); err != nil {
		t.Fatalf("current tunnel persistence returned error: %v", err)
	}
	if _, err := server.resources.sessionByID("ses_before"); err != nil {
		t.Fatalf("current tunnel metadata was not persisted: %v", err)
	}

	unlock = server.deviceLocks.lock(device.ID)
	server.tunnels.set(device.ID, second)
	unlock()
	if err := server.cacheOpencodeMetadataForTunnel(context.Background(), device.OwnerUserID, device.ID, first, request, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_after"}]`)}); err != nil {
		t.Fatalf("replaced tunnel persistence returned error: %v", err)
	}
	if _, err := server.resources.sessionByID("ses_after"); err == nil {
		t.Fatal("replaced tunnel recreated stale session metadata")
	}
}

// failCatalogPersistDriver wraps the sqlite driver and fails writes to the
// session catalog table so tests can force a metadata persistence failure
// after a successful catalog fetch.
type failCatalogPersistDriver struct {
	base driver.Driver
	err  error
}

type failCatalogPersistConn struct {
	conn driver.Conn
	err  error
}

var (
	_ driver.Conn               = (*failCatalogPersistConn)(nil)
	_ driver.ConnBeginTx        = (*failCatalogPersistConn)(nil)
	_ driver.ConnPrepareContext = (*failCatalogPersistConn)(nil)
	_ driver.ExecerContext      = (*failCatalogPersistConn)(nil)
	_ driver.Pinger             = (*failCatalogPersistConn)(nil)
)

func (d *failCatalogPersistDriver) Open(name string) (driver.Conn, error) {
	conn, err := d.base.Open(name)
	if err != nil {
		return nil, err
	}
	return &failCatalogPersistConn{conn: conn, err: d.err}, nil
}

func (c *failCatalogPersistConn) Prepare(query string) (driver.Stmt, error) {
	return c.conn.Prepare(query)
}

func (c *failCatalogPersistConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	if pc, ok := c.conn.(driver.ConnPrepareContext); ok {
		return pc.PrepareContext(ctx, query)
	}
	return c.conn.Prepare(query)
}

func (c *failCatalogPersistConn) Close() error { return c.conn.Close() }

func (c *failCatalogPersistConn) Ping(ctx context.Context) error {
	if p, ok := c.conn.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

func (c *failCatalogPersistConn) Begin() (driver.Tx, error) { return c.conn.Begin() }

func (c *failCatalogPersistConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if bc, ok := c.conn.(driver.ConnBeginTx); ok {
		return bc.BeginTx(ctx, opts)
	}
	return c.conn.Begin()
}

func (c *failCatalogPersistConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	if strings.Contains(query, "INSERT INTO opencode_sessions") {
		return nil, c.err
	}
	if ec, ok := c.conn.(driver.ExecerContext); ok {
		return ec.ExecContext(ctx, query, args)
	}
	stmt, err := c.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer stmt.Close()
	values := make([]driver.Value, len(args))
	for i, arg := range args {
		values[i] = arg.Value
	}
	return stmt.Exec(values)
}

type failCatalogPersistConnector struct {
	driver driver.Driver
	dsn    string
}

func (c failCatalogPersistConnector) Connect(ctx context.Context) (driver.Conn, error) {
	return c.driver.Open(c.dsn)
}

func (c failCatalogPersistConnector) Driver() driver.Driver {
	return c.driver
}

func openFailingCatalogPersistDB(t *testing.T, dbPath string, err error) *sql.DB {
	t.Helper()
	drv := &failCatalogPersistDriver{base: &moderncsqlite.Driver{}, err: err}
	db := sql.OpenDB(failCatalogPersistConnector{driver: drv, dsn: dbPath})
	t.Cleanup(func() { _ = db.Close() })
	return db
}

// setupCatalogPersistFailureServer wires a real agent tunnel that returns a
// valid catalog, then swaps in a DB whose session metadata writes fail with
// writeErr so the handler must surface the persistence failure instead of
// reporting success.
func setupCatalogPersistFailureServer(t *testing.T, writeErr error) (*Server, string, *http.Cookie, Device, projectResource) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "catalog-device")
	server.cacheOpencodeMetadata(user.ID, created.Device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_catalog","worktree":"/workspace/catalog"}]`)})
	project, err := server.resources.projectByDirectory(created.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/workspace/catalog")
	if err != nil {
		t.Fatal(err)
	}
	testServer := httptest.NewServer(server.Handler())
	t.Cleanup(testServer.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(created.Device.ID)
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + created.Token}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "") })
	waitForTunnel(t, server, created.Device.ID)
	go func() {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			return
		}
		cards := []protocol.SessionCatalogCard{
			{ID: "ses_persist_1", Title: "One", LastActivityTime: 2},
			{ID: "ses_persist_2", Title: "Two", LastActivityTime: 1},
		}
		body, _ := json.Marshal(protocol.SessionCatalog{Revision: "rev_1", Sessions: cards})
		_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body})
	}()
	server.resources.db = openFailingCatalogPersistDB(t, dbPath, writeErr)
	return server, testServer.URL, cookie, Device{ID: created.Device.ID, Token: created.Token}, project
}

func TestProjectSessionsHandlerReturnsRetryableErrorWhenCatalogPersistFails(t *testing.T) {
	_, baseURL, cookie, device, project := setupCatalogPersistFailureServer(t, errors.New("forced session write failure"))
	request, _ := http.NewRequest(http.MethodGet, baseURL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID, nil)
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode == http.StatusOK {
		t.Fatalf("catalog request succeeded despite session metadata persist failure: %s", body)
	}
	if response.StatusCode != http.StatusBadGateway {
		t.Fatalf("catalog persist failure status = %d, want retryable %d: %s", response.StatusCode, http.StatusBadGateway, body)
	}
}

func TestProjectSessionsHandlerReturnsCancellationStatusWhenCatalogPersistCancels(t *testing.T) {
	_, baseURL, cookie, device, project := setupCatalogPersistFailureServer(t, context.Canceled)
	request, _ := http.NewRequest(http.MethodGet, baseURL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID, nil)
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("catalog persist cancellation status = %d, want %d: %s", response.StatusCode, http.StatusRequestTimeout, body)
	}
	if !strings.Contains(string(body), "rpc_canceled") {
		t.Fatalf("catalog persist cancellation response %q, want rpc_canceled", body)
	}
}
