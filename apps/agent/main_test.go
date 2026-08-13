package main

import (
	"testing"

	"code-mirror/apps/agent/internal/agent"
)

func TestRuntimeStateFor(t *testing.T) {
	tests := []struct {
		name        string
		config      agent.Config
		wantStatus  string
		wantRuntime bool
	}{
		{
			name:        "invalid backend",
			config:      agent.Config{BackendKind: "bogus", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "invalid_config",
			wantRuntime: true,
		},
		{
			name:        "incomplete config",
			config:      agent.Config{BackendKind: "opencode"},
			wantStatus:  "not_configured",
			wantRuntime: true,
		},
		{
			name:        "opencode connects with runtime",
			config:      agent.Config{BackendKind: "opencode", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "connecting",
			wantRuntime: true,
		},
		{
			name:        "pi connects without runtime",
			config:      agent.Config{BackendKind: "pi", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "connecting",
			wantRuntime: false,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			status, runtime := runtimeStateFor(tt.config)
			if status != tt.wantStatus {
				t.Fatalf("status = %q, want %q", status, tt.wantStatus)
			}
			if runtime != tt.wantRuntime {
				t.Fatalf("runtimeAvailable = %v, want %v", runtime, tt.wantRuntime)
			}
		})
	}
}
