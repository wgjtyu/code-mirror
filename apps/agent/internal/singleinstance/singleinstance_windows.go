//go:build windows

package singleinstance

import (
	"errors"

	"golang.org/x/sys/windows"
)

// ErrAlreadyRunning reports that another Agent process holds the lock.
var ErrAlreadyRunning = errors.New("another agent instance is already running")

// LockTarget returns the per-session mutex name.
func LockTarget() (string, error) {
	return `Local\CodeMirrorAgent`, nil
}

// Acquire creates the named mutex. A second process gets ErrAlreadyRunning.
func Acquire(name string) (func(), error) {
	handle, err := windows.CreateMutex(nil, false, windows.StringToUTF16Ptr(name))
	if err != nil {
		return nil, err
	}
	if windows.GetLastError() == windows.ERROR_ALREADY_EXISTS {
		_ = windows.CloseHandle(handle)
		return nil, ErrAlreadyRunning
	}
	return func() {
		_ = windows.ReleaseMutex(handle)
		_ = windows.CloseHandle(handle)
	}, nil
}
