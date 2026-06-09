package agent

import (
	"os"
	"path/filepath"
	"strconv"
)

var Version = "dev"

type Config struct {
	CloudURL       string
	DeviceID       string
	DeviceToken    string
	OpencodePath   string
	OpencodeHost   string
	PortBase       int
	WorkspaceRoots []string
	UpdateURL      string
	AutoUpdate     bool
}

func LoadConfig() Config {
	return Config{
		CloudURL:       os.Getenv("CODE_MIRROR_CLOUD_URL"),
		DeviceID:       os.Getenv("CODE_MIRROR_DEVICE_ID"),
		DeviceToken:    os.Getenv("CODE_MIRROR_DEVICE_TOKEN"),
		OpencodePath:   getenv("CODE_MIRROR_OPENCODE_PATH", "opencode"),
		OpencodeHost:   "127.0.0.1",
		PortBase:       getenvInt("CODE_MIRROR_OPENCODE_PORT_BASE", 4096),
		WorkspaceRoots: workspaceRoots(),
		UpdateURL:      os.Getenv("CODE_MIRROR_AGENT_UPDATE_URL"),
		AutoUpdate:     getenvBool("CODE_MIRROR_AGENT_AUTO_UPDATE", false),
	}
}

func workspaceRoots() []string {
	value := os.Getenv("CODE_MIRROR_WORKSPACE_ROOTS")
	if value == "" {
		cwd, err := os.Getwd()
		if err != nil {
			return nil
		}
		return []string{cwd}
	}

	parts := filepath.SplitList(value)
	roots := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			continue
		}
		absolute, err := filepath.Abs(part)
		if err == nil {
			roots = append(roots, absolute)
		}
	}
	return roots
}

func getenv(key string, fallback string) string {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	return value
}

func getenvInt(key string, fallback int) int {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}

	parsed, err := strconv.Atoi(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func getenvBool(key string, fallback bool) bool {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	return value == "1" || value == "true" || value == "TRUE" || value == "yes" || value == "YES"
}
