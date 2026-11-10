package pibridgeembed

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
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

	CategoryCacheIO          = "cache_io"
	CategoryEmbeddedAssets   = "embedded_assets_unavailable"
	CategoryNPMNotFound      = "npm_not_found"
	CategoryNPMInstallFailed = "npm_install_failed"
	CategoryNPMDNS           = "npm_dns"
	CategoryNPMTLS           = "npm_tls"
	CategoryNPMAuth          = "npm_auth"
	CategoryPermission       = "permission"
	CategoryPackageIntegrity = "package_integrity"
	CategoryCanceled         = "canceled"
)

//go:embed assets/main.js assets/package.json assets/package-lock.json assets/THIRD_PARTY_NOTICES.md
var assets embed.FS

const (
	bridgeMain  = "assets/main.js"
	packageJSON = "assets/package.json"
	packageLock = "assets/package-lock.json"
	notices     = "assets/THIRD_PARTY_NOTICES.md"
)

// retainedBridgeVersions 是磁盘上保留的最新版本数量。运行中的 Agent 所嵌入
// 的版本总是额外保留，因此实际目录数可能达到该值加一。
const retainedBridgeVersions = 3

// bridgeVersionPattern 只匹配物化目录使用的 16 位十六进制版本名。清理时用它
// 排除未知目录，避免误删用户或其他程序的数据。
var bridgeVersionPattern = regexp.MustCompile(`^[0-9a-f]{16}$`)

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
	version := bridgeVersion(data)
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
	marker := filepath.Join(root, ".npm-install-complete")
	if _, err := os.Stat(marker); err == nil {
		emit(OutcomeCacheHit, "", true)
		return filepath.Join(root, "main.js"), nil
	}
	npm, err := npmPath(nodePath)
	if err != nil {
		emit(OutcomeFailed, CategoryNPMNotFound, false)
		return "", err
	}
	cmd := exec.CommandContext(ctx, npm, "ci", "--omit=dev", "--ignore-scripts")
	cmd.Dir = root
	var output boundedCapture
	localOutput := io.MultiWriter(os.Stderr, &output)
	cmd.Stdout = localOutput
	cmd.Stderr = localOutput
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			emit(OutcomeCanceled, CategoryCanceled, false)
		} else {
			emit(OutcomeFailed, classifyNPMFailure(output.String()), false)
		}
		return "", fmt.Errorf("install Pi SDK dependencies with npm: %w", err)
	}
	if err := os.WriteFile(marker, []byte(version+"\n"), 0o600); err != nil {
		emit(OutcomeFailed, CategoryCacheIO, false)
		return "", fmt.Errorf("mark Pi SDK installation: %w", err)
	}
	emit(OutcomeSucceeded, "", false)
	return filepath.Join(root, "main.js"), nil
}

// bridgeVersion 计算一组桥接文件的内容版本。它只覆盖四个物化文件，因此
// 相同内容总是映射到同一个缓存目录。
func bridgeVersion(data map[string][]byte) string {
	hash := sha256.New()
	for _, name := range []string{bridgeMain, packageJSON, packageLock, notices} {
		_, _ = hash.Write(data[name])
	}
	return hex.EncodeToString(hash.Sum(nil))[:16]
}

// PruneCache 删除过期的桥接物化目录，只保留最新的
// retainedBridgeVersions 个版本，并额外保留当前 Agent 嵌入的版本。它供 Agent
// 启动时调用；任何删除失败都只返回错误，不影响启动流程。
func PruneCache() error {
	cache, err := os.UserCacheDir()
	if err != nil {
		return fmt.Errorf("locate Pi bridge cache: %w", err)
	}
	return pruneCache(filepath.Join(cache, "code-mirror-agent", "pi-bridge"), retainedBridgeVersions, embeddedBridgeVersion())
}

// embeddedBridgeVersion 返回当前 Agent 嵌入的桥接版本。资源不可用时返回空
// 字符串，清理逻辑会退化为只按数量保留。
func embeddedBridgeVersion() string {
	data, err := embeddedFiles()
	if err != nil {
		return ""
	}
	return bridgeVersion(data)
}

// pruneCache 按目录修改时间从新到旧保留 keep 个版本目录，并始终跳过
// preservedVersion。未知名称和非目录条目不会被删除。
func pruneCache(root string, keep int, preservedVersion string) error {
	entries, err := os.ReadDir(root)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read Pi bridge cache: %w", err)
	}
	type versionEntry struct {
		name     string
		modified time.Time
	}
	versions := make([]versionEntry, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || !bridgeVersionPattern.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			// 目录可能在读取期间被并发清理；跳过即可。
			continue
		}
		versions = append(versions, versionEntry{name: entry.Name(), modified: info.ModTime()})
	}
	sort.Slice(versions, func(i, j int) bool {
		if versions[i].modified.Equal(versions[j].modified) {
			return versions[i].name > versions[j].name
		}
		return versions[i].modified.After(versions[j].modified)
	})
	var errs []error
	for index, version := range versions {
		if index < keep || version.name == preservedVersion {
			continue
		}
		if err := os.RemoveAll(filepath.Join(root, version.name)); err != nil {
			errs = append(errs, fmt.Errorf("remove Pi bridge version %s: %w", version.name, err))
		}
	}
	return errors.Join(errs...)
}

const maxClassifiedNPMOutputBytes = 64 << 10

type boundedCapture struct {
	mu   sync.Mutex
	data []byte
}

func (w *boundedCapture) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	remaining := maxClassifiedNPMOutputBytes - len(w.data)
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

func classifyNPMFailure(output string) string {
	lower := strings.ToLower(output)
	switch {
	case strings.Contains(lower, "enotfound"), strings.Contains(lower, "eai_again"), strings.Contains(lower, "getaddrinfo"):
		return CategoryNPMDNS
	case strings.Contains(lower, "certificate"), strings.Contains(lower, "self signed"), strings.Contains(lower, "unable to verify"), strings.Contains(lower, " tls"), strings.Contains(lower, "ssl"):
		return CategoryNPMTLS
	case strings.Contains(lower, "e401"), strings.Contains(lower, "e403"), strings.Contains(lower, "unauthorized"), strings.Contains(lower, "forbidden"), strings.Contains(lower, "authentication"):
		return CategoryNPMAuth
	case strings.Contains(lower, "eacces"), strings.Contains(lower, "eperm"), strings.Contains(lower, "permission denied"):
		return CategoryPermission
	case strings.Contains(lower, "eintegrity"), strings.Contains(lower, "integrity checksum"):
		return CategoryPackageIntegrity
	default:
		return CategoryNPMInstallFailed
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

func npmPath(nodePath string) (string, error) {
	for _, name := range npmCandidates(nodePath, runtime.GOOS) {
		if path, err := exec.LookPath(name); err == nil {
			return path, nil
		}
	}
	return "", fmt.Errorf("npm was not found; install npm with Node.js before using Pi")
}

func npmCandidates(nodePath, goos string) []string {
	names := make([]string, 0, 4)
	if nodePath != "" {
		// 优先使用 Node 同目录的 npm，避免桌面进程继承到过期的用户 PATH。
		if goos == "windows" {
			names = append(names, filepath.Join(filepath.Dir(nodePath), "npm.cmd"))
		} else {
			names = append(names, filepath.Join(filepath.Dir(nodePath), "npm"))
		}
	}
	if goos == "windows" {
		names = append(names, "npm.cmd")
	}
	return append(names, "npm")
}
