package pibridgeembed

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

//go:embed assets/*
var assets embed.FS

const (
	bridgeMain  = "assets/main.js"
	packageJSON = "assets/package.json"
	packageLock = "assets/package-lock.json"
	notices     = "assets/THIRD_PARTY_NOTICES.md"
)

// Materialize writes the embedded bridge into a versioned cache directory and
// installs its pinned Pi SDK dependencies there. The package directory is the
// module root so Node's normal module resolution finds node_modules.
func Materialize(ctx context.Context, nodePath string) (string, error) {
	data, err := embeddedFiles()
	if err != nil {
		return "", err
	}
	hash := sha256.New()
	for _, name := range []string{bridgeMain, packageJSON, packageLock, notices} {
		_, _ = hash.Write(data[name])
	}
	version := hex.EncodeToString(hash.Sum(nil))[:16]
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", fmt.Errorf("locate Pi bridge cache: %w", err)
	}
	root := filepath.Join(cache, "code-mirror-agent", "pi-bridge", version)
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", fmt.Errorf("create Pi bridge cache: %w", err)
	}
	for _, name := range []string{bridgeMain, packageJSON, packageLock, notices} {
		target := filepath.Join(root, filepath.Base(name))
		if err := os.WriteFile(target, data[name], 0o600); err != nil {
			return "", fmt.Errorf("write Pi bridge asset %s: %w", name, err)
		}
	}
	marker := filepath.Join(root, ".npm-install-complete")
	if _, err := os.Stat(marker); err == nil {
		return filepath.Join(root, "main.js"), nil
	}
	npm, err := npmPath()
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, npm, "ci", "--omit=dev", "--ignore-scripts")
	cmd.Dir = root
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("install Pi SDK dependencies with npm: %w", err)
	}
	if err := os.WriteFile(marker, []byte(version+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("mark Pi SDK installation: %w", err)
	}
	return filepath.Join(root, "main.js"), nil
}

func embeddedFiles() (map[string][]byte, error) {
	result := make(map[string][]byte, 4)
	for _, name := range []string{bridgeMain, packageJSON, packageLock, notices} {
		data, err := fs.ReadFile(assets, name)
		if err != nil {
			return nil, fmt.Errorf("embedded Pi bridge asset %s is unavailable; rebuild the Agent with pi-bridge assets: %w", name, err)
		}
		result[name] = data
	}
	return result, nil
}

func npmPath() (string, error) {
	names := []string{"npm"}
	if runtime.GOOS == "windows" {
		names = append([]string{"npm.cmd"}, names...)
	}
	for _, name := range names {
		if path, err := exec.LookPath(name); err == nil {
			return path, nil
		}
	}
	return "", fmt.Errorf("npm was not found; install npm with Node.js before using Pi")
}
