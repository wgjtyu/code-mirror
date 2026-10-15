package agent

import (
	"encoding/json"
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
	if config.PiApprovalReviewerTimeoutSeconds != DefaultPiApprovalReviewerTimeoutSeconds {
		t.Fatalf("reviewer timeout = %d, want %d", config.PiApprovalReviewerTimeoutSeconds, DefaultPiApprovalReviewerTimeoutSeconds)
	}
	if config.PiApprovalReviewerMaxConcurrent != DefaultPiApprovalReviewerMaxConcurrent {
		t.Fatalf("reviewer concurrency = %d, want %d", config.PiApprovalReviewerMaxConcurrent, DefaultPiApprovalReviewerMaxConcurrent)
	}
	if config.PiApprovalReviewerMaxQueued != DefaultPiApprovalReviewerMaxQueued {
		t.Fatalf("reviewer queue = %d, want %d", config.PiApprovalReviewerMaxQueued, DefaultPiApprovalReviewerMaxQueued)
	}
	if config.AllowSensitiveLogUpload {
		t.Fatal("sensitive log upload must default to disabled")
	}
}

func TestSaveConfigRoundTrip(t *testing.T) {
	setConfigHome(t)
	workspaceRoot := t.TempDir()

	config := Config{
		CloudURL:                         "https://cloud.example.com",
		DeviceID:                         "dev_123",
		DeviceToken:                      "token_123",
		BackendKind:                      "pi",
		WorkspaceRoots:                   []string{workspaceRoot},
		UpdateURL:                        "https://cloud.example.com/agent_version",
		AutoUpdate:                       true,
		AllowSensitiveLogUpload:          true,
		PiApprovalReviewerTimeoutSeconds: 75,
		PiApprovalReviewerMaxConcurrent:  6,
		PiApprovalReviewerMaxQueued:      12,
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
	if !loaded.AllowSensitiveLogUpload {
		t.Fatal("sensitive log upload setting did not round-trip")
	}
	if loaded.PiApprovalReviewerTimeoutSeconds != 75 {
		t.Fatalf("reviewer timeout did not round-trip: %#v", loaded)
	}
	if loaded.PiApprovalReviewerMaxConcurrent != 6 || loaded.PiApprovalReviewerMaxQueued != 12 {
		t.Fatalf("reviewer limits did not round-trip: %#v", loaded)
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
	validReviewer := Config{BackendKind: "pi", PiApprovalReviewerEnabled: true, PiApprovalReviewerProviderID: "anthropic", PiApprovalReviewerModelID: "claude-sonnet", PiApprovalReviewerTimeoutSeconds: MaxPiApprovalReviewerTimeoutSeconds, PiApprovalReviewerMaxConcurrent: MaxPiApprovalReviewerMaxConcurrent, PiApprovalReviewerMaxQueued: MaxPiApprovalReviewerMaxQueued}
	if err := ValidateConfig(validReviewer); err != nil {
		t.Fatalf("valid Pi reviewer rejected: %v", err)
	}
	for _, invalid := range []Config{
		{BackendKind: "opencode", PiApprovalReviewerEnabled: true, PiApprovalReviewerProviderID: "anthropic", PiApprovalReviewerModelID: "claude-sonnet"},
		{BackendKind: "pi", PiApprovalReviewerEnabled: true},
		{BackendKind: "pi", PiApprovalReviewerEnabled: true, PiApprovalReviewerProviderID: "bad provider", PiApprovalReviewerModelID: "model"},
		{BackendKind: "pi", PiApprovalReviewerTimeoutSeconds: -1},
		{BackendKind: "pi", PiApprovalReviewerTimeoutSeconds: MaxPiApprovalReviewerTimeoutSeconds + 1},
		{BackendKind: "pi", PiApprovalReviewerMaxConcurrent: -1},
		{BackendKind: "pi", PiApprovalReviewerMaxConcurrent: MaxPiApprovalReviewerMaxConcurrent + 1},
		{BackendKind: "pi", PiApprovalReviewerMaxQueued: -1},
		{BackendKind: "pi", PiApprovalReviewerMaxQueued: MaxPiApprovalReviewerMaxQueued + 1},
	} {
		if err := ValidateConfig(invalid); err == nil {
			t.Fatalf("invalid Pi reviewer accepted: %+v", invalid)
		}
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
	if config.PiApprovalReviewerTimeoutSeconds != DefaultPiApprovalReviewerTimeoutSeconds {
		t.Fatalf("legacy config reviewer timeout = %d, want %d", config.PiApprovalReviewerTimeoutSeconds, DefaultPiApprovalReviewerTimeoutSeconds)
	}
	if config.PiApprovalReviewerMaxConcurrent != DefaultPiApprovalReviewerMaxConcurrent || config.PiApprovalReviewerMaxQueued != DefaultPiApprovalReviewerMaxQueued {
		t.Fatalf("legacy config reviewer limits = %d/%d, want %d/%d", config.PiApprovalReviewerMaxConcurrent, config.PiApprovalReviewerMaxQueued, DefaultPiApprovalReviewerMaxConcurrent, DefaultPiApprovalReviewerMaxQueued)
	}
}

func TestLoadConfigDoesNotPersistPiPaths(t *testing.T) {
	setConfigHome(t)
	config := LoadConfig()
	if config.PiNodePath != "" || config.PiBridgePath != "" {
		t.Fatalf("expected Pi paths to remain unset, got node=%q bridge=%q", config.PiNodePath, config.PiBridgePath)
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
	if loaded.PiNodePath != "" || loaded.PiBridgePath != "" {
		t.Fatalf("Pi paths should not be persisted: node=%q bridge=%q", loaded.PiNodePath, loaded.PiBridgePath)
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

func TestLoadConfigClearsPiWrapperBridgePath(t *testing.T) {
	setConfigHome(t)
	cases := []struct{ in, want string }{
		{"pi", ""},
		{"PI", ""},
		{"pi.cmd", ""},
		{"pi.CMD", ""},
		{"pi.exe", ""},
		{"pi.ps1", ""},
		{"pi.bat", ""},
		{"/usr/local/bin/pi", ""},
		{`C:\Users\me\AppData\Roaming\npm\pi.cmd`, ""},
		{"~/.npm-global/current/pi", ""},
		// CLI wrapper command/launcher forms.
		{"npx pi", ""},
		{".bin/pi", ""},
		{"/home/me/project/node_modules/.bin/pi", ""},
		// Exact Pi CLI JS entry point (and scoped package path/backslashes/case).
		{"/home/me/node_modules/pi-coding-agent/dist/cli.js", ""},
		{`C:\Users\me\node_modules\@earendil-works\pi-coding-agent\dist\cli.js`, ""},
		{"/npm/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", ""},
		// Valid bridge output is preserved (including arbitrary dist/cli.js that
		// is NOT the Pi CLI, dist/main.js, and custom .js dev overrides).
		{"/opt/cm/pi-bridge/dist/main.js", "/opt/cm/pi-bridge/dist/main.js"},
		{"relative/bridge/dist/main.mjs", "relative/bridge/dist/main.mjs"},
		{"/opt/cm/some-other/dist/cli.js", "/opt/cm/some-other/dist/cli.js"},
		{"my-dev/bridge.js", "my-dev/bridge.js"},
		// Empty stays empty.
		{"", ""},
	}
	for _, tc := range cases {
		path, err := ConfigPath()
		if err != nil {
			t.Fatalf("config path: %v", err)
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		cfg := Config{PiBridgePath: tc.in, BackendKind: "pi"}
		data, _ := json.Marshal(cfg)
		if err := os.WriteFile(path, append(data, '\n'), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		loaded := LoadConfig()
		if loaded.PiBridgePath != "" {
			t.Fatalf("PiBridgePath %q should be ignored, got %q", tc.in, loaded.PiBridgePath)
		}
		// Other fields must survive the migration.
		if loaded.BackendKind != "pi" {
			t.Fatalf("backendKind lost during migration: %q", loaded.BackendKind)
		}
	}
}

func TestSaveConfigRejectsPiWrapper(t *testing.T) {
	setConfigHome(t)
	for _, wrapper := range []string{
		"pi", "pi.cmd", "pi.exe", "/some/path/pi", "npx pi", ".bin/pi",
		"/home/me/node_modules/pi-coding-agent/dist/cli.js",
	} {
		cfg := Config{PiBridgePath: wrapper, BackendKind: "pi"}
		if err := SaveConfig(cfg); err != nil {
			t.Fatalf("SaveConfig should ignore legacy wrapper %q: %v", wrapper, err)
		}
	}
	// Non-JS extensions are rejected.
	cfg := Config{PiBridgePath: "/path/to/main.ts", BackendKind: "pi"}
	if err := SaveConfig(cfg); err != nil {
		t.Fatalf("SaveConfig should ignore legacy bridge path: %v", err)
	}
	// Valid bridge output is accepted.
	cfg.PiBridgePath = "/opt/cm/pi-bridge/dist/main.js"
	if err := SaveConfig(cfg); err != nil {
		t.Fatalf("SaveConfig rejected config: %v", err)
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
