//go:build !windows

package updater

import "syscall"

// processExists reports whether the process with the given pid is alive using
// kill(pid, 0): it sends no signal but checks for existence/permission. A pid
// <= 0, a nonexistent process, or a process we cannot signal returns false.
func processExists(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, syscall.Signal(0)) == nil
}
