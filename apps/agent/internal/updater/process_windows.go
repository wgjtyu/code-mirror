//go:build windows

package updater

import (
	"golang.org/x/sys/windows"
)

// processExists reports whether the process with the given pid is alive. It
// opens the process with SYNCHRONIZE access and waits on the handle with a
// zero timeout: WAIT_TIMEOUT means the process is still running, WAIT_OBJECT_0
// means it has exited. A pid <= 0, or a PID the system reports as invalid
// (ERROR_INVALID_PARAMETER), is treated as not existing. Access denied is
// treated conservatively as alive (we cannot observe it, so assume running).
func processExists(pid int) bool {
	if pid <= 0 {
		return false
	}
	const da = uint32(windows.SYNCHRONIZE)
	handle, err := windows.OpenProcess(da, false, uint32(pid))
	if err != nil {
		// ERROR_INVALID_PARAMETER (87) means the PID does not exist.
		if errno, ok := err.(windows.Errno); ok && errno == windows.ERROR_INVALID_PARAMETER {
			return false
		}
		// Any other failure (e.g. access denied) is treated conservatively as
		// alive to avoid racing the replacement against an unobservable process.
		return true
	}
	defer windows.CloseHandle(handle)
	event, werr := windows.WaitForSingleObject(handle, 0)
	if werr != nil {
		return true
	}
	// WaitForSingleObject with a zero-millisecond timeout returns
	// WAIT_OBJECT_0 (0) if the process has already exited, or WAIT_TIMEOUT
	// (258) if it is still running.
	const waitTimeout = 258
	return event == waitTimeout
}
