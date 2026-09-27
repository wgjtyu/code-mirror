//go:build windows

package agent

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

func platformPiShellCommand(command string) *exec.Cmd {
	return exec.Command(discoverGitBash(), "-lc", command)
}

func platformPiShellScopeIdentity() string {
	return "windows-git-bash-lc-v1"
}

func discoverGitBash() string {
	gitPath, _ := exec.LookPath("git.exe")
	bashPath, _ := exec.LookPath("bash.exe")
	for _, candidate := range gitBashCandidates(gitPath, bashPath) {
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() {
			return candidate
		}
	}
	// 不回退到 cmd.exe，确保已审批命令始终使用 Bash 语义。
	return "bash.exe"
}

func gitBashCandidates(gitPath, bashPath string) []string {
	candidates := make([]string, 0, 8)
	if gitPath != "" {
		gitDir := filepath.Dir(gitPath)
		// Git for Windows 通常把 PATH 入口放在 cmd，Bash 则位于相邻的 bin。
		candidates = append(candidates,
			filepath.Join(filepath.Dir(gitDir), "bin", "bash.exe"),
			filepath.Join(gitDir, "bash.exe"),
		)
	}
	for _, root := range []string{
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramW6432"),
		os.Getenv("ProgramFiles(x86)"),
	} {
		if root != "" {
			candidates = append(candidates, filepath.Join(root, "Git", "bin", "bash.exe"))
		}
	}
	if root := os.Getenv("LocalAppData"); root != "" {
		candidates = append(candidates, filepath.Join(root, "Programs", "Git", "bin", "bash.exe"))
	}
	if root := os.Getenv("USERPROFILE"); root != "" {
		candidates = append(candidates, filepath.Join(root, "scoop", "apps", "git", "current", "bin", "bash.exe"))
	}
	if bashPath != "" {
		candidates = append(candidates, bashPath)
	}
	return uniquePaths(candidates)
}

func configurePiToolProcess(cmd *exec.Cmd) {
	// Git for Windows 的登录脚本在未设置该变量时会切换到 HOME。
	// 显式保留 cmd.Dir，确保执行目录仍是用户批准的 canonical cwd。
	cmd.Env = append(cmd.Env, "CHERE_INVOKING=1")
}

func killPiToolProcess(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = exec.Command("taskkill", "/PID", fmt.Sprint(cmd.Process.Pid), "/T", "/F").Run()
	_ = cmd.Process.Kill()
}
