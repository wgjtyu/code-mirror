package pibridgeembed

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestEmbeddedBridgeUsesSecondBasedShellTimeouts(t *testing.T) {
	files, err := embeddedFiles()
	if err != nil {
		t.Fatal(err)
	}
	main := files[bridgeMain]
	// esbuild prints 1000 as 1e3, so accept either spelling of the constant.
	for _, required := range []*regexp.Regexp{
		regexp.MustCompile(`MILLISECONDS_PER_SECOND = (?:1000|1e3);`),
		regexp.MustCompile(`timeout: DEFAULT_BASH_TIMEOUT_SECONDS \* MILLISECONDS_PER_SECOND`),
		regexp.MustCompile(`const timeoutMilliseconds = value\.timeout \* MILLISECONDS_PER_SECOND;`),
		regexp.MustCompile(`input\.timeout = timeoutMilliseconds;`),
		regexp.MustCompile(`["']tool_timed_out["']`),
	} {
		if !required.Match(main) {
			t.Fatalf("embedded Pi bridge is stale: missing %q", required)
		}
	}
	if bytes.Contains(main, []byte("input.timeout = value.timeout;")) {
		t.Fatal("embedded Pi bridge still forwards SDK timeout seconds as milliseconds")
	}
}

func TestEmbeddedBridgeMatchesCurrentSource(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("bridge source hash helper requires Bash")
	}
	root, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	expected, err := exec.Command("bash", filepath.Join(root, "scripts", "pi-bridge-source-hash.sh"), root).Output()
	if err != nil {
		t.Fatalf("hash Pi bridge source: %v", err)
	}
	actual, err := os.ReadFile(filepath.Join("assets", ".source-hash"))
	if err != nil {
		t.Fatalf("read embedded Pi bridge source hash: %v", err)
	}
	if !bytes.Equal(bytes.TrimSpace(actual), bytes.TrimSpace(expected)) {
		t.Fatal("embedded Pi bridge was not built from the current source")
	}
	dist, err := os.ReadFile(filepath.Join(root, "apps", "pi-bridge", "dist", "main.js"))
	if err != nil {
		t.Fatalf("read built Pi bridge: %v", err)
	}
	files, err := embeddedFiles()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(files[bridgeMain], dist) {
		t.Fatal("embedded Pi bridge differs from the built bridge")
	}
}

func TestMaterializeObservesSuccessAndCacheHit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell npm fixture is Unix-only")
	}
	home := t.TempDir()
	bin := t.TempDir()
	arguments := filepath.Join(t.TempDir(), "npm-arguments")
	writeExecutable(t, filepath.Join(bin, "npm"), "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$FAKE_NPM_ARGUMENTS\"\n")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(home, "cache"))
	t.Setenv("PATH", bin)
	t.Setenv("FAKE_NPM_ARGUMENTS", arguments)

	var first []Observation
	if _, err := materialize(t.Context(), "node", testEmbeddedFiles(), func(observation Observation) { first = append(first, observation) }); err != nil {
		t.Fatalf("first materialize: %v", err)
	}
	if len(first) != 2 || first[0].Outcome != OutcomeStarted || first[1].Outcome != OutcomeSucceeded || first[1].CacheHit || first[1].BridgeVersion == "" {
		t.Fatalf("first observations = %#v", first)
	}
	commandArguments, err := os.ReadFile(arguments)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := strings.TrimSpace(string(commandArguments)), "ci --omit=dev --ignore-scripts"; got != want {
		t.Fatalf("npm arguments = %q, want %q", got, want)
	}

	var second []Observation
	if _, err := materialize(t.Context(), "node", testEmbeddedFiles(), func(observation Observation) { second = append(second, observation) }); err != nil {
		t.Fatalf("cached materialize: %v", err)
	}
	if len(second) != 2 || second[0].Outcome != OutcomeStarted || second[1].Outcome != OutcomeCacheHit || !second[1].CacheHit || second[1].BridgeVersion != first[1].BridgeVersion {
		t.Fatalf("cached observations = %#v", second)
	}
}

func TestMaterializeFailureCategoriesDoNotContainProcessOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell npm fixture is Unix-only")
	}
	const sensitive = "SENSITIVE_NPM_OUTPUT"

	t.Run("npm not found", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_CACHE_HOME", filepath.Join(home, "cache"))
		t.Setenv("PATH", t.TempDir())
		terminal := materializeTerminal(t)
		if terminal.Category != CategoryNPMNotFound || terminal.Outcome != OutcomeFailed {
			t.Fatalf("terminal observation = %#v", terminal)
		}
	})

	t.Run("npm install failed", func(t *testing.T) {
		home := t.TempDir()
		bin := t.TempDir()
		writeExecutable(t, filepath.Join(bin, "npm"), "#!/bin/sh\nprintf '"+sensitive+"' >&2\nexit 7\n")
		t.Setenv("HOME", home)
		t.Setenv("XDG_CACHE_HOME", filepath.Join(home, "cache"))
		t.Setenv("PATH", bin)
		readStderr, writeStderr, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		previousStderr := os.Stderr
		os.Stderr = writeStderr
		defer func() { os.Stderr = previousStderr }()
		terminal := materializeTerminal(t)
		os.Stderr = previousStderr
		if err := writeStderr.Close(); err != nil {
			t.Fatal(err)
		}
		localOutput, err := io.ReadAll(readStderr)
		if err != nil {
			t.Fatal(err)
		}
		if err := readStderr.Close(); err != nil {
			t.Fatal(err)
		}
		if terminal.Category != CategoryNPMInstallFailed || terminal.Outcome != OutcomeFailed {
			t.Fatalf("terminal observation = %#v", terminal)
		}
		if strings.Contains(fmt.Sprintf("%#v", terminal), sensitive) {
			t.Fatal("npm output appeared in observation")
		}
		if !strings.Contains(string(localOutput), sensitive) {
			t.Fatal("npm output was not preserved on local stderr")
		}
	})

	t.Run("cache io", func(t *testing.T) {
		blocked := filepath.Join(t.TempDir(), "blocked")
		if err := os.WriteFile(blocked, []byte("file"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("HOME", blocked)
		t.Setenv("XDG_CACHE_HOME", blocked)
		terminal := materializeTerminal(t)
		if terminal.Category != CategoryCacheIO || terminal.Outcome != OutcomeFailed {
			t.Fatalf("terminal observation = %#v", terminal)
		}
	})

	t.Run("canceled", func(t *testing.T) {
		home := t.TempDir()
		bin := t.TempDir()
		writeExecutable(t, filepath.Join(bin, "npm"), "#!/bin/sh\nexit 0\n")
		t.Setenv("HOME", home)
		t.Setenv("XDG_CACHE_HOME", filepath.Join(home, "cache"))
		t.Setenv("PATH", bin)
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		var observations []Observation
		if _, err := materialize(ctx, "node", testEmbeddedFiles(), func(observation Observation) { observations = append(observations, observation) }); err == nil {
			t.Fatal("expected canceled materialize failure")
		}
		terminal := observations[len(observations)-1]
		if terminal.Category != CategoryCanceled || terminal.Outcome != OutcomeCanceled {
			t.Fatalf("terminal observation = %#v", terminal)
		}
	})
}

func TestClassifyNPMFailure(t *testing.T) {
	for name, test := range map[string]struct {
		output   string
		category string
	}{
		"dns":        {"npm ERR! code ENOTFOUND", CategoryNPMDNS},
		"tls":        {"self signed certificate in certificate chain", CategoryNPMTLS},
		"auth":       {"npm ERR! code E401 Unauthorized", CategoryNPMAuth},
		"permission": {"npm ERR! code EPERM operation not permitted", CategoryPermission},
		"integrity":  {"npm ERR! code EINTEGRITY", CategoryPackageIntegrity},
		"unknown":    {"npm failed without a known signature", CategoryNPMInstallFailed},
	} {
		t.Run(name, func(t *testing.T) {
			if got := classifyNPMFailure(test.output); got != test.category {
				t.Fatalf("classifyNPMFailure() = %q, want %q", got, test.category)
			}
		})
	}
}

func TestNPMCandidatesPreferManagedNodeDirectoryOnWindows(t *testing.T) {
	node := filepath.Join(`C:\Users\test\AppData\Local\pi-node\current`, "node.exe")
	got := npmCandidates(node, "windows")
	want := []string{
		filepath.Join(filepath.Dir(node), "npm.cmd"),
		"npm.cmd",
		"npm",
	}
	if fmt.Sprintf("%q", got) != fmt.Sprintf("%q", want) {
		t.Fatalf("npmCandidates() = %q, want %q", got, want)
	}
}

func testEmbeddedFiles() map[string][]byte {
	return map[string][]byte{
		bridgeMain:  []byte("main"),
		packageJSON: []byte("package"),
		packageLock: []byte("lock"),
		notices:     []byte("notices"),
	}
}

func materializeTerminal(t *testing.T) Observation {
	t.Helper()
	var observations []Observation
	_, err := materialize(t.Context(), "node", testEmbeddedFiles(), func(observation Observation) { observations = append(observations, observation) })
	if err == nil {
		t.Fatal("expected materialize failure")
	}
	if len(observations) != 2 || observations[0].Outcome != OutcomeStarted {
		t.Fatalf("observations = %#v", observations)
	}
	return observations[1]
}

func writeExecutable(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
}

func TestPruneCacheKeepsNewestVersions(t *testing.T) {
	root := t.TempDir()
	names := []string{
		"0000000000000001",
		"0000000000000002",
		"0000000000000003",
		"0000000000000004",
		"0000000000000005",
	}
	for index, name := range names {
		writeVersionDir(t, root, name, time.Unix(int64(index+1), 0))
	}

	if err := pruneCache(root, 3, ""); err != nil {
		t.Fatalf("pruneCache: %v", err)
	}
	for _, name := range names[:2] {
		assertMissing(t, filepath.Join(root, name))
	}
	for _, name := range names[2:] {
		assertDirectory(t, filepath.Join(root, name))
	}
}

func TestPruneCacheAlwaysKeepsEmbeddedVersion(t *testing.T) {
	root := t.TempDir()
	for index, name := range []string{
		"0000000000000001",
		"0000000000000002",
		"0000000000000003",
		"0000000000000004",
		"0000000000000005",
	} {
		writeVersionDir(t, root, name, time.Unix(int64(index+1), 0))
	}

	// 模拟降级：当前嵌入版本比最新的三个版本都旧。
	if err := pruneCache(root, 3, "0000000000000001"); err != nil {
		t.Fatalf("pruneCache: %v", err)
	}
	assertDirectory(t, filepath.Join(root, "0000000000000001"))
	assertMissing(t, filepath.Join(root, "0000000000000002"))
	for _, name := range []string{"0000000000000003", "0000000000000004", "0000000000000005"} {
		assertDirectory(t, filepath.Join(root, name))
	}
}

func TestPruneCacheLeavesUnknownEntries(t *testing.T) {
	root := t.TempDir()
	for index, name := range []string{"0000000000000001", "0000000000000002"} {
		writeVersionDir(t, root, name, time.Unix(int64(index+1), 0))
	}
	unknownDir := filepath.Join(root, "not-a-bridge-version")
	if err := os.Mkdir(unknownDir, 0o700); err != nil {
		t.Fatal(err)
	}
	unknownFile := filepath.Join(root, "notes.txt")
	if err := os.WriteFile(unknownFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := pruneCache(root, 1, ""); err != nil {
		t.Fatalf("pruneCache: %v", err)
	}
	assertMissing(t, filepath.Join(root, "0000000000000001"))
	assertDirectory(t, filepath.Join(root, "0000000000000002"))
	assertDirectory(t, unknownDir)
	if _, err := os.Stat(unknownFile); err != nil {
		t.Fatalf("unknown file was removed: %v", err)
	}
}

func TestPruneCacheToleratesMissingRoot(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing")
	if err := pruneCache(missing, 3, ""); err != nil {
		t.Fatalf("pruneCache on missing root: %v", err)
	}
}

func writeVersionDir(t *testing.T, root, name string, modified time.Time) {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Join(path, "node_modules"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "node_modules", "marker"), []byte(name), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, modified, modified); err != nil {
		t.Fatal(err)
	}
}

func assertDirectory(t *testing.T, path string) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("expected directory %s: %v", path, err)
	}
	if !info.IsDir() {
		t.Fatalf("expected directory %s, got a file", path)
	}
}

func assertMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("expected %s to be removed, stat error = %v", path, err)
	}
}
