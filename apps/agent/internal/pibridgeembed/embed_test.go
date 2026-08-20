package pibridgeembed

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestMaterializeObservesSuccessAndCacheHit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell npm fixture is Unix-only")
	}
	home := t.TempDir()
	bin := t.TempDir()
	writeExecutable(t, filepath.Join(bin, "npm"), "#!/bin/sh\nexit 0\n")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(home, "cache"))
	t.Setenv("PATH", bin)

	var first []Observation
	if _, err := materialize(t.Context(), "node", testEmbeddedFiles(), func(observation Observation) { first = append(first, observation) }); err != nil {
		t.Fatalf("first materialize: %v", err)
	}
	if len(first) != 2 || first[0].Outcome != OutcomeStarted || first[1].Outcome != OutcomeSucceeded || first[1].CacheHit || first[1].BridgeVersion == "" {
		t.Fatalf("first observations = %#v", first)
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
