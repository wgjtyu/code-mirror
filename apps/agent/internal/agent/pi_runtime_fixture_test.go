package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func piFakeBridgeScript(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("caller info unavailable")
	}
	dir := filepath.Dir(file)
	// Try the standard checkout layout first, then fall back to the worktree
	// layout where the agent and pi-bridge live under the same root.
	candidates := []string{
		filepath.Join(dir, "..", "..", "..", "..", "apps", "pi-bridge", "test", "fixtures", "fake-bridge.js"),
		filepath.Join(dir, "..", "..", "..", "..", "..", "pi-bridge", "test", "fixtures", "fake-bridge.js"),
	}
	for _, candidate := range candidates {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	t.Fatalf("fake bridge script not found; tried %v", candidates)
	return ""
}

func writeFile(path string, content string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), 0o644)
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
