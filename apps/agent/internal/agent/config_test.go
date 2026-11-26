package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadConfigReturnsDefaultsWhenMissing(t *testing.T) {
	setConfigHome(t)

	config := LoadConfig()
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

func TestValidateConfig(t *testing.T) {
	if err := ValidateConfig(Config{}); err != nil {
		t.Fatalf("empty config should be valid: %v", err)
	}
	validReviewer := Config{PiApprovalReviewerEnabled: true, PiApprovalReviewerProviderID: "anthropic", PiApprovalReviewerModelID: "claude-sonnet", PiApprovalReviewerTimeoutSeconds: MaxPiApprovalReviewerTimeoutSeconds, PiApprovalReviewerMaxConcurrent: MaxPiApprovalReviewerMaxConcurrent, PiApprovalReviewerMaxQueued: MaxPiApprovalReviewerMaxQueued}
	if err := ValidateConfig(validReviewer); err != nil {
		t.Fatalf("valid Pi reviewer rejected: %v", err)
	}
	for _, validAgy := range []string{"", "agy", "/opt/homebrew/bin/agy"} {
		if err := ValidateConfig(Config{AgyBinaryPath: validAgy}); err != nil {
			t.Fatalf("valid agyBinaryPath %q rejected: %v", validAgy, err)
		}
	}
	for _, invalid := range []Config{
		{PiApprovalReviewerEnabled: true},
		{PiApprovalReviewerEnabled: true, PiApprovalReviewerProviderID: "bad provider", PiApprovalReviewerModelID: "model"},
		{PiApprovalReviewerTimeoutSeconds: -1},
		{PiApprovalReviewerTimeoutSeconds: MaxPiApprovalReviewerTimeoutSeconds + 1},
		{PiApprovalReviewerMaxConcurrent: -1},
		{PiApprovalReviewerMaxConcurrent: MaxPiApprovalReviewerMaxConcurrent + 1},
		{PiApprovalReviewerMaxQueued: -1},
		{PiApprovalReviewerMaxQueued: MaxPiApprovalReviewerMaxQueued + 1},
		{AgyBinaryPath: "relative/bin/agy"},
		{AgyBinaryPath: "agy\n"},
		{AgyBinaryPath: strings.Repeat("a", 4097)},
	} {
		if err := ValidateConfig(invalid); err == nil {
			t.Fatalf("invalid Pi reviewer accepted: %+v", invalid)
		}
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
		cfg := Config{PiBridgePath: tc.in}
		data, _ := json.Marshal(cfg)
		if err := os.WriteFile(path, append(data, '\n'), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		loaded := LoadConfig()
		if loaded.PiBridgePath != "" {
			t.Fatalf("PiBridgePath %q should be ignored, got %q", tc.in, loaded.PiBridgePath)
		}
	}
}

func TestSaveConfigRejectsPiWrapper(t *testing.T) {
	setConfigHome(t)
	for _, wrapper := range []string{
		"pi", "pi.cmd", "pi.exe", "/some/path/pi", "npx pi", ".bin/pi",
		"/home/me/node_modules/pi-coding-agent/dist/cli.js",
	} {
		cfg := Config{PiBridgePath: wrapper}
		if err := SaveConfig(cfg); err != nil {
			t.Fatalf("SaveConfig should ignore legacy wrapper %q: %v", wrapper, err)
		}
	}
	// Non-JS extensions are rejected.
	cfg := Config{PiBridgePath: "/path/to/main.ts"}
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
