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
	CloudURL     string `json:"cloudUrl"`
	DeviceID     string `json:"deviceId"`
	DeviceToken  string `json:"deviceToken"`
	BackendKind  string `json:"backendKind"`
	OpencodePath string `json:"opencodePath"`
	OpencodeHost string `json:"opencodeHost"`
	// These fields are test/development-only launch overrides. They are not
	// persisted or exposed to users; production uses automatic discovery.
	PiNodePath       string `json:"-"`
	PiBridgePath     string `json:"-"`
	PiApprovalDBPath string `json:"-"`

	PortBase                         int      `json:"portBase"`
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
	kind := config.BackendKind
	if kind == "" {
		kind = string(protocol.BackendKindOpencode)
	}
	if !protocol.IsValidBackendKind(protocol.BackendKind(kind)) {
		return fmt.Errorf("invalid backendKind %q", config.BackendKind)
	}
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
		if kind != string(protocol.BackendKindPi) && kind != string(protocol.BackendKindHybrid) {
			return fmt.Errorf("Pi approval reviewer requires a Pi backend")
		}
		if err := (protocol.PiModelRef{ProviderID: config.PiApprovalReviewerProviderID, ModelID: config.PiApprovalReviewerModelID}).Validate(); err != nil {
			return fmt.Errorf("invalid Pi approval reviewer model: %w", err)
		}
	}
	return nil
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
		OpencodePath:                     "opencode",
		OpencodeHost:                     "127.0.0.1",
		PortBase:                         4096,
		PiApprovalReviewerTimeoutSeconds: DefaultPiApprovalReviewerTimeoutSeconds,
		PiApprovalReviewerMaxConcurrent:  DefaultPiApprovalReviewerMaxConcurrent,
		PiApprovalReviewerMaxQueued:      DefaultPiApprovalReviewerMaxQueued,
	}
}

func (c *Config) applyDefaults() {
	if c.BackendKind == "" {
		c.BackendKind = string(protocol.BackendKindOpencode)
	}
	if c.OpencodePath == "" {
		c.OpencodePath = "opencode"
	}
	if c.OpencodeHost == "" {
		c.OpencodeHost = "127.0.0.1"
	}
	if c.PortBase == 0 {
		c.PortBase = 4096
	}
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
