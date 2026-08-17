package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
)

func currentProjectRequest(projectPath string) protocol.Envelope {
	return protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: projectPath}
}

type currentProjectTestEnv struct {
	Server      *Server
	Cookie      *http.Cookie
	User        User
	Device      Device
	DeviceToken string
	OwnerID     string
}

func newCurrentProjectTestEnv(t *testing.T) *currentProjectTestEnv {
	t.Helper()
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	return &currentProjectTestEnv{
		Server:      server,
		Cookie:      cookie,
		User:        user,
		Device:      created.Device,
		DeviceToken: created.Token,
		OwnerID:     server.opencodeMetadataOwnerID(created.Device.ID, user.ID),
	}
}

func (e *currentProjectTestEnv) persistCurrent(projectPath, body string) error {
	response := protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(body)}
	return e.Server.cacheOpencodeMetadataForTunnel(context.Background(), e.OwnerID, e.Device.ID, nil, currentProjectRequest(projectPath), response)
}

// failCurrentProjectWrites installs a SQLite trigger that fails every INSERT
// against opencode_projects. Tests can flip the trigger on/off to force
// persistence failures without swapping the migrated DB out from under the
// server (which would leak goroutines holding handles to the original).
//
// SQLite triggers cannot bind parameters, so the trigger literal is built
// with the failure message escaped at the SQL boundary.
func failCurrentProjectWrites(t *testing.T, server *Server, reason string) {
	t.Helper()
	if server.resources == nil || server.resources.db == nil {
		t.Fatal("server has no resources db")
	}
	db := server.resources.db
	if _, execErr := db.Exec(`DROP TRIGGER IF EXISTS fail_current_project_writes`); execErr != nil {
		t.Fatalf("drop trigger: %v", execErr)
	}
	escaped := strings.ReplaceAll(reason, "'", "''")
	statement := `CREATE TRIGGER fail_current_project_writes
BEFORE INSERT ON opencode_projects
BEGIN
  SELECT RAISE(ABORT, '` + escaped + `');
END`
	if _, execErr := db.Exec(statement); execErr != nil {
		t.Fatalf("create trigger: %v", execErr)
	}
	t.Cleanup(func() {
		_, _ = db.Exec(`DROP TRIGGER IF EXISTS fail_current_project_writes`)
	})
}

func allowCurrentProjectWrites(t *testing.T, server *Server) {
	t.Helper()
	if server.resources == nil || server.resources.db == nil {
		t.Fatal("server has no resources db")
	}
	if _, err := server.resources.db.Exec(`DROP TRIGGER IF EXISTS fail_current_project_writes`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}
}

func TestCurrentProjectPersistenceCreatesDurableResource(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/Users/ztyu/workspace/nested-parent"

	if err := env.persistCurrent(worktree, `{"id":"proj_remote","worktree":"`+worktree+`","vcs":""}`); err != nil {
		t.Fatalf("persistence returned error: %v", err)
	}

	project, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), worktree)
	if err != nil {
		t.Fatalf("durable project was not created: %v", err)
	}
	if project.Directory != worktree {
		t.Fatalf("durable project directory = %q, want canonical worktree", project.Directory)
	}
	if project.OwnerUserID != env.User.ID {
		t.Fatalf("durable project owner = %q, want %q", project.OwnerUserID, env.User.ID)
	}
	if project.VCS != "" {
		t.Fatalf("durable project vcs = %q, want empty for non-Git workspace", project.VCS)
	}
	if project.OpencodeProjectID != "proj_remote" {
		t.Fatalf("durable project opencode id = %q, want proj_remote", project.OpencodeProjectID)
	}
}

func TestCurrentProjectResourceIDDerivesFromCanonicalWorktree(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	inputPath := "/Users/ztyu/workspace/wfNest"
	canonical := "/Users/ztyu/workspace/wfNest/repo-a"

	if err := env.persistCurrent(inputPath, `{"id":"proj_remote","worktree":"`+canonical+`"}`); err != nil {
		t.Fatalf("persistence returned error: %v", err)
	}

	wantCanonicalID := projectMetadataIDWithSecret(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), canonical, "code-mirror-default-resource-secret")
	wantInputID := projectMetadataIDWithSecret(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), inputPath, "code-mirror-default-resource-secret")

	persisted, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), canonical)
	if err != nil {
		t.Fatalf("canonical project not durable: %v", err)
	}
	if persisted.ID != wantCanonicalID {
		t.Fatalf("durable project id = %q, want canonical %q", persisted.ID, wantCanonicalID)
	}
	if persisted.ID == wantInputID {
		t.Fatalf("resource id derived from input directory %q instead of canonical worktree", inputPath)
	}
	if _, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), inputPath); err == nil {
		t.Fatalf("row created for input directory %q; only canonical %q should be durable", inputPath, canonical)
	}
}

func TestCurrentProjectNonGitSemanticsDoNotRequireVCS(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/Users/ztyu/workspace/wfNest"

	for _, body := range []string{
		`{"id":"proj_nongit","worktree":"` + worktree + `"}`,
		`{"id":"proj_nongit","worktree":"` + worktree + `","vcs":""}`,
		`{"id":"proj_nongit","worktree":"` + worktree + `","vcs":"none"}`,
	} {
		if err := env.persistCurrent(worktree, body); err != nil {
			t.Fatalf("body %s: persistence returned error: %v", body, err)
		}
		project, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), worktree)
		if err != nil {
			t.Fatalf("body %s: project missing: %v", body, err)
		}
		if project.ID == "" {
			t.Fatalf("body %s: project ID empty", body)
		}
	}
}

func TestCurrentProjectRejectsMalformedAndMissingWorktree(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/Users/ztyu/workspace/wfNest"

	cases := []struct {
		name string
		body string
	}{
		{"empty body", ""},
		{"not an object", `[{"id":"proj","worktree":"` + worktree + `"}]`},
		{"missing id", `{"worktree":"` + worktree + `"}`},
		{"missing worktree", `{"id":"proj_remote"}`},
		{"empty id", `{"id":"","worktree":"` + worktree + `"}`},
		{"empty worktree", `{"id":"proj_remote","worktree":""}`},
		{"whitespace worktree", `{"id":"proj_remote","worktree":"   "}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := env.persistCurrent(worktree, tc.body)
			if err == nil {
				t.Fatalf("expected error for body %q", tc.body)
			}
			projects, listErr := env.Server.resources.listProjects()
			if listErr != nil {
				t.Fatalf("list projects: %v", listErr)
			}
			for _, project := range projects {
				if project.DeviceID == env.Device.ID {
					t.Fatalf("rejected body created row: %#v", project)
				}
			}
		})
	}
}

func TestCurrentProjectPersistenceFailureIsExplicit(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/Users/ztyu/workspace/wfNest"

	failCurrentProjectWrites(t, env.Server, "forced project write failure")

	err := env.persistCurrent(worktree, `{"id":"proj_remote","worktree":"`+worktree+`"}`)
	if err == nil {
		t.Fatal("expected explicit persistence failure error")
	}
	if _, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), worktree); err == nil {
		t.Fatal("failed persist created a row")
	}
}

func TestCurrentProjectCancellationAbortsPersistence(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/Users/ztyu/workspace/wfNest"

	if err := env.persistCurrent(worktree, `{"id":"proj_remote","worktree":"`+worktree+`"}`); err != nil {
		t.Fatalf("non-canceled persistence returned error: %v", err)
	}

	cancelCtx, cancelFn := context.WithCancel(context.Background())
	cancelFn()
	err := env.Server.resources.upsertCurrentProject(cancelCtx, env.OwnerID, env.Device.ID, string(protocol.BackendKindOpencode),
		[]byte(`{"id":"proj_remote_2","worktree":"`+worktree+`/second"}`))
	if err == nil {
		t.Fatal("expected canceled ctx to abort persistence")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled persistence error = %v, want context.Canceled", err)
	}
	if _, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), worktree+"/second"); err == nil {
		t.Fatal("canceled persist created a row")
	}
}

func TestCurrentProjectReplacedTunnelReturnsExplicitError(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/Users/ztyu/workspace/wfNest"
	first := newAgentTunnel(nil)
	second := newAgentTunnel(nil)

	unlock := env.Server.deviceLocks.lock(env.Device.ID)
	env.Server.tunnels.install(env.Device.ID, first)
	env.Server.devices.setOnline(env.Device.ID, true)
	unlock()

	if err := env.Server.cacheOpencodeMetadataForTunnel(context.Background(), env.OwnerID, env.Device.ID, first, currentProjectRequest(worktree), protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"id":"proj_remote","worktree":"` + worktree + `"}`)}); err != nil {
		t.Fatalf("first tunnel persistence returned error: %v", err)
	}
	if _, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), worktree); err != nil {
		t.Fatalf("first tunnel did not persist: %v", err)
	}

	unlock = env.Server.deviceLocks.lock(env.Device.ID)
	env.Server.tunnels.set(env.Device.ID, second)
	unlock()

	err := env.Server.cacheOpencodeMetadataForTunnel(context.Background(), env.OwnerID, env.Device.ID, first, currentProjectRequest(worktree), protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"id":"proj_remote","worktree":"` + worktree + `"}`)})
	if !errors.Is(err, errCurrentProjectTunnelStale) {
		t.Fatalf("replaced tunnel error = %v, want errCurrentProjectTunnelStale", err)
	}
	projects, listErr := env.Server.resources.listProjects()
	if listErr != nil {
		t.Fatalf("list projects: %v", listErr)
	}
	if len(projects) != 1 || projects[0].Directory != worktree {
		t.Fatalf("replaced tunnel mutated durable projects: %#v", projects)
	}
}

func TestCurrentProjectLifecycleLostReturnsExplicitError(t *testing.T) {
	env := newCurrentProjectTestEnv(t)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/devices/"+env.Device.ID, nil)
	request.AddCookie(env.Cookie)
	env.Server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete status = %d", recorder.Code)
	}

	err := env.persistCurrent("/Users/ztyu/workspace/wfNest", `{"id":"proj_remote","worktree":"/Users/ztyu/workspace/wfNest"}`)
	if !errors.Is(err, errCurrentProjectLifecycleLost) {
		t.Fatalf("inactive device error = %v, want errCurrentProjectLifecycleLost", err)
	}
	if _, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/Users/ztyu/workspace/wfNest"); err == nil {
		t.Fatal("lifecycle-lost call created a row")
	}
}

func TestCurrentProjectPreservesOwnerAcrossRestrictedUsers(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	member := createUser(t, env.Server, env.Cookie, `{"username":"alice","password":"password123","role":"member"}`)
	worktree := "/Users/ztyu/workspace/wfNest"

	ownerID := env.Server.opencodeMetadataOwnerID(env.Device.ID, member.ID)
	if err := env.Server.cacheOpencodeMetadataForTunnel(context.Background(), ownerID, env.Device.ID, nil, currentProjectRequest(worktree), protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"id":"proj_remote","worktree":"` + worktree + `"}`)}); err != nil {
		t.Fatalf("restricted user persistence returned error: %v", err)
	}

	project, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), worktree)
	if err != nil {
		t.Fatalf("restricted user persistence failed to create project: %v", err)
	}
	if project.OwnerUserID != env.User.ID {
		t.Fatalf("project owner = %q, want device owner %q", project.OwnerUserID, env.User.ID)
	}
}

func TestCurrentProjectErrorMapping(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"stale tunnel", errCurrentProjectTunnelStale, http.StatusBadGateway, "current_project_tunnel_stale"},
		{"lifecycle lost", errCurrentProjectLifecycleLost, http.StatusBadGateway, "current_project_device_inactive"},
		{"generic failure", errors.New("forced project write failure"), http.StatusBadGateway, "current_project_persistence_failed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_test/opencode", nil)
			writeCurrentProjectError(recorder, request, tc.err)
			if recorder.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", recorder.Code, tc.wantStatus)
			}
			var body struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.NewDecoder(recorder.Body).Decode(&body); err != nil {
				t.Fatalf("decode body: %v", err)
			}
			if body.Error.Code != tc.wantCode {
				t.Fatalf("error code = %q, want %q", body.Error.Code, tc.wantCode)
			}
		})
	}
}

func TestCurrentProjectCacheSentinelsAreDistinct(t *testing.T) {
	if errCurrentProjectTunnelStale == errCurrentProjectLifecycleLost {
		t.Fatal("tunnel stale and lifecycle lost sentinels must remain distinct for errors.Is callers")
	}
	if errors.Is(errCurrentProjectTunnelStale, errCurrentProjectLifecycleLost) {
		t.Fatal("errors.Is must not match the unrelated sentinel")
	}
	if errors.Is(errCurrentProjectLifecycleLost, errCurrentProjectTunnelStale) {
		t.Fatal("errors.Is must not match the unrelated sentinel in reverse")
	}
}

func TestCurrentProjectHandlerSurfacesPersistenceFailure(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	testServer := httptest.NewServer(env.Server.Handler())
	t.Cleanup(testServer.Close)

	agentCtx, agentCancel := context.WithCancel(context.Background())
	t.Cleanup(agentCancel)
	agent := runIdlePushAgent(t, agentCtx, testServer.URL, env.Device.ID, env.DeviceToken, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodGet && req.Path == "/project/current" {
			return protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: []byte(`{"id":"proj_remote","worktree":"/Users/ztyu/workspace/wfNest"}`)}
		}
		return protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})
	t.Cleanup(func() { _ = agent.conn.Close(websocket.StatusNormalClosure, "") })
	waitForTunnel(t, env.Server, env.Device.ID)

	failCurrentProjectWrites(t, env.Server, "forced project write failure")

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+env.Device.ID+"/opencode", strings.NewReader(`{"method":"GET","path":"/project/current","projectPath":"/Users/ztyu/workspace/wfNest"}`))
	request.Header.Set("Content-Type", "application/json")
	request.AddCookie(env.Cookie)
	env.Server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("current project handler status = %d, want %d: %s", recorder.Code, http.StatusBadGateway, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "current_project_persistence_failed") {
		t.Fatalf("current project handler body = %s, want persistence failure code", recorder.Body.String())
	}
}

func TestCurrentProjectHandlerSucceedsEndToEnd(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	testServer := httptest.NewServer(env.Server.Handler())
	t.Cleanup(testServer.Close)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	canonical := "/Users/ztyu/workspace/wfNest/repo-a"
	agent := runIdlePushAgent(t, ctx, testServer.URL, env.Device.ID, env.DeviceToken, func(req protocol.Envelope) protocol.Envelope {
		if req.Method == http.MethodGet && req.Path == "/project/current" {
			return protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: []byte(`{"id":"proj_remote","worktree":"` + canonical + `"}`)}
		}
		return protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: []byte(`{}`)}
	})
	t.Cleanup(func() { _ = agent.conn.Close(websocket.StatusNormalClosure, "") })
	waitForTunnel(t, env.Server, env.Device.ID)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+env.Device.ID+"/opencode", strings.NewReader(`{"method":"GET","path":"/project/current","projectPath":"/Users/ztyu/workspace/wfNest"}`))
	request.Header.Set("Content-Type", "application/json")
	request.AddCookie(env.Cookie)
	env.Server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("current project handler status = %d, want 200: %s", recorder.Code, recorder.Body.String())
	}

	var envelope protocol.Envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("decode current project response: %v", err)
	}
	if !envelope.OK {
		t.Fatalf("current project envelope not OK: %#v", envelope)
	}
	if string(envelope.Body) != `{"id":"proj_remote","worktree":"`+canonical+`"}` {
		t.Fatalf("response body = %s, want canonical worktree", envelope.Body)
	}

	project, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), canonical)
	if err != nil {
		t.Fatalf("canonical project not persisted: %v", err)
	}
	wantID := projectMetadataIDWithSecret(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), canonical, "code-mirror-default-resource-secret")
	if project.ID != wantID {
		t.Fatalf("persisted id = %q, want canonical %q", project.ID, wantID)
	}
	if _, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/Users/ztyu/workspace/wfNest"); err == nil {
		t.Fatalf("input directory %q persisted, only canonical %q should be durable", "/Users/ztyu/workspace/wfNest", canonical)
	}
}

func TestCurrentProjectDistinctEffectiveIDsCreateDistinctResources(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	dirA := "/workspace/a"
	dirB := "/workspace/b"
	effectiveA := "global_hash_a"
	effectiveB := "global_hash_b"

	first := protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"id":"` + effectiveA + `","worktree":"/workspace/a","vcs":"git"}`)}
	second := protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"id":"` + effectiveB + `","worktree":"/workspace/b","vcs":"git"}`)}

	if err := env.Server.cacheOpencodeMetadataForTunnel(context.Background(), env.OwnerID, env.Device.ID, nil, currentProjectRequest(dirA), first); err != nil {
		t.Fatalf("first current project persistence returned error: %v", err)
	}
	if err := env.Server.cacheOpencodeMetadataForTunnel(context.Background(), env.OwnerID, env.Device.ID, nil, currentProjectRequest(dirB), second); err != nil {
		t.Fatalf("second current project persistence returned error: %v", err)
	}

	projectA, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirA)
	if err != nil {
		t.Fatalf("project A not durable: %v", err)
	}
	projectB, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirB)
	if err != nil {
		t.Fatalf("project B not durable: %v", err)
	}
	if projectA.OpencodeProjectID != effectiveA {
		t.Fatalf("project A opencode id = %q, want %q", projectA.OpencodeProjectID, effectiveA)
	}
	if projectB.OpencodeProjectID != effectiveB {
		t.Fatalf("project B opencode id = %q, want %q", projectB.OpencodeProjectID, effectiveB)
	}
	if projectA.OpencodeProjectID == projectB.OpencodeProjectID {
		t.Fatal("two distinct worktrees must produce distinct OpencodeProjectID values")
	}
	if projectA.ID == projectB.ID {
		t.Fatal("two distinct worktrees must produce distinct resource IDs")
	}
	if projectA.Directory == "/" || projectB.Directory == "/" {
		t.Fatal("neither persisted directory should be root")
	}
	if projectA.Directory == "" || projectB.Directory == "" {
		t.Fatal("persisted directories must not be empty")
	}
}

func TestCurrentProjectCanceledCtxAbortsLockWait(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/Users/ztyu/workspace/wfNest"

	holder := env.Server.deviceLocks.lock(env.Device.ID)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	err := env.Server.cacheOpencodeMetadataForTunnel(ctx, env.OwnerID, env.Device.ID, nil, currentProjectRequest(worktree), protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"id":"proj_remote","worktree":"` + worktree + `"}`)})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled persistence lock wait error = %v, want context.Canceled", err)
	}

	env.Server.deviceLocks.mu.Lock()
	entry, exists := env.Server.deviceLocks.locks[env.Device.ID]
	env.Server.deviceLocks.mu.Unlock()
	if !exists {
		t.Fatal("canceled lock wait unexpectedly removed registry entry")
	}
	if entry.refs != 1 {
		t.Fatalf("refs after canceled wait = %d, want 1 (holder only)", entry.refs)
	}

	holder()
}

func TestProjectCatalogArrayStillAcceptsArrayBodies(t *testing.T) {
	env := newCurrentProjectTestEnv(t)

	request := protocol.Envelope{Method: http.MethodGet, Path: "/project"}
	response := protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`[{"id":"proj_a","worktree":"/workspace/a","vcs":"git"},{"id":"proj_b","worktree":"/workspace/b","vcs":"git"}]`)}
	if err := env.Server.cacheOpencodeMetadataForTunnel(context.Background(), env.OwnerID, env.Device.ID, nil, request, response); err != nil {
		t.Fatalf("catalog array persistence returned error: %v", err)
	}
	projects, err := env.Server.resources.listProjects()
	if err != nil {
		t.Fatalf("list projects: %v", err)
	}
	if len(projects) != 2 {
		t.Fatalf("catalog array produced %d projects, want 2: %#v", len(projects), projects)
	}
}

func TestCurrentProjectHandlerRejectsDeniedUserBeforeTunnel(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	_ = createUser(t, env.Server, env.Cookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, env.Server, "alice", "password123", http.StatusOK)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+env.Device.ID+"/opencode", strings.NewReader(`{"method":"GET","path":"/project/current","projectPath":"/Users/ztyu/workspace/wfNest"}`))
	request.Header.Set("Content-Type", "application/json")
	request.AddCookie(memberCookie)
	env.Server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("unshared user GET /project/current = %d, want 404", recorder.Code)
	}
}

func TestCurrentProjectHandlerAllowsSharedDeviceViewer(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	member := createUser(t, env.Server, env.Cookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, env.Server, "alice", "password123", http.StatusOK)
	shareDeviceForTest(t, env.Server, env.Cookie, env.Device.ID, member.ID, resourceRoleViewer)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+env.Device.ID+"/opencode", strings.NewReader(`{"method":"GET","path":"/project/current","projectPath":"/Users/ztyu/workspace/wfNest"}`))
	request.Header.Set("Content-Type", "application/json")
	request.AddCookie(memberCookie)
	env.Server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("shared device viewer /project/current status = %d, want service unavailable: %s", recorder.Code, recorder.Body.String())
	}
}

func TestProjectPersistenceDBConnectionSentinel(t *testing.T) {
	env := newCurrentProjectTestEnv(t)
	worktree := "/workspace/two"

	failCurrentProjectWrites(t, env.Server, "forced failure")
	if err := env.persistCurrent(worktree, `{"id":"proj","worktree":"`+worktree+`"}`); err == nil {
		t.Fatal("expected error while trigger is installed")
	}
	allowCurrentProjectWrites(t, env.Server)
	if err := env.persistCurrent(worktree, `{"id":"proj","worktree":"`+worktree+`"}`); err != nil {
		t.Fatalf("post-recovery persistence returned error: %v", err)
	}
	if _, err := env.Server.resources.projectByDirectory(env.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), worktree); err != nil {
		t.Fatalf("post-recovery project not persisted: %v", err)
	}
}

var _ = sql.ErrNoRows
