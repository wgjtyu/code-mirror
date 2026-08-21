//go:build windows

package agent

import (
	"fmt"
	"os"
	"os/exec"
)

func platformPiShellCommand(command string) *exec.Cmd {
	shell := os.Getenv("ComSpec")
	if shell == "" {
		shell = "cmd.exe"
	}
	return exec.Command(shell, "/D", "/S", "/C", command)
}

func configurePiToolProcess(cmd *exec.Cmd) {}

func killPiToolProcess(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = exec.Command("taskkill", "/PID", fmt.Sprint(cmd.Process.Pid), "/T", "/F").Run()
	_ = cmd.Process.Kill()
}
