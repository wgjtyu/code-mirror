package pibundle

import (
	"errors"
	"os"
)

// isExistError reports whether err indicates that a target path already exists
// (used to detect a concurrent extraction winner after os.Rename).
func isExistError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrExist) {
		return true
	}
	// os.Rename surfaces a *os.LinkError whose Err is the underlying errno.
	var le *os.LinkError
	if errors.As(err, &le) {
		return errors.Is(le.Err, os.ErrExist)
	}
	return false
}
