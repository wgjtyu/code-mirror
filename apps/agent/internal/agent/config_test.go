package agent

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadConfigReturnsDefaultsWhenMissing(t *testing.T) {
	setConfigHome(t)

	config := LoadConfig()
	if config.OpencodePath != "opencode" {
		t.Fatalf("expected default opencode path, got %q", config.OpencodePath)
	}
	if config.OpencodeHost != "127.0.0.1" {
		t.Fatalf("expected default opencode host, got %q", config.OpencodeHost)
	}
	if config.PortBase != 4096 {
		t.Fatalf("expected default port base, got %d", config.PortBase)
	}
	if len(config.WorkspaceRoots) != 0 {
		t.Fatalf("expected no default workspace roots, got %v", config.WorkspaceRoots)
	}
}

func TestSaveConfigRoundTrip(t *testing.T) {
	setConfigHome(t)
	workspaceRoot := t.TempDir()

	config := Config{
		CloudURL:       "https://cloud.example.com",
		DeviceID:       "dev_123",
		DeviceToken:    "token_123",
		WorkspaceRoots: []string{workspaceRoot},
		UpdateURL:      "https://cloud.example.com/agent_version",
		AutoUpdate:     true,
	}
	if err := SaveConfig(config); err != nil {
		t.Fatalf("save config: %v", err)
	}

	loaded := LoadConfig()
	if loaded.CloudURL != config.CloudURL || loaded.DeviceID != config.DeviceID || loaded.DeviceToken != config.DeviceToken {
		t.Fatalf("loaded config did not round-trip: %#v", loaded)
	}
	if loaded.OpencodePath != "opencode" || loaded.OpencodeHost != "127.0.0.1" || loaded.PortBase != 4096 {
		t.Fatalf("loaded config did not apply defaults: %#v", loaded)
	}
	if len(loaded.WorkspaceRoots) != 1 || loaded.WorkspaceRoots[0] != workspaceRoot {
		t.Fatalf("unexpected workspace roots: %v", loaded.WorkspaceRoots)
	}
	if !loaded.AutoUpdate || loaded.UpdateURL != config.UpdateURL {
		t.Fatalf("update settings did not round-trip: %#v", loaded)
	}
}

func TestLoadConfigIgnoresEnvironmentVariables(t *testing.T) {
	setConfigHome(t)
	t.Setenv("CODE_MIRROR_CLOUD_URL", "https://env.example.com")
	t.Setenv("CODE_MIRROR_DEVICE_ID", "dev_env")
	t.Setenv("CODE_MIRROR_DEVICE_TOKEN", "token_env")
	t.Setenv("CODE_MIRROR_WORKSPACE_ROOTS", filepath.Join(t.TempDir(), "env-root"))

	config := LoadConfig()
	if config.CloudURL != "" || config.DeviceID != "" || config.DeviceToken != "" {
		t.Fatalf("expected env vars to be ignored, got %#v", config)
	}
	if len(config.WorkspaceRoots) != 0 {
		t.Fatalf("expected env workspace roots to be ignored, got %v", config.WorkspaceRoots)
	}
}

func setConfigHome(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	if err := os.Unsetenv("AppData"); err != nil {
		t.Fatalf("unset AppData: %v", err)
	}
}
