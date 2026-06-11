package agent

import (
	"context"
	"os"
	"testing"
)

func TestInstanceForProjectAllocatesStableLocalPorts(t *testing.T) {
	manager := NewOpencodeManager(Config{
		OpencodePath:   "opencode",
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{"."},
	})

	first, err := manager.InstanceForProject(".")
	if err != nil {
		t.Fatalf("first instance: %v", err)
	}
	second, err := manager.InstanceForProject(".")
	if err != nil {
		t.Fatalf("second instance: %v", err)
	}

	if first != second {
		t.Fatal("expected same project path to reuse the same instance")
	}
	if first.Host != "127.0.0.1" {
		t.Fatalf("expected opencode to bind localhost, got %q", first.Host)
	}
	if first.Port != 4100 {
		t.Fatalf("expected first port 4100, got %d", first.Port)
	}
}

func TestBuildServeCommandUsesProjectDirectory(t *testing.T) {
	manager := NewOpencodeManager(Config{
		OpencodePath:   "opencode",
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{"."},
	})
	instance, err := manager.InstanceForProject(".")
	if err != nil {
		t.Fatalf("instance: %v", err)
	}

	cmd := manager.BuildServeCommand(instance)

	if cmd.Args[0] != "opencode" {
		t.Fatalf("expected opencode command, got %q", cmd.Args[0])
	}
	if cmd.Dir != instance.ProjectPath {
		t.Fatalf("expected project dir %q, got %q", instance.ProjectPath, cmd.Dir)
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
