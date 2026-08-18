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
// the old Settings UI; on load they are treated as "no override" so the prod
// bundle becomes the default. Matched case-insensitively. This covers bare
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

type Config struct {
	CloudURL       string   `json:"cloudUrl"`
	DeviceID       string   `json:"deviceId"`
	DeviceToken    string   `json:"deviceToken"`
	BackendKind    string   `json:"backendKind"`
	OpencodePath   string   `json:"opencodePath"`
	OpencodeHost   string   `json:"opencodeHost"`
	PiNodePath     string   `json:"piNodePath"`
	PiBridgePath   string   `json:"piBridgePath"`
	PortBase       int      `json:"portBase"`
	WorkspaceRoots []string `json:"workspaceRoots"`
	UpdateURL      string   `json:"updateUrl"`
	AutoUpdate     bool     `json:"autoUpdate"`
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
	// Migrate persisted npm/CLI wrapper launchers (e.g. "pi", "pi.cmd") left over
	// from the old Settings UI: these are not valid bridge entry points, so clear
	// them and fall back to the bundled runtime. Development overrides pointing
	// at a real dist/main.js are left untouched.
	if isPiBridgeWrapper(config.PiBridgePath) {
		config.PiBridgePath = ""
	}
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
	// A non-empty bridge path must point at a JS module, not an npm/CLI wrapper
	// launcher. Wrappers are rejected with a clear error so the UI cannot persist
	// them; clearing the field selects the bundled runtime.
	if config.PiBridgePath != "" {
		if isPiBridgeWrapper(config.PiBridgePath) {
			return fmt.Errorf("piBridgePath %q is a CLI wrapper, not the bridge build output (use apps/pi-bridge/dist/main.js or clear the field)", config.PiBridgePath)
		}
		lower := strings.ToLower(config.PiBridgePath)
		if !strings.HasSuffix(lower, ".js") && !strings.HasSuffix(lower, ".mjs") {
			return fmt.Errorf("piBridgePath %q must end in .js or .mjs", config.PiBridgePath)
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
		OpencodePath: "opencode",
		OpencodeHost: "127.0.0.1",
		PiNodePath:   "node",
		PortBase:     4096,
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
	if c.PiNodePath == "" {
		c.PiNodePath = "node"
	}
	if c.PortBase == 0 {
		c.PortBase = 4096
	}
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
