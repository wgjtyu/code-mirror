//go:build windows

package agent

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestGitBashCandidatesPreferSelectedGitInstallation(t *testing.T) {
	root := t.TempDir()
	gitPath := filepath.Join(root, "cmd", "git.exe")
	directBash := filepath.Join(t.TempDir(), "bash.exe")
	t.Setenv("ProgramFiles", filepath.Join(root, "program-files"))
	t.Setenv("ProgramW6432", "")
	t.Setenv("ProgramFiles(x86)", "")
	t.Setenv("LocalAppData", "")
	t.Setenv("USERPROFILE", "")

	got := gitBashCandidates(gitPath, directBash)
	want := []string{
		filepath.Join(root, "bin", "bash.exe"),
		filepath.Join(root, "cmd", "bash.exe"),
		filepath.Join(root, "program-files", "Git", "bin", "bash.exe"),
		directBash,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("gitBashCandidates() = %q, want %q", got, want)
	}
}

func TestPlatformPiShellCommandUsesGitBash(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	bashPath := filepath.Join(bin, "bash.exe")
	if err := os.WriteFile(bashPath, []byte("test"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	t.Setenv("ProgramFiles", "")
	t.Setenv("ProgramW6432", "")
	t.Setenv("ProgramFiles(x86)", "")
	t.Setenv("LocalAppData", "")
	t.Setenv("USERPROFILE", "")

	command := `printf '%s\n' "hello world"`
	cmd := platformPiShellCommand(command)
	want := []string{bashPath, "-lc", command}
	if !reflect.DeepEqual(cmd.Args, want) {
		t.Fatalf("command args = %q, want %q", cmd.Args, want)
	}
	cmd.Env = []string{"PATH=test"}
	configurePiToolProcess(cmd)
	if !reflect.DeepEqual(cmd.Env, []string{"PATH=test", "CHERE_INVOKING=1"}) {
		t.Fatalf("command env = %q", cmd.Env)
	}
}

func TestPlatformPiShellCommandPreservesWorkingDirectory(t *testing.T) {
	bashPath := discoverGitBash()
	if _, err := exec.LookPath(bashPath); err != nil {
		t.Skip("Git Bash is not installed")
	}
	root := t.TempDir()
	cmd := platformPiShellCommand("cygpath -aw .")
	cmd.Dir = root
	cmd.Env = piShellEnvironment()
	configurePiToolProcess(cmd)
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("run Git Bash: %v", err)
	}
	got := filepath.Clean(strings.TrimSpace(string(output)))
	if !strings.EqualFold(got, filepath.Clean(root)) {
		t.Fatalf("Git Bash cwd = %q, want %q", got, root)
	}
}
