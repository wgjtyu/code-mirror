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
	script := filepath.Join(dir, "..", "..", "..", "..", "apps", "pi-bridge", "test", "fixtures", "fake-bridge.js")
	if _, err := os.Stat(script); err != nil {
		t.Fatalf("fake bridge script not found at %s: %v", script, err)
	}
	return script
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
