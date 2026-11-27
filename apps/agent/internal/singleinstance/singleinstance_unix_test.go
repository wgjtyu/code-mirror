//go:build !windows

package singleinstance

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestAcquireExcludesSecondProcess(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.lock")
	release, err := Acquire(path)
	if err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	if _, err := Acquire(path); !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("second acquire error = %v", err)
	}
	release()
	secondRelease, err := Acquire(path)
	if err != nil {
		t.Fatalf("acquire after release: %v", err)
	}
	secondRelease()
}
