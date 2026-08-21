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

func TestInstanceForRequestUsesSingleWorkspaceServe(t *testing.T) {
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

	first, err := manager.InstanceForRequest(firstProject)
	if err != nil {
		t.Fatalf("first instance: %v", err)
	}
	second, err := manager.InstanceForRequest(secondProject)
	if err != nil {
		t.Fatalf("second instance: %v", err)
	}

	if first != second {
		t.Fatal("expected different project paths to reuse the workspace serve instance")
	}
	if first.ServeRoot != workspace {
		t.Fatalf("expected serve to use workspace root %q, got %q", workspace, first.ServeRoot)
	}
	if first.Host != "127.0.0.1" {
		t.Fatalf("expected opencode to bind localhost, got %q", first.Host)
	}
	if first.Port != second.Port || first.Port < 4100 {
		t.Fatalf("expected single serve to reuse one port at or above 4100, got %d and %d", first.Port, second.Port)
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
	instance, err := manager.InstanceForRequest(project)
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
	expectedBaseURL := "http://127.0.0.1:" + strconv.Itoa(instance.Port)
	if instance.BaseURL() != expectedBaseURL {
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
	cmd := manager.processes[instance.ServeRoot]
	manager.mu.Unlock()
	if cmd == nil || cmd.Process == nil {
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
		t.Fatal("expected running process to reuse serve instance")
	}
}

func TestRestartKillsAndStartsServeProcess(t *testing.T) {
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

	instance, err := manager.EnsureRunning(context.Background(), ".")
	if err != nil {
		t.Fatalf("ensure process: %v", err)
	}
	manager.mu.Lock()
	first := manager.processes[instance.ServeRoot]
	manager.mu.Unlock()
	if first == nil || first.Process == nil {
		t.Fatal("expected initial process")
	}

	result, err := manager.Restart(context.Background())
	if err != nil {
		t.Fatalf("restart process: %v", err)
	}
	manager.mu.Lock()
	second := manager.processes[instance.ServeRoot]
	manager.mu.Unlock()
	if second == nil || second.Process == nil {
		t.Fatal("expected restarted process")
	}
	if second.Process.Pid == first.Process.Pid {
		t.Fatalf("expected new pid after restart, got %d", second.Process.Pid)
	}
	if !result.Restarted || result.PID != second.Process.Pid || result.BaseURL != instance.BaseURL() {
		t.Fatalf("unexpected restart result: %#v", result)
	}
}

func TestRestartStartsServeWhenNotRunning(t *testing.T) {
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

	result, err := manager.Restart(context.Background())
	if err != nil {
		t.Fatalf("restart missing process: %v", err)
	}
	if result.Restarted {
		t.Fatalf("expected started result, got %#v", result)
	}
	if result.PID == 0 || result.BaseURL == "" {
		t.Fatalf("unexpected restart result: %#v", result)
	}
}

func TestInstanceForRequestRejectsOutsideWorkspace(t *testing.T) {
	manager := NewOpencodeManager(Config{
		OpencodePath:   "opencode",
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{"/tmp/code-mirror-allowed"},
	})

	_, err := manager.InstanceForRequest("/tmp/code-mirror-denied/project")
	if err == nil {
		t.Fatal("expected outside workspace path to be rejected")
	}
}

func TestAttachStoreRestoresValidServe(t *testing.T) {
	workspace := t.TempDir()
	store := newTestServeStore(t)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: workspace, Host: "127.0.0.1", Port: 4100, PID: 12345}); err != nil {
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
	if !statuses[0].Running || !statuses[0].Restored || statuses[0].PID != 12345 || statuses[0].ServeRoot != workspace {
		t.Fatalf("unexpected restored status %#v", statuses[0])
	}
}

// TestAttachStorePreservesInvalidServe verifies the fail-closed behavior: an
// unhealthy restored record whose process is still alive but whose ownership
// cannot be verified is preserved (tracking + store row) rather than deleted,
// so the agent never starts a duplicate serve on a port that might be held by
// an unrelated process.
func TestAttachStorePreservesInvalidServe(t *testing.T) {
	workspace := t.TempDir()
	store := newTestServeStore(t)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: workspace, Host: "127.0.0.1", Port: 4100, PID: 12345}); err != nil {
		t.Fatalf("upsert serve: %v", err)
	}

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	manager.healthy = func(context.Context, string) (bool, error) { return false, nil }
	manager.processAlive = func(int) bool { return true }
	if err := manager.AttachStore(store); err != nil {
		t.Fatalf("attach store: %v", err)
	}
	if statuses := manager.Status(); len(statuses) != 1 || !statuses[0].Restored {
		t.Fatalf("expected invalid serve to be preserved as restored, got %#v", statuses)
	}
	serves, err := store.list()
	if err != nil {
		t.Fatalf("list store: %v", err)
	}
	if len(serves) != 1 {
		t.Fatalf("expected invalid serve row to be preserved, got %#v", serves)
	}
}

func TestAttachStoreDeletesLegacyProjectServeRecord(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	store := newTestServeStore(t)
	if err := store.upsert(persistedOpencodeServe{ServeRoot: project, Host: "127.0.0.1", Port: 4100, PID: 12345}); err != nil {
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
	if len(statuses) != 0 {
		t.Fatalf("expected legacy project serve record to be ignored, got %#v", statuses)
	}
	serves, err := store.list()
	if err != nil {
		t.Fatalf("list store: %v", err)
	}
	if len(serves) != 0 {
		t.Fatalf("expected legacy project serve record to be deleted, got %#v", serves)
	}
}

func TestInstanceForRequestSkipsExternallyOccupiedPort(t *testing.T) {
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
	instance, err := manager.InstanceForRequest(".")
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
	if _, err := manager.InstanceForRequest(workspace); err != nil {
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

func TestSessionRuntimeStatusesTrackRetryPerSession(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_retry","status":"retry"}`))
	statuses := manager.SessionRuntimeStatuses(workspace, []string{"ses_retry", "ses_other"})

	if statuses["ses_retry"].Type != "retry" {
		t.Fatalf("expected explicit retry session fallback, got %#v", statuses)
	}
	if _, ok := statuses["ses_other"]; ok {
		t.Fatalf("workspace retry must not apply to another session, got %#v", statuses)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_retry","status":"idle"}`))
	if statuses := manager.SessionRuntimeStatuses(workspace, []string{"ses_retry"}); len(statuses) != 0 {
		t.Fatalf("idle event must clear explicit retry fallback, got %#v", statuses)
	}
}

func TestUnscopedRetrySetsWorkspaceRetryWithoutPerSessionFallback(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForRequest(workspace); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","status":"retry"}`))
	statuses := manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "retry" {
		t.Fatalf("expected workspace retry aggregate after unscoped retry, got %#v", statuses)
	}

	perSession := manager.SessionRuntimeStatuses(workspace, []string{"ses_1", "ses_2"})
	if len(perSession) != 0 {
		t.Fatalf("unscoped retry must not expose per-session fallback, got %#v", perSession)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","status":"idle"}`))
	statuses = manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "idle" {
		t.Fatalf("expected idle after unscoped idle, got %#v", statuses)
	}
}

func TestUnscopedRetryDoesNotOverrideBusy(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForRequest(workspace); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.MarkRequest(workspace, "POST", "/session/ses_busy/prompt_async")
	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","status":"retry"}`))
	statuses := manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "busy" {
		t.Fatalf("expected busy to take precedence over unscoped retry, got %#v", statuses)
	}
}

func TestUnscopedRetryBecomesVisibleAfterBusyClears(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForRequest(workspace); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.MarkRequest(workspace, "POST", "/session/ses_busy/prompt_async")
	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","status":"retry"}`))
	if got := manager.Status(); len(got) != 1 || got[0].RuntimeStatus != "busy" {
		t.Fatalf("busy + unscoped retry must report busy, got %#v", got)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_busy","status":"idle"}`))
	if got := manager.Status(); len(got) != 1 || got[0].RuntimeStatus != "retry" {
		t.Fatalf("after busy session idles, unscoped retry must be visible, got %#v", got)
	}

	perSession := manager.SessionRuntimeStatuses(workspace, []string{"ses_busy", "ses_other", "ses_third"})
	if len(perSession) != 0 {
		t.Fatalf("unscoped retry must not surface as per-session fallback, got %#v", perSession)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","status":"idle"}`))
	if got := manager.Status(); len(got) != 1 || got[0].RuntimeStatus != "idle" {
		t.Fatalf("unscoped idle must clear unscoped retry, got %#v", got)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.idle"}`))
	if got := manager.Status(); len(got) != 1 || got[0].RuntimeStatus != "idle" {
		t.Fatalf("unscoped session.idle must clear unscoped retry, got %#v", got)
	}
}

func TestMarkRequestClearsUnscopedRetryBeforeScopedIdle(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForRequest(workspace); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","status":"retry"}`))
	if got := manager.Status(); len(got) != 1 || got[0].RuntimeStatus != "retry" {
		t.Fatalf("expected workspace retry after unscoped retry, got %#v", got)
	}

	manager.MarkRequest(workspace, "POST", "/session/ses_task/prompt_async")
	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_task","status":"idle"}`))

	if got := manager.Status(); len(got) != 1 || got[0].RuntimeStatus != "idle" {
		t.Fatalf("MarkRequest must clear unscoped retry so scoped idle yields idle, got %#v", got)
	}

	if statuses := manager.SessionRuntimeStatuses(workspace, []string{"ses_task"}); len(statuses) != 0 {
		t.Fatalf("scoped idle must not surface any per-session fallback, got %#v", statuses)
	}
}

func TestRuntimeStatusTracksWrappedEventBody(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForRequest(workspace); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.ApplyEvent(workspace, []byte(`{"body":{"type":"session.status","sessionID":"ses_123","status":"busy"}}`))
	statuses := manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "busy" || statuses[0].BusySessionCount != 1 {
		t.Fatalf("expected busy runtime from wrapped event, got %#v", statuses)
	}
}

func TestRuntimeStatusTracksOfficialGlobalEventPayload(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForRequest(project); err != nil {
		t.Fatalf("instance: %v", err)
	}

	manager.MarkRequest(project, "POST", "/session/ses_123/prompt_async")
	manager.ApplyEvent(project, []byte(`{"directory":"`+project+`","payload":{"type":"session.status","properties":{"sessionID":"ses_123","status":{"type":"idle"}}}}`))

	statuses := manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "idle" || statuses[0].BusySessionCount != 0 {
		t.Fatalf("expected idle runtime from official global event, got %#v", statuses)
	}
}

func TestSingleServeStatusAggregatesProjectRuntime(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	otherProject := filepath.Join(workspace, "other")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	if err := os.Mkdir(otherProject, 0o755); err != nil {
		t.Fatalf("mkdir other project: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	if _, err := manager.InstanceForRequest(project); err != nil {
		t.Fatalf("instance: %v", err)
	}
	if _, err := manager.InstanceForRequest(otherProject); err != nil {
		t.Fatalf("other instance: %v", err)
	}

	manager.MarkRequest(project, "POST", "/session/ses_123/prompt_async")
	statuses := manager.Status()
	if len(statuses) != 1 {
		t.Fatalf("expected one workspace serve status, got %#v", statuses)
	}
	if statuses[0].ServeRoot != workspace || statuses[0].RuntimeStatus != "busy" || statuses[0].BusySessionCount != 1 {
		t.Fatalf("expected single serve to show aggregated busy runtime, got %#v", statuses)
	}

	manager.ApplyEvent(project, []byte(`{"type":"session.status","sessionID":"ses_123","status":"idle"}`))
	statuses = manager.Status()
	if len(statuses) != 1 || statuses[0].RuntimeStatus != "idle" || statuses[0].BusySessionCount != 0 {
		t.Fatalf("expected single serve idle after project event, got %#v", statuses)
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
	resolved := manager.ServeRootForEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_123","status":"idle"}`))

	if resolved != project {
		t.Fatalf("expected mapped project %q, got %q", project, resolved)
	}
}

func TestRememberSessionsUsesSessionDirectoryOverRequestDirectory(t *testing.T) {
	workspace := t.TempDir()
	requestDirectory := filepath.Join(workspace, "request")
	sessionDirectory := filepath.Join(workspace, "session")
	if err := os.Mkdir(requestDirectory, 0o755); err != nil {
		t.Fatalf("mkdir request directory: %v", err)
	}
	if err := os.Mkdir(sessionDirectory, 0o755); err != nil {
		t.Fatalf("mkdir session directory: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	manager.RememberSessions(requestDirectory, []byte(`[{
		"id":"ses_789",
		"directory":"`+sessionDirectory+`"
	}]`))
	resolved := manager.ServeRootForEvent(requestDirectory, []byte(`{"type":"session.status","sessionID":"ses_789","status":"idle"}`))

	if resolved != sessionDirectory {
		t.Fatalf("expected session directory %q to override request directory, got %q", sessionDirectory, resolved)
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
	resolved := manager.ServeRootForEvent(workspace, []byte(`{"type":"permission.updated","properties":{"sessionID":"ses_456"}}`))

	if resolved != project {
		t.Fatalf("expected mapped project %q, got %q", project, resolved)
	}
}

func TestServeRootForEventUsesOfficialGlobalEventDirectory(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	resolved := manager.ServeRootForEvent(workspace, []byte(`{"directory":"`+project+`","payload":{"type":"session.status","properties":{"sessionID":"ses_unknown","status":{"type":"idle"}}}}`))

	if resolved != project {
		t.Fatalf("expected wrapped event directory %q, got %q", project, resolved)
	}
}

func TestServeRootForEventDoesNotFallbackForUnknownSession(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	resolved := manager.ServeRootForEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_unknown","status":"idle"}`))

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
