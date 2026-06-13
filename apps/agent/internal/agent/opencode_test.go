package agent

import (
	"context"
	"database/sql"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestInstanceForProjectUsesSingleSharedLocalPort(t *testing.T) {
	workspace := t.TempDir()
	firstProject := filepath.Join(workspace, "first")
	secondProject := filepath.Join(workspace, "second")
	if err := os.Mkdir(firstProject, 0o755); err != nil {
		t.Fatalf("mkdir first project: %v", err)
	}
	if err := os.Mkdir(secondProject, 0o755); err != nil {
		t.Fatalf("mkdir second project: %v", err)
	}
	manager := NewOpencodeManager(Config{
		OpencodePath:   "opencode",
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{workspace},
	})

	first, err := manager.InstanceForProject(firstProject)
	if err != nil {
		t.Fatalf("first instance: %v", err)
	}
	second, err := manager.InstanceForProject(secondProject)
	if err != nil {
		t.Fatalf("second instance: %v", err)
	}

	if first != second {
		t.Fatal("expected different project paths to reuse the shared instance")
	}
	if first.ProjectPath != workspace {
		t.Fatalf("expected shared serve to use workspace root %q, got %q", workspace, first.ProjectPath)
	}
	if first.Host != "127.0.0.1" {
		t.Fatalf("expected opencode to bind localhost, got %q", first.Host)
	}
	if first.Port != 4100 {
		t.Fatalf("expected first port 4100, got %d", first.Port)
	}
}

func TestBuildServeCommandUsesWorkspaceRoot(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	manager := NewOpencodeManager(Config{
		OpencodePath:   "opencode",
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{workspace},
	})
	instance, err := manager.InstanceForProject(project)
	if err != nil {
		t.Fatalf("instance: %v", err)
	}

	cmd := manager.BuildServeCommand(instance)

	if cmd.Args[0] != "opencode" {
		t.Fatalf("expected opencode command, got %q", cmd.Args[0])
	}
	if cmd.Dir != workspace {
		t.Fatalf("expected workspace root dir %q, got %q", workspace, cmd.Dir)
	}
	if instance.BaseURL() != "http://127.0.0.1:4100" {
		t.Fatalf("unexpected base url %q", instance.BaseURL())
	}
}

func TestEnsureRunningDoesNotBindProcessToRequestContext(t *testing.T) {
	if os.Getenv("CODE_MIRROR_HELPER_PROCESS") == "1" {
		select {}
	}

	manager := NewOpencodeManager(Config{
		OpencodePath:   os.Args[0],
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{"."},
	})
	manager.healthy = func(context.Context, string) (bool, error) { return true, nil }
	t.Setenv("CODE_MIRROR_HELPER_PROCESS", "1")
	t.Cleanup(manager.StopAll)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	instance, err := manager.EnsureRunning(ctx, ".")
	if err != nil {
		t.Fatalf("ensure process with cancelled request context: %v", err)
	}

	manager.mu.Lock()
	cmd := manager.processes[instance.ProjectPath]
	manager.mu.Unlock()
	if cmd == nil || cmd.Process == nil || cmd.ProcessState != nil {
		t.Fatal("expected opencode process to keep running after request context cancellation")
	}
}

func TestEnsureRunningStartsAndReusesProcess(t *testing.T) {
	if os.Getenv("CODE_MIRROR_HELPER_PROCESS") == "1" {
		select {}
	}

	manager := NewOpencodeManager(Config{
		OpencodePath:   os.Args[0],
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{"."},
	})
	manager.healthy = func(context.Context, string) (bool, error) { return true, nil }
	t.Setenv("CODE_MIRROR_HELPER_PROCESS", "1")
	t.Cleanup(manager.StopAll)

	first, err := manager.EnsureRunning(context.Background(), ".")
	if err != nil {
		t.Fatalf("ensure first process: %v", err)
	}
	second, err := manager.EnsureRunning(context.Background(), ".")
	if err != nil {
		t.Fatalf("ensure second process: %v", err)
	}
	if first != second {
		t.Fatal("expected running process to reuse project instance")
	}
}

func TestInstanceForProjectRejectsOutsideWorkspace(t *testing.T) {
	manager := NewOpencodeManager(Config{
		OpencodePath:   "opencode",
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{"/tmp/code-mirror-allowed"},
	})

	_, err := manager.InstanceForProject("/tmp/code-mirror-denied/project")
	if err == nil {
		t.Fatal("expected outside workspace path to be rejected")
	}
}

func TestAttachStoreRestoresValidServe(t *testing.T) {
	workspace := t.TempDir()
	store := newTestServeStore(t)
	if err := store.upsert(persistedOpencodeServe{ProjectPath: workspace, Host: "127.0.0.1", Port: 4100, PID: 12345}); err != nil {
		t.Fatalf("upsert serve: %v", err)
	}

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	manager.healthy = func(_ context.Context, baseURL string) (bool, error) {
		return baseURL == "http://127.0.0.1:4100", nil
	}
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach store: %v", err)
	}

	statuses := manager.Status()
	if len(statuses) != 1 {
		t.Fatalf("expected one restored serve, got %#v", statuses)
	}
	if !statuses[0].Running || !statuses[0].Restored || statuses[0].PID != 12345 || statuses[0].ProjectPath != workspace {
		t.Fatalf("unexpected restored status %#v", statuses[0])
	}
}

func TestAttachStoreDeletesInvalidServe(t *testing.T) {
	workspace := t.TempDir()
	store := newTestServeStore(t)
	if err := store.upsert(persistedOpencodeServe{ProjectPath: workspace, Host: "127.0.0.1", Port: 4100, PID: 12345}); err != nil {
		t.Fatalf("upsert serve: %v", err)
	}

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	manager.healthy = func(context.Context, string) (bool, error) { return false, nil }
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach store: %v", err)
	}
	if statuses := manager.Status(); len(statuses) != 0 {
		t.Fatalf("expected invalid serve to be ignored, got %#v", statuses)
	}
	serves, err := store.list()
	if err != nil {
		t.Fatalf("list store: %v", err)
	}
	if len(serves) != 0 {
		t.Fatalf("expected invalid serve to be deleted, got %#v", serves)
	}
}

func TestInstanceForProjectSkipsExternallyOccupiedPort(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer listener.Close()
	_, portText, err := net.SplitHostPort(listener.Addr().String())
	if err != nil {
		t.Fatalf("split host port: %v", err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatalf("parse port: %v", err)
	}

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: port, WorkspaceRoots: []string{"."}})
	instance, err := manager.InstanceForProject(".")
	if err != nil {
		t.Fatalf("instance: %v", err)
	}
	if instance.Port == port {
		t.Fatalf("expected occupied port %d to be skipped", port)
	}
}

func TestRuntimeStatusTracksRequestAndEvents(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForProject(workspace); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.MarkRequest(workspace, "POST", "/session/ses_123/prompt_async")
	statuses := manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "busy" || statuses[0].BusySessionCount != 1 || statuses[0].LastRequestAt == "" {
		t.Fatalf("expected busy runtime after prompt, got %#v", statuses)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_123","status":"idle"}`))
	statuses = manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "idle" || statuses[0].BusySessionCount != 0 || statuses[0].LastEventAt == "" {
		t.Fatalf("expected idle runtime after event, got %#v", statuses)
	}
}

func TestRuntimeStatusTracksWrappedEventBody(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForProject(workspace); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.ApplyEvent(workspace, []byte(`{"body":{"type":"session.status","sessionID":"ses_123","status":"busy"}}`))
	statuses := manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "busy" || statuses[0].BusySessionCount != 1 {
		t.Fatalf("expected busy runtime from wrapped event, got %#v", statuses)
	}
}

func TestSharedServeStatusAggregatesProjectRuntime(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForProject(project); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.MarkRequest(project, "POST", "/session/ses_123/prompt_async")
	statuses := manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "busy" || statuses[0].BusySessionCount != 1 {
		t.Fatalf("expected shared serve busy from project runtime, got %#v", statuses)
	}

	manager.ApplyEvent(project, []byte(`{"type":"session.status","sessionID":"ses_123","status":"idle"}`))
	statuses = manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "idle" || statuses[0].BusySessionCount != 0 {
		t.Fatalf("expected shared serve idle after project event, got %#v", statuses)
	}
}

func TestSessionProjectMappingResolvesEventProject(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	manager.RememberSessions(project, []byte(`[{"id":"ses_123","directory":"`+project+`"}]`))
	resolved := manager.ProjectPathForEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_123","status":"idle"}`))

	if resolved != project {
		t.Fatalf("expected mapped project %q, got %q", project, resolved)
	}
}

func TestSessionProjectMappingChecksNestedEventProperties(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	manager.RememberSessions(project, []byte(`{"id":"ses_456","directory":"`+project+`"}`))
	resolved := manager.ProjectPathForEvent(workspace, []byte(`{"type":"permission.updated","properties":{"sessionID":"ses_456"}}`))

	if resolved != project {
		t.Fatalf("expected mapped project %q, got %q", project, resolved)
	}
}

func TestProjectPathForEventDoesNotFallbackForUnknownSession(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	resolved := manager.ProjectPathForEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_unknown","status":"idle"}`))

	if resolved != "" {
		t.Fatalf("expected unknown session event to have no project path, got %q", resolved)
	}
}

func newTestServeStore(t *testing.T) *OpencodeServeStore {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	store := &OpencodeServeStore{db: db}
	if err := store.migrate(); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func TestStateDBPathUsesAgentDirectory(t *testing.T) {
	path, err := StateDBPath()
	if err != nil {
		t.Fatalf("state db path: %v", err)
	}
	if !strings.HasSuffix(path, filepath.Join("code-mirror-agent", "state.db")) {
		t.Fatalf("unexpected state db path %q", path)
	}
}
