//go:build !windows

package pibridgeembed

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestEnsurePiBridgeAssetsTracksSourceAndSerializesBuilds(t *testing.T) {
	repositoryRoot, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	for _, directory := range []string{
		"scripts",
		"apps/pi-bridge/src",
		"apps/agent/internal/pibridgeembed/assets",
		"bin",
	} {
		if err := os.MkdirAll(filepath.Join(root, directory), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, script := range []string{
		"build-pi-bridge.sh",
		"ensure-pi-bridge-assets.sh",
		"pi-bridge-source-hash.sh",
		"prepare-pi-bridge-assets.sh",
	} {
		copyTestFile(t, filepath.Join(repositoryRoot, "scripts", script), filepath.Join(root, "scripts", script), 0o700)
	}
	for name, content := range map[string]string{
		"package.json":           "{}\n",
		"package-lock.json":      "{}\n",
		"pnpm-lock.yaml":         "{}\n",
		"tsconfig.json":          "{}\n",
		"THIRD_PARTY_NOTICES.md": "notices\n",
		"src/main.ts":            "first\n",
	} {
		writeTestFile(t, filepath.Join(root, "apps", "pi-bridge", name), content, 0o600)
	}
	countFile := filepath.Join(root, "pnpm-count")
	lockAttemptsFile := filepath.Join(root, "lock-attempts")
	writeTestFile(t, filepath.Join(root, "bin", "mkdir"), `#!/bin/sh
set -eu
case "$*" in
    *".prepare-lock"*) printf 'x\n' >> "$FAKE_LOCK_ATTEMPTS" ;;
esac
exec /bin/mkdir "$@"
`, 0o700)
	writeTestFile(t, filepath.Join(root, "bin", "pnpm"), `#!/bin/sh
set -eu
operation=""
prefix=""
while [ "$#" -gt 0 ]; do
    if [ "$1" = "--dir" ]; then
        prefix="$2"
        shift 2
    elif [ -z "$operation" ]; then
        operation="$1"
        shift
    else
        shift
    fi
done
printf 'x\n' >> "$FAKE_PNPM_COUNT"
if [ -n "${FAKE_PNPM_WAIT_FILE:-}" ]; then
    : > "$FAKE_PNPM_WAIT_FILE.started"
    while [ ! -f "$FAKE_PNPM_WAIT_FILE.release" ]; do
        sleep 0.01
    done
fi
if [ "$operation" = "run" ]; then
    mkdir -p "$prefix/dist"
    cp "$prefix/src/main.ts" "$prefix/dist/main.js"
fi
if [ "${FAIL_PNPM_OPERATION:-}" = "$operation" ]; then
    exit 9
fi
`, 0o700)
	if output, err := exec.Command("git", "-C", root, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("initialize fixture repository: %v: %s", err, output)
	}

	environment := piBridgeScriptTestEnvironment(root, countFile, lockAttemptsFile)
	runEnsurePiBridgeAssets(t, root, environment)
	assertPiBridgeScriptState(t, root, "first\n", 2)
	firstHash := readTestFile(t, filepath.Join(root, "apps", "agent", "internal", "pibridgeembed", "assets", ".source-hash"))

	runEnsurePiBridgeAssets(t, root, environment)
	assertPiBridgeScriptState(t, root, "first\n", 2)

	writeTestFile(t, filepath.Join(root, "apps", "pi-bridge", "src", "main.ts"), "second\n", 0o600)
	runEnsurePiBridgeAssets(t, root, environment)
	assertPiBridgeScriptState(t, root, "second\n", 4)
	secondHash := readTestFile(t, filepath.Join(root, "apps", "agent", "internal", "pibridgeembed", "assets", ".source-hash"))
	if firstHash == secondHash {
		t.Fatal("source change did not update the embedded asset marker")
	}

	writeTestFile(t, filepath.Join(root, "apps", "pi-bridge", "src", "main.ts"), "failed\n", 0o600)
	cmd := ensurePiBridgeAssetsCommand(root, append(environment, "FAIL_PNPM_OPERATION=run"))
	if output, err := cmd.CombinedOutput(); err == nil {
		t.Fatalf("failed bridge build succeeded: %s", output)
	}
	assertPiBridgeScriptState(t, root, "second\n", 6)
	if got := readTestFile(t, filepath.Join(root, "apps", "agent", "internal", "pibridgeembed", "assets", ".source-hash")); got != secondHash {
		t.Fatal("failed bridge build published a new marker")
	}

	writeTestFile(t, filepath.Join(root, "apps", "pi-bridge", "src", "main.ts"), "concurrent\n", 0o600)
	waitFile := filepath.Join(root, "pnpm-wait")
	writeTestFile(t, lockAttemptsFile, "", 0o600)
	concurrentEnvironment := append(environment, "FAKE_PNPM_WAIT_FILE="+waitFile)
	first := ensurePiBridgeAssetsCommand(root, concurrentEnvironment, "--rebuild")
	second := ensurePiBridgeAssetsCommand(root, concurrentEnvironment)
	var firstOutput, secondOutput bytes.Buffer
	first.Stdout, first.Stderr = &firstOutput, &firstOutput
	second.Stdout, second.Stderr = &secondOutput, &secondOutput
	if err := first.Start(); err != nil {
		t.Fatal(err)
	}
	waitForTestFile(t, waitFile+".started")
	waitForTestLineCount(t, lockAttemptsFile, 1)
	if err := second.Start(); err != nil {
		t.Fatal(err)
	}
	waitForTestLineCount(t, lockAttemptsFile, 2)
	writeTestFile(t, waitFile+".release", "release\n", 0o600)
	if err := first.Wait(); err != nil {
		t.Fatalf("first concurrent ensure: %v: %s", err, firstOutput.String())
	}
	if err := second.Wait(); err != nil {
		t.Fatalf("second concurrent ensure: %v: %s", err, secondOutput.String())
	}
	assertPiBridgeScriptState(t, root, "concurrent\n", 8)
}

func piBridgeScriptTestEnvironment(root, countFile, lockAttemptsFile string) []string {
	environment := make([]string, 0, len(os.Environ())+3)
	for _, item := range os.Environ() {
		if !strings.HasPrefix(item, "PATH=") && !strings.HasPrefix(item, "FAKE_LOCK_ATTEMPTS=") && !strings.HasPrefix(item, "FAKE_PNPM_COUNT=") && !strings.HasPrefix(item, "FAIL_PNPM_OPERATION=") && !strings.HasPrefix(item, "FAKE_PNPM_WAIT_FILE=") {
			environment = append(environment, item)
		}
	}
	return append(environment, "PATH="+filepath.Join(root, "bin")+string(os.PathListSeparator)+os.Getenv("PATH"), "FAKE_LOCK_ATTEMPTS="+lockAttemptsFile, "FAKE_PNPM_COUNT="+countFile)
}

func ensurePiBridgeAssetsCommand(root string, environment []string, arguments ...string) *exec.Cmd {
	commandArguments := append([]string{filepath.Join(root, "scripts", "ensure-pi-bridge-assets.sh"), root}, arguments...)
	cmd := exec.Command("bash", commandArguments...)
	cmd.Env = environment
	return cmd
}

func waitForTestFile(t *testing.T, path string) {
	t.Helper()
	for attempt := 0; attempt < 500; attempt++ {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", path)
}

func waitForTestLineCount(t *testing.T, path string, expected int) {
	t.Helper()
	for attempt := 0; attempt < 500; attempt++ {
		data, err := os.ReadFile(path)
		if err == nil && strings.Count(string(data), "\n") >= expected {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d lines in %s", expected, path)
}

func runEnsurePiBridgeAssets(t *testing.T, root string, environment []string) {
	t.Helper()
	if output, err := ensurePiBridgeAssetsCommand(root, environment).CombinedOutput(); err != nil {
		t.Fatalf("ensure Pi bridge assets: %v: %s", err, output)
	}
}

func assertPiBridgeScriptState(t *testing.T, root, expectedAsset string, expectedPNPMCalls int) {
	t.Helper()
	asset := readTestFile(t, filepath.Join(root, "apps", "agent", "internal", "pibridgeembed", "assets", "main.js"))
	if asset != expectedAsset {
		t.Fatalf("embedded asset = %q, want %q", asset, expectedAsset)
	}
	if got := readTestFile(t, filepath.Join(root, "apps", "agent", "internal", "pibridgeembed", "assets", "package-lock.json")); got != "{}\n" {
		t.Fatalf("embedded npm lockfile = %q", got)
	}
	count := strings.Count(readTestFile(t, filepath.Join(root, "pnpm-count")), "\n")
	if count != expectedPNPMCalls {
		t.Fatalf("pnpm calls = %d, want %d", count, expectedPNPMCalls)
	}
}

func copyTestFile(t *testing.T, source, target string, mode os.FileMode) {
	t.Helper()
	data, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, data, mode); err != nil {
		t.Fatal(err)
	}
}

func writeTestFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func readTestFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}
