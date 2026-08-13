//go:build darwin

package agent

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"strings"

	"golang.org/x/sys/unix"
)

// readProcessEnv reads the environment of a live process via the
// KERN_PROCARGS2 sysctl, which returns the process arguments and environment as
// a block of NUL-separated strings. No shell is spawned.
func readProcessEnv(pid int) (map[string]string, error) {
	if pid <= 0 {
		return nil, fmt.Errorf("invalid pid %d", pid)
	}
	buf, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return nil, fmt.Errorf("read process %d args: %w", pid, err)
	}
	env, err := parseKernProcArgs2Env(buf)
	if err != nil {
		return nil, err
	}
	return env, nil
}

// parseKernProcArgs2Env extracts the NUL-separated environment block from the
// KERN_PROCARGS2 buffer layout: a int32 argc, followed by the executable path
// (NUL-terminated, padded), followed by NUL-separated argv then environ strings.
func parseKernProcArgs2Env(buf []byte) (map[string]string, error) {
	if len(buf) < 4 {
		return nil, fmt.Errorf("kern.procargs2 buffer too short")
	}
	argc := binary.LittleEndian.Uint32(buf[:4])
	rest := buf[4:]
	// Skip the executable path: first NUL-terminated string.
	if i := bytes.IndexByte(rest, 0); i >= 0 {
		rest = rest[i+1:]
	}
	// The kernel pads with NUL bytes between the executable path and argv[0].
	// Skip all padding NULs so the next loop starts at argv[0] rather than
	// consuming empty strings as arguments.
	for len(rest) > 0 && rest[0] == 0 {
		rest = rest[1:]
	}
	// Skip argc argument strings.
	for i := uint32(0); i < argc; i++ {
		if len(rest) == 0 {
			break
		}
		if idx := bytes.IndexByte(rest, 0); idx >= 0 {
			rest = rest[idx+1:]
		} else {
			break
		}
	}
	env := make(map[string]string)
	for _, entry := range bytes.Split(rest, []byte{0}) {
		if len(entry) == 0 {
			continue
		}
		s := string(entry)
		if name, value, ok := strings.Cut(s, "="); ok {
			env[name] = value
		}
	}
	return env, nil
}
