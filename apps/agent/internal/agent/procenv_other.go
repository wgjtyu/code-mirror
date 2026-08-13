//go:build !darwin && !linux && !windows

package agent

import "fmt"

// readProcessEnv is unsupported on this platform; ownership verification cannot
// read a process's environment here. Callers treat the error as "unverifiable"
// and fail closed.
func readProcessEnv(pid int) (map[string]string, error) {
	return nil, fmt.Errorf("process env reading is not supported on this platform")
}
