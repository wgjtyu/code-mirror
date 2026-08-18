package pibundlebuild

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func TestLookupTargetSupported(t *testing.T) {
	darwin, err := LookupTarget("darwin/arm64")
	if err != nil {
		t.Fatalf("darwin/arm64: %v", err)
	}
	if darwin.NodeExe != "node" || darwin.NodeBinRel != "bin/node" {
		t.Fatalf("darwin node paths wrong: %+v", darwin)
	}
	if darwin.NodeArchive != "tar.gz" || darwin.NPMOS != "darwin" || darwin.NPMCpu != "arm64" {
		t.Fatalf("darwin mapping wrong: %+v", darwin)
	}
	win, err := LookupTarget("windows/amd64")
	if err != nil {
		t.Fatalf("windows/amd64: %v", err)
	}
	if win.NodeExe != "node.exe" || win.NodeBinRel != "node.exe" {
		t.Fatalf("windows node paths wrong: %+v", win)
	}
	if win.NodeArchive != "zip" || win.NPMOS != "win32" || win.NPMCpu != "x64" {
		t.Fatalf("windows mapping wrong: %+v", win)
	}
}

func TestLookupTargetUnsupported(t *testing.T) {
	for _, bad := range []string{"linux/amd64", "darwin/amd64", "", "linux/arm64"} {
		if _, err := LookupTarget(bad); err == nil {
			t.Fatalf("expected error for target %q", bad)
		}
	}
}

func TestNodePins(t *testing.T) {
	darwin, _ := LookupTarget("darwin/arm64")
	if darwin.NodeSHA256() != "ef28d8fab2c0e4314522d4bb1b7173270aa3937e93b92cb7de79c112ac1fa953" {
		t.Fatalf("darwin pin wrong: %s", darwin.NodeSHA256())
	}
	if darwin.NodeURL() != "https://nodejs.org/dist/v22.23.1/node-v22.23.1-darwin-arm64.tar.gz" {
		t.Fatalf("darwin url wrong: %s", darwin.NodeURL())
	}
	win, _ := LookupTarget("windows/amd64")
	if win.NodeSHA256() != "7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29" {
		t.Fatalf("windows pin wrong: %s", win.NodeSHA256())
	}
}

func TestSanitizeEntryName(t *testing.T) {
	for _, good := range []string{"node/bin/node", "bridge/dist/main.js", "a/b/c"} {
		if err := sanitizeEntryName(good); err != nil {
			t.Fatalf("expected %q to be valid: %v", good, err)
		}
	}
	for _, bad := range []string{"", "/abs", "../up", "a/./b", "a//b", "a/", "a/../b"} {
		if err := sanitizeEntryName(bad); err == nil {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

func TestDeterministicZIP(t *testing.T) {
	mk := func() []zipEntry {
		return []zipEntry{
			{Name: "bridge/dist/main.js", Mode: 0o444, Data: []byte("// bridge\n")},
			{Name: "node/bin/node", Mode: 0o555, Data: []byte("#!/bin/node\n")},
			{Name: "node/LICENSE", Mode: 0o444, Data: []byte("license")},
		}
	}
	var buf1, buf2 bytes.Buffer
	if err := WriteDeterministicZIP(&buf1, mk()); err != nil {
		t.Fatalf("zip1: %v", err)
	}
	if err := WriteDeterministicZIP(&buf2, mk()); err != nil {
		t.Fatalf("zip2: %v", err)
	}
	if !bytes.Equal(buf1.Bytes(), buf2.Bytes()) {
		t.Fatal("deterministic zip mismatch")
	}
	// Entry order must be sorted regardless of input order.
	var buf3 bytes.Buffer
	rev := []zipEntry{mk()[2], mk()[0], mk()[1]}
	if err := WriteDeterministicZIP(&buf3, rev); err != nil {
		t.Fatalf("zip3: %v", err)
	}
	if !bytes.Equal(buf1.Bytes(), buf3.Bytes()) {
		t.Fatal("sorted-entry determinism mismatch")
	}
	sum := sha256.Sum256(buf1.Bytes())
	t.Logf("zip sha256=%s size=%d", hex.EncodeToString(sum[:]), buf1.Len())
}
