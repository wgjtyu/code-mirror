//go:build !windows

package agent

import (
	"os/exec"
	"syscall"
)

func platformPiShellCommand(command string) *exec.Cmd {
	return exec.Command("/bin/sh", "-c", command)
}

func configurePiToolProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killPiToolProcess(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Process.Kill()
	}
}
