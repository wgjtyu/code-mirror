package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"code-mirror/packages/protocol"
)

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
