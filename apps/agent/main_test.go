package main

import (
	"testing"

	"code-mirror/apps/agent/internal/agent"
	"code-mirror/packages/protocol"
)

func TestRuntimeStateFor(t *testing.T) {
	// runtimeStateFor reports whether the backend code path can attempt a
	// connection. For Pi it returns true (supported); actual runtime readiness
	// is computed separately via runtimeAvailableForPi / statusLocked.
	tests := []struct {
		name        string
		config      agent.Config
		wantStatus  string
		wantConnect bool
	}{
		{
			name:        "invalid backend",
			config:      agent.Config{BackendKind: "bogus", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "invalid_config",
			wantConnect: true,
		},
		{
			name:        "incomplete config",
			config:      agent.Config{BackendKind: "opencode"},
			wantStatus:  "not_configured",
			wantConnect: true,
		},
		{
			name:        "opencode connects",
			config:      agent.Config{BackendKind: "opencode", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "connecting",
			wantConnect: true,
		},
		{
			name:        "pi connects (backend supported)",
			config:      agent.Config{BackendKind: "pi", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "connecting",
			wantConnect: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			status, connect := runtimeStateFor(tt.config)
			if status != tt.wantStatus {
				t.Fatalf("status = %q, want %q", status, tt.wantStatus)
			}
			if connect != tt.wantConnect {
				t.Fatalf("runtimeAvailable(support) = %v, want %v", connect, tt.wantConnect)
			}
		})
	}
}

func TestRuntimeAvailableForPi(t *testing.T) {
	pi := agent.Config{BackendKind: string(protocol.BackendKindPi)}
	oc := agent.Config{BackendKind: string(protocol.BackendKindOpencode)}

	if got := runtimeAvailableForPi(oc, true, false); got != true {
		t.Fatalf("opencode ignores piReady: got %v want true", got)
	}
	if got := runtimeAvailableForPi(oc, false, true); got != false {
		t.Fatalf("opencode preserves defaultAvailable=false: got %v want false", got)
	}
	if got := runtimeAvailableForPi(pi, true, false); got != false {
		t.Fatalf("pi not ready should be false: got %v want false", got)
	}
	if got := runtimeAvailableForPi(pi, false, true); got != true {
		t.Fatalf("pi ready should be true: got %v want true", got)
	}
	if got := runtimeAvailableForPi(pi, true, true); got != true {
		t.Fatalf("pi ready overrides default true: got %v want true", got)
	}
}

func TestStatusLockedRuntimeAvailableForPi(t *testing.T) {
	tests := []struct {
		name          string
		config        agent.Config
		setPiRuntime  bool
		wantAvailable bool
	}{
		{
			name:          "pi no runtime tracked",
			config:        agent.Config{BackendKind: string(protocol.BackendKindPi), PiBridgePath: "/x"},
			setPiRuntime:  false,
			wantAvailable: false,
		},
		{
			name:          "pi runtime present but not ready",
			config:        agent.Config{BackendKind: string(protocol.BackendKindPi), PiBridgePath: "/x"},
			setPiRuntime:  true,
			wantAvailable: false,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			app := &DesktopApp{config: tt.config, status: "connecting", runtimeAvailable: true}
			if tt.setPiRuntime {
				app.piRuntime = agent.NewPiRuntime(agent.Config{PiBridgePath: "/x"}, nil)
			}
			app.mu.Lock()
			status := app.statusLocked()
			app.mu.Unlock()
			ra, ok := status["runtimeAvailable"].(bool)
			if !ok {
				t.Fatalf("runtimeAvailable not a bool: %#v", status["runtimeAvailable"])
			}
			if ra != tt.wantAvailable {
				t.Fatalf("runtimeAvailable = %v, want %v", ra, tt.wantAvailable)
			}
		})
	}
}
