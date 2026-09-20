package pibridgeembed

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

type Observation struct {
	Outcome       string
	BridgeVersion string
	Duration      time.Duration
	CacheHit      bool
	Category      string
}

type Observer func(Observation)

const (
	OutcomeStarted   = "started"
	OutcomeCacheHit  = "cache_hit"
	OutcomeSucceeded = "succeeded"
	OutcomeFailed    = "failed"
	OutcomeCanceled  = "canceled"

	CategoryCacheIO           = "cache_io"
	CategoryEmbeddedAssets    = "embedded_assets_unavailable"
	CategoryPNPMNotFound      = "pnpm_not_found"
	CategoryPNPMInstallFailed = "pnpm_install_failed"
	CategoryPNPMDNS           = "pnpm_dns"
	CategoryPNPMTLS           = "pnpm_tls"
	CategoryPNPMAuth          = "pnpm_auth"
	CategoryPermission        = "permission"
	CategoryPackageIntegrity  = "package_integrity"
	CategoryCanceled          = "canceled"
)

//go:embed assets/main.js assets/package.json assets/pnpm-lock.yaml assets/THIRD_PARTY_NOTICES.md
var assets embed.FS

const (
	bridgeMain  = "assets/main.js"
	packageJSON = "assets/package.json"
	packageLock = "assets/pnpm-lock.yaml"
	notices     = "assets/THIRD_PARTY_NOTICES.md"
)

// Materialize writes the embedded bridge into a versioned cache directory and
// installs its pinned Pi SDK dependencies there. The package directory is the
// module root so Node's normal module resolution finds node_modules.
func Materialize(ctx context.Context, nodePath string) (string, error) {
	return MaterializeWithObserver(ctx, nodePath, nil)
}

// MaterializeWithObserver preserves Materialize behavior while reporting only
// bounded lifecycle metadata. It never exposes commands, paths, or process
// output to the observer.
func MaterializeWithObserver(ctx context.Context, nodePath string, observe Observer) (string, error) {
	started := time.Now()
	data, err := embeddedFiles()
	if err != nil {
		if observe != nil {
			observe(Observation{Outcome: OutcomeStarted})
			observe(Observation{Outcome: OutcomeFailed, Duration: time.Since(started), Category: CategoryEmbeddedAssets})
		}
		return "", err
	}
	return materialize(ctx, nodePath, data, observe)
}

func materialize(ctx context.Context, nodePath string, data map[string][]byte, observe Observer) (string, error) {
	started := time.Now()
	hash := sha256.New()
	for _, name := range []string{bridgeMain, packageJSON, packageLock, notices} {
		_, _ = hash.Write(data[name])
	}
	version := hex.EncodeToString(hash.Sum(nil))[:16]
	emit := func(outcome, category string, cacheHit bool) {
		if observe != nil {
			observe(Observation{Outcome: outcome, BridgeVersion: version, Duration: time.Since(started), CacheHit: cacheHit, Category: category})
		}
	}
	emit(OutcomeStarted, "", false)
	cache, err := os.UserCacheDir()
	if err != nil {
		emit(OutcomeFailed, CategoryCacheIO, false)
		return "", fmt.Errorf("locate Pi bridge cache: %w", err)
	}
	root := filepath.Join(cache, "code-mirror-agent", "pi-bridge", version)
	if err := os.MkdirAll(root, 0o700); err != nil {
		emit(OutcomeFailed, CategoryCacheIO, false)
		return "", fmt.Errorf("create Pi bridge cache: %w", err)
	}
	for _, name := range []string{bridgeMain, packageJSON, packageLock, notices} {
		target := filepath.Join(root, filepath.Base(name))
		if err := os.WriteFile(target, data[name], 0o600); err != nil {
			emit(OutcomeFailed, CategoryCacheIO, false)
			return "", fmt.Errorf("write Pi bridge asset %s: %w", name, err)
		}
	}
	marker := filepath.Join(root, ".pnpm-install-complete")
	if _, err := os.Stat(marker); err == nil {
		emit(OutcomeCacheHit, "", true)
		return filepath.Join(root, "main.js"), nil
	}
	pnpm, err := pnpmPath()
	if err != nil {
		emit(OutcomeFailed, CategoryPNPMNotFound, false)
		return "", err
	}
	cmd := exec.CommandContext(ctx, pnpm, "install", "--prod", "--frozen-lockfile", "--ignore-scripts")
	cmd.Dir = root
	var output boundedCapture
	localOutput := io.MultiWriter(os.Stderr, &output)
	cmd.Stdout = localOutput
	cmd.Stderr = localOutput
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			emit(OutcomeCanceled, CategoryCanceled, false)
		} else {
			emit(OutcomeFailed, classifyPNPMFailure(output.String()), false)
		}
		return "", fmt.Errorf("install Pi SDK dependencies with pnpm: %w", err)
	}
	if err := os.WriteFile(marker, []byte(version+"\n"), 0o600); err != nil {
		emit(OutcomeFailed, CategoryCacheIO, false)
		return "", fmt.Errorf("mark Pi SDK installation: %w", err)
	}
	emit(OutcomeSucceeded, "", false)
	return filepath.Join(root, "main.js"), nil
}

const maxClassifiedPNPMOutputBytes = 64 << 10

type boundedCapture struct {
	mu   sync.Mutex
	data []byte
}

func (w *boundedCapture) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	remaining := maxClassifiedPNPMOutputBytes - len(w.data)
	if remaining > 0 {
		w.data = append(w.data, p[:min(len(p), remaining)]...)
	}
	return len(p), nil
}

func (w *boundedCapture) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return string(w.data)
}

func classifyPNPMFailure(output string) string {
	lower := strings.ToLower(output)
	switch {
	case strings.Contains(lower, "enotfound"), strings.Contains(lower, "eai_again"), strings.Contains(lower, "getaddrinfo"):
		return CategoryPNPMDNS
	case strings.Contains(lower, "certificate"), strings.Contains(lower, "self signed"), strings.Contains(lower, "unable to verify"), strings.Contains(lower, " tls"), strings.Contains(lower, "ssl"):
		return CategoryPNPMTLS
	case strings.Contains(lower, "e401"), strings.Contains(lower, "e403"), strings.Contains(lower, "unauthorized"), strings.Contains(lower, "forbidden"), strings.Contains(lower, "authentication"):
		return CategoryPNPMAuth
	case strings.Contains(lower, "eacces"), strings.Contains(lower, "eperm"), strings.Contains(lower, "permission denied"):
		return CategoryPermission
	case strings.Contains(lower, "eintegrity"), strings.Contains(lower, "integrity checksum"):
		return CategoryPackageIntegrity
	default:
		return CategoryPNPMInstallFailed
	}
}

func embeddedFiles() (map[string][]byte, error) {
	result := make(map[string][]byte, 4)
	for _, name := range []string{bridgeMain, packageJSON, packageLock, notices} {
		data, err := fs.ReadFile(assets, name)
		if err != nil {
			return nil, fmt.Errorf("embedded Pi bridge asset %s is unavailable; rebuild the Agent with pi-bridge assets: %w", name, err)
		}
		result[name] = data
	}
	return result, nil
}

func pnpmPath() (string, error) {
	names := []string{"pnpm"}
	if runtime.GOOS == "windows" {
		names = append([]string{"pnpm.cmd"}, names...)
	}
	for _, name := range names {
		if path, err := exec.LookPath(name); err == nil {
			return path, nil
		}
	}
	return "", fmt.Errorf("pnpm was not found; install pnpm with Node.js before using Pi")
}
