package agent

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const piMinimumNodeVersion = 22<<16 | 19<<8

type piRuntimePaths struct {
	node   string
	bridge string
}

func discoverPiRuntime() (piRuntimePaths, error) {
	node, err := discoverNode()
	if err != nil {
		return piRuntimePaths{}, err
	}
	bridge, err := discoverPiBridge()
	if err != nil {
		return piRuntimePaths{}, err
	}
	return piRuntimePaths{node: node, bridge: bridge}, nil
}

func discoverNode() (string, error) {
	candidates := []string{}
	if path, err := exec.LookPath("node"); err == nil {
		candidates = append(candidates, path)
	}
	if runtime.GOOS == "darwin" {
		candidates = append(candidates, "/opt/homebrew/bin/node", "/usr/local/bin/node")
	} else if runtime.GOOS == "windows" {
		candidates = append(candidates,
			filepath.Join(os.Getenv("ProgramFiles"), "nodejs", "node.exe"),
			filepath.Join(os.Getenv("LocalAppData"), "Programs", "nodejs", "node.exe"),
		)
	}
	for _, candidate := range uniquePaths(candidates) {
		if version, ok := nodeVersion(candidate); ok && version >= piMinimumNodeVersion {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("Node.js 22.19 or newer was not found")
}

func nodeVersion(path string) (int, bool) {
	out, err := exec.Command(path, "--version").Output()
	if err != nil {
		return 0, false
	}
	version := strings.TrimSpace(strings.TrimPrefix(string(out), "v"))
	parts := strings.Split(version, ".")
	if len(parts) < 2 {
		return 0, false
	}
	major, err1 := strconv.Atoi(parts[0])
	minor, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil {
		return 0, false
	}
	return major<<16 | minor<<8, true
}

func discoverPiBridge() (string, error) {
	var candidates []string
	if executable, err := os.Executable(); err == nil {
		dir := filepath.Dir(executable)
		candidates = append(candidates,
			filepath.Join(dir, "pi-bridge", "dist", "main.js"),
			filepath.Join(dir, "..", "Resources", "pi-bridge", "dist", "main.js"),
			filepath.Join(dir, "..", "Resources", "pi-bridge", "main.js"),
		)
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates, filepath.Join(cwd, "apps", "pi-bridge", "dist", "main.js"))
	}
	for _, candidate := range uniquePaths(candidates) {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("Code Mirror pi-bridge was not found")
}

func uniquePaths(paths []string) []string {
	seen := make(map[string]struct{}, len(paths))
	result := make([]string, 0, len(paths))
	for _, path := range paths {
		if path == "" {
			continue
		}
		absolute, err := filepath.Abs(path)
		if err != nil {
			continue
		}
		if _, ok := seen[absolute]; ok {
			continue
		}
		seen[absolute] = struct{}{}
		result = append(result, absolute)
	}
	return result
}

// CleanupLegacyPiRuntime removes the cache created by older releases that
// embedded Node and the Pi SDK. It is intentionally limited to the exact
// code-mirror-agent/runtime/pi path.
func CleanupLegacyPiRuntime() error {
	cache, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	legacy := filepath.Join(cache, "code-mirror-agent", "runtime", "pi")
	if filepath.Base(legacy) != "pi" || filepath.Base(filepath.Dir(legacy)) != "runtime" {
		return fmt.Errorf("refusing unsafe legacy Pi runtime path %q", legacy)
	}
	return os.RemoveAll(legacy)
}
