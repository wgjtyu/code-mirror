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
		BackendKind:    "pi",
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
	if loaded.BackendKind != "pi" {
		t.Fatalf("loaded backendKind = %q, want pi", loaded.BackendKind)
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

func TestSaveConfigRejectsInvalidBackendKind(t *testing.T) {
	setConfigHome(t)

	config := Config{
		CloudURL:    "https://cloud.example.com",
		DeviceID:    "dev_123",
		DeviceToken: "token_123",
		BackendKind: "bogus",
	}
	if err := SaveConfig(config); err == nil {
		t.Fatal("expected SaveConfig to reject invalid backendKind")
	}

	// A valid pi config round-trips and is accepted.
	config.BackendKind = "pi"
	if err := SaveConfig(config); err != nil {
		t.Fatalf("SaveConfig rejected valid pi: %v", err)
	}
	loaded := LoadConfig()
	if loaded.BackendKind != "pi" {
		t.Fatalf("expected pi to round-trip, got %q", loaded.BackendKind)
	}
}

func TestValidateConfig(t *testing.T) {
	if err := ValidateConfig(Config{BackendKind: "opencode"}); err != nil {
		t.Fatalf("opencode should be valid: %v", err)
	}
	if err := ValidateConfig(Config{BackendKind: "pi"}); err != nil {
		t.Fatalf("pi should be valid: %v", err)
	}
	if err := ValidateConfig(Config{BackendKind: ""}); err != nil {
		t.Fatalf("empty should be valid (defaults to opencode): %v", err)
	}
	if err := ValidateConfig(Config{BackendKind: "bogus"}); err == nil {
		t.Fatal("bogus backendKind should be invalid")
	}
}

func TestLoadConfigDefaultsMissingBackendKindToOpencode(t *testing.T) {
	setConfigHome(t)

	// A legacy config file with no backendKind field must default to opencode.
	path, err := ConfigPath()
	if err != nil {
		t.Fatalf("config path: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	legacy := `{"cloudUrl":"https://cloud.example.com","deviceId":"dev_legacy","deviceToken":"token_legacy"}`
	if err := os.WriteFile(path, []byte(legacy+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	config := LoadConfig()
	if config.BackendKind != "opencode" {
		t.Fatalf("expected legacy config backendKind to default to opencode, got %q", config.BackendKind)
	}
}

func TestLoadConfigDefaultsPiNodePath(t *testing.T) {
	setConfigHome(t)
	config := LoadConfig()
	if config.PiNodePath != "node" {
		t.Fatalf("expected default piNodePath %q, got %q", "node", config.PiNodePath)
	}
	if config.PiBridgePath != "" {
		t.Fatalf("expected empty default piBridgePath, got %q", config.PiBridgePath)
	}
}

func TestSaveConfigRoundTripsPiPaths(t *testing.T) {
	setConfigHome(t)
	config := Config{
		CloudURL:     "https://cloud.example.com",
		DeviceID:     "dev_pi",
		DeviceToken:  "token_pi",
		BackendKind:  "pi",
		PiNodePath:   "/usr/local/bin/node",
		PiBridgePath: "/opt/cm/pi-bridge/dist/main.js",
	}
	if err := SaveConfig(config); err != nil {
		t.Fatalf("save config: %v", err)
	}
	loaded := LoadConfig()
	if loaded.PiNodePath != config.PiNodePath {
		t.Fatalf("piNodePath round-trip failed: %q", loaded.PiNodePath)
	}
	if loaded.PiBridgePath != config.PiBridgePath {
		t.Fatalf("piBridgePath round-trip failed: %q", loaded.PiBridgePath)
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
