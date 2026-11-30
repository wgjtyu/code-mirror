package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"code-mirror/packages/protocol"
)

// piBridgeWrappers are the exact basenames of npm/CLI launchers that are NOT
// valid bridge entry points. Existing persisted configs may contain these from
// the old Settings UI; on load they are treated as unconfigured. Matched
// case-insensitively. This covers bare
// "pi", "npx pi", and ".bin/pi" launcher paths.
var piBridgeWrappers = map[string]struct{}{
	"pi":     {},
	"pi.cmd": {},
	"pi.exe": {},
	"pi.ps1": {},
	"pi.bat": {},
}

// piCLISuffix is the exact JS entry point of the Pi SDK npm CLI wrapper
// (including the scoped package path). A persisted bridge path ending in this
// suffix is a CLI launcher, not the Code Mirror bridge build output, so it is
// cleared on load. Matched case-insensitively and slash-normalized so it is
// recognized regardless of OS path separator.
var piCLISuffix = "/pi-coding-agent/dist/cli.js"

// piBridgeWrapperBase extracts the last path component of p using both Unix
// and Windows separators (so it works regardless of the host OS), trimmed of
// surrounding whitespace. This turns ".../bin/pi", "...\bin\pi", and "npx pi"
// all into "pi".
func piBridgeWrapperBase(p string) string {
	normalized := strings.ReplaceAll(p, "\\", "/")
	parts := strings.Split(normalized, "/")
	last := parts[len(parts)-1]
	return strings.TrimSpace(last)
}

// isPiBridgeWrapper reports whether path is a known Pi npm/CLI wrapper launcher
// rather than the Code Mirror bridge build output. It recognizes wrapper
// basenames (pi, pi.cmd, ..., including ".bin/pi"), the command form "npx pi",
// and the exact Pi CLI JS entry point (e.g. ".../pi-coding-agent/dist/cli.js"
// or the scoped "@earendil-works/pi-coding-agent/dist/cli.js"). Arbitrary
// dist/cli.js, dist/main.js, or custom .js development overrides are NOT
// matched.
func isPiBridgeWrapper(path string) bool {
	base := strings.ToLower(piBridgeWrapperBase(path))
	// Bare/CLI launcher basename.
	if _, ok := piBridgeWrappers[base]; ok {
		return true
	}
	// Command form "npx pi": a single space-separated token whose last word is a
	// known wrapper launcher (e.g. "npx pi").
	if words := strings.Fields(base); len(words) > 1 {
		if _, ok := piBridgeWrappers[words[len(words)-1]]; ok {
			return true
		}
	}
	// Exact Pi CLI JS entry point match (slash-normalized, case-insensitive).
	normalized := strings.ReplaceAll(path, "\\", "/")
	if strings.HasSuffix(strings.ToLower(normalized), strings.ToLower(piCLISuffix)) {
		return true
	}
	return false
}

var Version = "dev"

const (
	DefaultPiApprovalReviewerTimeoutSeconds = 90
	MinPiApprovalReviewerTimeoutSeconds     = 1
	MaxPiApprovalReviewerTimeoutSeconds     = 300
	// DefaultPiApprovalReviewerMaxConcurrent and DefaultPiApprovalReviewerMaxQueued
	// configure the Pi sidecar slot pool for approval.review and model.catalog.
	// They are applied to the live sidecar through limits.set and must stay in
	// sync with MIN/MAX_SIDE_OPERATION_* in apps/pi-bridge/src/main.ts.
	DefaultPiApprovalReviewerMaxConcurrent = 10
	MinPiApprovalReviewerMaxConcurrent     = 1
	MaxPiApprovalReviewerMaxConcurrent     = 64
	DefaultPiApprovalReviewerMaxQueued     = 32
	MinPiApprovalReviewerMaxQueued         = 1
	MaxPiApprovalReviewerMaxQueued         = 256
)

type Config struct {
	CloudURL    string `json:"cloudUrl"`
	DeviceID    string `json:"deviceId"`
	DeviceToken string `json:"deviceToken"`
	// These fields are test/development-only launch overrides. They are not
	// persisted or exposed to users; production uses automatic discovery.
	PiNodePath       string `json:"-"`
	PiBridgePath     string `json:"-"`
	PiApprovalDBPath string `json:"-"`
	// AgyBinaryPath 为空时自动在 PATH 中查找 agy。它只用于本机运行时，不进入
	// Cloud 配置（ADR-0165）。
	AgyBinaryPath string `json:"agyBinaryPath,omitempty"`
	AgySandbox    bool   `json:"agySandbox,omitempty"`
	// CodexBinaryPath 为空时自动在 PATH 中查找 codex；CodexSandbox 默认 workspace-write（ADR-0172）。
	CodexBinaryPath string `json:"codexBinaryPath,omitempty"`
	CodexSandbox    string `json:"codexSandbox,omitempty"`

	WorkspaceRoots                   []string `json:"workspaceRoots"`
	UpdateURL                        string   `json:"updateUrl"`
	AutoUpdate                       bool     `json:"autoUpdate"`
	AllowSensitiveLogUpload          bool     `json:"allowSensitiveLogUpload"`
	PiApprovalReviewerEnabled        bool     `json:"piApprovalReviewerEnabled"`
	PiApprovalReviewerProviderID     string   `json:"piApprovalReviewerProviderId"`
	PiApprovalReviewerModelID        string   `json:"piApprovalReviewerModelId"`
	PiApprovalReviewerTimeoutSeconds int      `json:"piApprovalReviewerTimeoutSeconds"`
	PiApprovalReviewerMaxConcurrent  int      `json:"piApprovalReviewerMaxConcurrent"`
	PiApprovalReviewerMaxQueued      int      `json:"piApprovalReviewerMaxQueued"`
}

func LoadConfig() Config {
	config := DefaultConfig()
	path, err := ConfigPath()
	if err != nil {
		return config
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return config
	}
	if err := json.Unmarshal(data, &config); err != nil {
		return DefaultConfig()
	}
	config.applyDefaults()
	config.normalizeWorkspaceRoots()
	return config
}

func SaveConfig(config Config) error {
	if err := ValidateConfig(config); err != nil {
		return err
	}
	config.applyDefaults()
	config.normalizeWorkspaceRoots()
	path, err := ConfigPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return os.WriteFile(path, data, 0o600)
}

func ValidateConfig(config Config) error {
	if _, err := normalizePiApprovalReviewerTimeoutSeconds(config.PiApprovalReviewerTimeoutSeconds); err != nil {
		return err
	}
	if _, err := normalizePiApprovalReviewerMaxConcurrent(config.PiApprovalReviewerMaxConcurrent); err != nil {
		return err
	}
	if _, err := normalizePiApprovalReviewerMaxQueued(config.PiApprovalReviewerMaxQueued); err != nil {
		return err
	}
	if config.PiApprovalReviewerEnabled {
		if err := (protocol.PiModelRef{ProviderID: config.PiApprovalReviewerProviderID, ModelID: config.PiApprovalReviewerModelID}).Validate(); err != nil {
			return fmt.Errorf("invalid Pi approval reviewer model: %w", err)
		}
	}
	if err := validateAgyBinaryPath(config.AgyBinaryPath); err != nil {
		return err
	}
	if err := validateCodexBinaryPath(config.CodexBinaryPath); err != nil {
		return err
	}
	if err := validateCodexSandbox(config.CodexSandbox); err != nil {
		return err
	}
	return nil
}

// validateAgyBinaryPath 接受裸命令名或绝对路径，拒绝控制字符与相对目录。
func validateAgyBinaryPath(value string) error {
	return validateBinaryPath("agyBinaryPath", value)
}

func validateCodexBinaryPath(value string) error {
	return validateBinaryPath("codexBinaryPath", value)
}

func validateBinaryPath(field, value string) error {
	if value == "" {
		return nil
	}
	if len(value) > 4096 || strings.ContainsRune(value, '\x00') || strings.ContainsAny(value, "\r\n\t") {
		return fmt.Errorf("invalid %s", field)
	}
	path := strings.TrimSpace(value)
	if path != value || path == "" {
		return fmt.Errorf("invalid %s", field)
	}
	if strings.ContainsAny(path, `/\\`) && !filepath.IsAbs(path) {
		return fmt.Errorf("%s must be absolute or a bare command name", field)
	}
	return nil
}

func validateCodexSandbox(value string) error {
	switch strings.TrimSpace(value) {
	case "", "workspace-write", "read-only", "danger-full-access":
		return nil
	default:
		return fmt.Errorf("invalid codexSandbox %q", value)
	}
}

func ConfigPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "code-mirror-agent", "config.json"), nil
}

func DefaultConfig() Config {
	return Config{
		PiApprovalReviewerTimeoutSeconds: DefaultPiApprovalReviewerTimeoutSeconds,
		PiApprovalReviewerMaxConcurrent:  DefaultPiApprovalReviewerMaxConcurrent,
		PiApprovalReviewerMaxQueued:      DefaultPiApprovalReviewerMaxQueued,
	}
}

func (c *Config) applyDefaults() {
	if c.PiApprovalReviewerTimeoutSeconds == 0 {
		c.PiApprovalReviewerTimeoutSeconds = DefaultPiApprovalReviewerTimeoutSeconds
	}
	if c.PiApprovalReviewerMaxConcurrent == 0 {
		c.PiApprovalReviewerMaxConcurrent = DefaultPiApprovalReviewerMaxConcurrent
	}
	if c.PiApprovalReviewerMaxQueued == 0 {
		c.PiApprovalReviewerMaxQueued = DefaultPiApprovalReviewerMaxQueued
	}
}

func normalizePiApprovalReviewerTimeoutSeconds(value int) (int, error) {
	if value == 0 {
		return DefaultPiApprovalReviewerTimeoutSeconds, nil
	}
	if value < MinPiApprovalReviewerTimeoutSeconds || value > MaxPiApprovalReviewerTimeoutSeconds {
		return 0, fmt.Errorf("Pi approval reviewer timeout must be between %d and %d seconds", MinPiApprovalReviewerTimeoutSeconds, MaxPiApprovalReviewerTimeoutSeconds)
	}
	return value, nil
}

func normalizePiApprovalReviewerMaxConcurrent(value int) (int, error) {
	if value == 0 {
		return DefaultPiApprovalReviewerMaxConcurrent, nil
	}
	if value < MinPiApprovalReviewerMaxConcurrent || value > MaxPiApprovalReviewerMaxConcurrent {
		return 0, fmt.Errorf("Pi approval reviewer concurrency must be between %d and %d", MinPiApprovalReviewerMaxConcurrent, MaxPiApprovalReviewerMaxConcurrent)
	}
	return value, nil
}

func normalizePiApprovalReviewerMaxQueued(value int) (int, error) {
	if value == 0 {
		return DefaultPiApprovalReviewerMaxQueued, nil
	}
	if value < MinPiApprovalReviewerMaxQueued || value > MaxPiApprovalReviewerMaxQueued {
		return 0, fmt.Errorf("Pi approval reviewer queue length must be between %d and %d", MinPiApprovalReviewerMaxQueued, MaxPiApprovalReviewerMaxQueued)
	}
	return value, nil
}

func (c *Config) normalizeWorkspaceRoots() {
	roots := make([]string, 0, len(c.WorkspaceRoots))
	for _, root := range c.WorkspaceRoots {
		if root == "" {
			continue
		}
		absolute, err := filepath.Abs(root)
		if err == nil {
			roots = append(roots, absolute)
		}
	}
	c.WorkspaceRoots = roots
}
