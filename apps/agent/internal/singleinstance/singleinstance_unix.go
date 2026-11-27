//go:build !windows

// Package singleinstance prevents two Agent processes from running at the same
// time. Two instances fight over the device tunnel and make sessions appear and
// disappear, so the second process exits with a clear message instead.
package singleinstance

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// ErrAlreadyRunning reports that another Agent process holds the lock.
var ErrAlreadyRunning = errors.New("another agent instance is already running")

// LockTarget returns the lock file path and ensures its directory exists.
func LockTarget() (string, error) {
	dir, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	dir = filepath.Join(dir, "code-mirror-agent")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return filepath.Join(dir, "agent.lock"), nil
}

// Acquire takes an exclusive non-blocking lock. The returned release function
// is safe to call once.
func Acquire(path string) (func(), error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = file.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, ErrAlreadyRunning
		}
		return nil, err
	}
	return func() {
		_ = unix.Flock(int(file.Fd()), unix.LOCK_UN)
		_ = file.Close()
	}, nil
}
