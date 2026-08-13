//go:build linux

package agent

import (
	"bytes"
	"fmt"
	"os"
	"strings"
)

// readProcessEnv reads the environment of a live process from /proc/PID/environ,
// which the kernel exposes as NUL-separated KEY=VALUE entries. No shell is
// spawned.
func readProcessEnv(pid int) (map[string]string, error) {
	if pid <= 0 {
		return nil, fmt.Errorf("invalid pid %d", pid)
	}
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", pid))
	if err != nil {
		return nil, fmt.Errorf("read process %d environ: %w", pid, err)
	}
	env := make(map[string]string)
	for _, entry := range bytes.Split(data, []byte{0}) {
		if len(entry) == 0 {
			continue
		}
		if name, value, ok := strings.Cut(string(entry), "="); ok {
			env[name] = value
		}
	}
	return env, nil
}
