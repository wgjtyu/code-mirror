package agent

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
)

const ownershipEnvVar = "CODE_MIRROR_SERVE_OWNERSHIP_TOKEN"

// processEnvReader reads the environment of a live process by PID without
// spawning a shell. Implementations are provided per-platform; tests inject a
// fake via the Pi runtime environment reader.
type processEnvReader func(pid int) (map[string]string, error)

// restoredProcess tracks a serve that was restored from persistence. The token
// proves the agent launched the PID before we kill or replace it.
type restoredProcess struct {
	PID   int
	Token string
}

func generateOwnershipToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate ownership token: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

func envWithOwnershipToken(env []string, token string) []string {
	prefix := ownershipEnvVar + "="
	filtered := make([]string, 0, len(env)+1)
	for _, e := range env {
		if strings.HasPrefix(e, prefix) {
			continue
		}
		filtered = append(filtered, e)
	}
	return append(filtered, prefix+token)
}
