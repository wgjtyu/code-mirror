package pibundlebuild

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"code-mirror/apps/agent/internal/pibundle"
)

// BuildConfig configures a single archive build.
type BuildConfig struct {
	// RepoRoot is the repository root (used to locate apps/pi-bridge).
	RepoRoot string
	// Target is the release target key, e.g. "darwin/arm64".
	Target string
	// Output is the final archive path (e.g. assets/pi-runtime.zip).
	Output string
	// NodeCache is the directory for downloaded Node archives.
	NodeCache string
	// NodeArchiveOverride optionally pins a local Node archive (tests/offline).
	NodeArchiveOverride string
	// BridgeDir overrides the pi-bridge source directory (defaults to
	// RepoRoot/apps/pi-bridge).
	BridgeDir string
	// StagingDir overrides the staging root (defaults to a temp dir).
	StagingDir string
}

// Build assembles the deterministic embedded runtime archive for one target and
// writes it atomically to cfg.Output.
func Build(ctx context.Context, cfg BuildConfig) error {
	t, err := LookupTarget(cfg.Target)
	if err != nil {
		return err
	}
	bridgeDir := cfg.BridgeDir
	if bridgeDir == "" {
		bridgeDir = filepath.Join(cfg.RepoRoot, "apps", "pi-bridge")
	}
	if cfg.NodeCache == "" {
		cfg.NodeCache = filepath.Join(cfg.RepoRoot, ".cache", "pi-node")
	}

	staging := cfg.StagingDir
	if staging == "" {
		staging, err = os.MkdirTemp("", "pibundlebuild-*")
		if err != nil {
			return fmt.Errorf("staging: %w", err)
		}
		defer os.RemoveAll(staging)
	}

	nodeStaging := filepath.Join(staging, "node")
	bridgeStaging := filepath.Join(staging, "bridge")

	// 1. Node: download (or use override), verify, extract essentials.
	nodeArchive, err := downloadNode(ctx, t, cfg.NodeCache, cfg.NodeArchiveOverride)
	if err != nil {
		return fmt.Errorf("node: %w", err)
	}
	if err := extractNodeEssentials(nodeArchive, t.NodeArchive, nodeStaging, t); err != nil {
		return fmt.Errorf("node extract: %w", err)
	}

	// 2. Bridge: build in an isolated temp copy, then prune to production.
	if err := buildBridge(ctx, bridgeDir, bridgeStaging, t); err != nil {
		return fmt.Errorf("bridge: %w", err)
	}

	// 3. Verify staged contents and generate the manifest + entry list.
	entries, err := stageArchive(nodeStaging, bridgeStaging, t)
	if err != nil {
		return fmt.Errorf("stage: %w", err)
	}

	// 4. Write the archive atomically.
	if err := writeArchive(cfg.Output, entries); err != nil {
		return err
	}

	// 5. Self-verification: read back the written archive and extract it via the
	// real pibundle resolver into a temp cache for the declared target. This runs
	// for every build (including Windows cross-built on macOS) so a broken
	// payload is caught at build time, not at customer runtime.
	if err := verifyArchive(cfg.Output); err != nil {
		return fmt.Errorf("verify: %w", err)
	}
	return nil
}

// verifyArchive reads back a written archive and extracts it with the real
// pibundle resolver, confirming the declared Node and bridge files materialize.
// When the manifest target matches the current host (runtime.GOOS/runtime.GOARCH),
// it additionally executes the extracted Node with --version under a short
// timeout and requires an exact v22.23.1 prefix — this catches a truncated or
// corrupt Node binary that would otherwise pass a stat check. Cross-target
// builds (e.g. Windows prepared on macOS) remain structural/hash verified.
func verifyArchive(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read archive: %w", err)
	}
	m, err := readManifest(data)
	if err != nil {
		return fmt.Errorf("read manifest: %w", err)
	}
	node, bridge, err := pibundle.ResolvePayload(data, m.Target, os.TempDir())
	if err != nil {
		return fmt.Errorf("extract: %w", err)
	}
	if _, err := os.Stat(node); err != nil {
		return fmt.Errorf("verified node missing: %w", err)
	}
	if _, err := os.Stat(bridge); err != nil {
		return fmt.Errorf("verified bridge missing: %w", err)
	}
	if m.Target == runtime.GOOS+"/"+runtime.GOARCH {
		if err := checkNodeVersion(node); err != nil {
			return err
		}
	}
	return nil
}

// checkNodeVersion runs `<node> --version` and requires an exact v22.23.1
// prefix, catching a truncated/corrupt binary that stat alone would miss.
func checkNodeVersion(node string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "--version")
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("node --version failed: %w", err)
	}
	version := strings.TrimSpace(string(out))
	if version != "v22.23.1" {
		return fmt.Errorf("node --version = %q, want v22.23.1 (binary may be truncated or corrupt)", version)
	}
	return nil
}

// readManifest unmarshals the manifest.json entry from a ZIP archive.
func readManifest(data []byte) (*pibundle.Manifest, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	for _, f := range zr.File {
		if f.Name != manifestName {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		defer rc.Close()
		var m pibundle.Manifest
		if err := json.NewDecoder(rc).Decode(&m); err != nil {
			return nil, err
		}
		return &m, nil
	}
	return nil, os.ErrNotExist
}

// stageArchive walks the staged node/ and bridge/ trees, produces the manifest
// and the ordered zip entry list, and verifies the pinned versions. The node
// executable path in the manifest uses forward slash form.
func stageArchive(nodeStaging, bridgeStaging string, t Target) ([]zipEntry, error) {
	manifest := pibundle.Manifest{
		Version:     1,
		Target:      t.GOOS + "/" + t.GOARCH,
		NodeVersion: NodeVersion,
		SDKVersion:  BridgeSDK,
		NodePath:    "node/" + t.EssentialsFor().dstExe,
		BridgePath:  "bridge/dist/main.js",
	}

	var entries []zipEntry
	addFile := func(rel, abs string, mode uint32) error {
		data, err := os.ReadFile(abs)
		if err != nil {
			return err
		}
		entries = append(entries, zipEntry{Name: rel, Mode: mode, Data: data})
		manifest.Files = append(manifest.Files, pibundle.FileEntry{
			Path:   rel,
			SHA256: sha256hex(data),
			Size:   int64(len(data)),
			Mode:   mode,
		})
		return nil
	}
	walkStaged := func(root, prefix string, mode uint32) error {
		return filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			// Skip symlinks (e.g. node_modules/.bin) and specials; the pibundle
			// extractor rejects them, so they must never reach the archive.
			if info.Mode()&os.ModeSymlink != 0 {
				return nil
			}
			if info.IsDir() {
				return nil
			}
			if !info.Mode().IsRegular() {
				return nil
			}
			rel := filepath.ToSlash(strings.TrimPrefix(p, root+"/"))
			if prefix != "" {
				rel = prefix + "/" + rel
			}
			return addFile(rel, p, mode)
		})
	}
	// Node files: executable is nodeMode, everything else payloadMode.
	nodeModeFor := func(rel string) uint32 {
		if rel == "node/"+t.EssentialsFor().dstExe {
			return nodeMode
		}
		return payloadMode
	}
	if err := filepath.Walk(nodeStaging, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		rel := "node/" + filepath.ToSlash(strings.TrimPrefix(p, nodeStaging+"/"))
		return addFile(rel, p, nodeModeFor(rel))
	}); err != nil {
		return nil, err
	}
	// Bridge tree is all payloadMode.
	if err := walkStaged(bridgeStaging, "bridge", payloadMode); err != nil {
		return nil, err
	}

	// Verify the compiled bridge exists at the expected path.
	if !containsPath(manifest.Files, manifest.BridgePath) {
		return nil, fmt.Errorf("bridge dist/main.js not present after build")
	}
	// Verify SDK pin.
	if err := verifyBridgeSDK(bridgeStaging); err != nil {
		return nil, err
	}
	// Verify target-native optional deps and Photon assets are present in the
	// staged production tree (paths derived from the pinned SDK layout).
	if err := verifyNativeDeps(manifest.Files, t); err != nil {
		return nil, err
	}

	sort.Slice(manifest.Files, func(i, j int) bool { return manifest.Files[i].Path < manifest.Files[j].Path })
	manifestData, err := json.Marshal(manifest)
	if err != nil {
		return nil, err
	}
	entries = append(entries, zipEntry{Name: manifestName, Mode: payloadMode, Data: manifestData})
	return entries, nil
}

func containsPath(files []pibundle.FileEntry, p string) bool {
	for _, f := range files {
		if f.Path == p {
			return true
		}
	}
	return false
}

func sha256hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// nativeClipboardPkg maps each release target to the exact
// @mariozechner/clipboard-<platform> optional package directory that must be
// present (with its native binary) in the staged production tree. These are the
// platform-specific packages the pinned SDK declares as optionalDependencies.
var nativeClipboardPkg = map[string]string{
	"darwin/arm64":  "node_modules/@earendil-works/pi-coding-agent/node_modules/@mariozechner/clipboard-darwin-arm64",
	"windows/amd64": "node_modules/@earendil-works/pi-coding-agent/node_modules/@mariozechner/clipboard-win32-x64-msvc",
}

// photonAssets are worker-relative assets the pinned SDK uses for image resize
// (Photon WASM pipeline). They must be present in the staged tree.
var photonAssets = []string{
	"dist/utils/image-resize-worker.js",
}

// verifyNativeDeps asserts the target-native clipboard package (with its .node
// binary) and Photon image-resize assets are present in the staged production
// tree for the declared target. Paths are relative to bridgeStaging.
func verifyNativeDeps(files []pibundle.FileEntry, t Target) error {
	target := t.GOOS + "/" + t.GOARCH

	clipDir, ok := nativeClipboardPkg[target]
	if !ok {
		return fmt.Errorf("no native clipboard mapping for target %s", target)
	}
	clipPrefix := "bridge/" + clipDir + "/"
	var foundPkg, foundBinary bool
	for _, f := range files {
		if strings.HasPrefix(f.Path, clipPrefix) {
			foundPkg = true
			if strings.HasSuffix(f.Path, ".node") {
				foundBinary = true
			}
		}
	}
	if !foundPkg {
		return fmt.Errorf("native clipboard package missing for %s: %s", target, clipDir)
	}
	if !foundBinary {
		return fmt.Errorf("native clipboard binary (.node) missing for %s in %s", target, clipDir)
	}

	for _, asset := range photonAssets {
		rel := "bridge/node_modules/@earendil-works/pi-coding-agent/" + asset
		if !containsPath(files, rel) {
			return fmt.Errorf("photon asset missing for %s: %s", target, rel)
		}
	}
	return nil
}

// writeArchive writes the zip to cfg.Output atomically via a temp file +
// rename. The old output (if any) is left intact until the new temp is fully
// written and closed, then replaced. On Windows os.Rename fails over an existing
// file, so we remove the destination first once the new archive is complete.
func writeArchive(output string, entries []zipEntry) error {
	if err := os.MkdirAll(filepath.Dir(output), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(output), ".pi-runtime-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if err := WriteDeterministicZIP(tmp, entries); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return err
	}
	// Replace any existing output atomically-ish: remove then rename. The
	// window between remove and rename is where a stale output could be
	// observed, but the new archive is already complete on disk.
	if _, err := os.Stat(output); err == nil {
		if err := os.Remove(output); err != nil {
			os.Remove(tmpName)
			return fmt.Errorf("remove existing archive: %w", err)
		}
	}
	return os.Rename(tmpName, output)
}

// verifyBridgeSDK reads the installed pi-coding-agent version and checks the pin.
func verifyBridgeSDK(bridgeStaging string) error {
	pkg := filepath.Join(bridgeStaging, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")
	data, err := os.ReadFile(pkg)
	if err != nil {
		return fmt.Errorf("bridge sdk package not found: %w", err)
	}
	var meta struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &meta); err != nil {
		return fmt.Errorf("bridge sdk package.json: %w", err)
	}
	if meta.Version != BridgeSDK {
		return fmt.Errorf("bridge sdk version = %q, want %q", meta.Version, BridgeSDK)
	}
	return nil
}

// buildBridge builds the pi-bridge in an isolated temp copy and copies the
// production output into bridgeStaging.
func buildBridge(ctx context.Context, bridgeDir, bridgeStaging string, t Target) error {
	if _, err := os.Stat(filepath.Join(bridgeDir, "package.json")); err != nil {
		return fmt.Errorf("bridge dir %s has no package.json: %w", bridgeDir, err)
	}
	work, err := os.MkdirTemp("", "pi-bridge-build-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	// Copy only the files needed to build + runtime deps.
	for _, name := range []string{"package.json", "package-lock.json", "tsconfig.json", "src"} {
		src := filepath.Join(bridgeDir, name)
		if _, err := os.Stat(src); err != nil {
			if name == "src" {
				return fmt.Errorf("bridge src missing: %w", err)
			}
			continue
		}
		if err := copyTree(src, filepath.Join(work, name)); err != nil {
			return fmt.Errorf("copy %s: %w", name, err)
		}
	}
	// Reject symlinks in the copied tree (defense before invoking npm).
	if err := rejectSymlinks(work); err != nil {
		return err
	}
	npmCmd := func(args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, "npm", args...)
		cmd.Dir = work
		cmd.Env = append(os.Environ(), "npm_config_os="+t.NPMOS, "npm_config_cpu="+t.NPMCpu)
		return cmd
	}
	if _, err := run(npmCmd("ci", "--ignore-scripts")); err != nil {
		return fmt.Errorf("npm ci: %w", err)
	}
	if _, err := run(npmCmd("run", "build")); err != nil {
		return fmt.Errorf("npm build: %w", err)
	}
	if _, err := run(npmCmd("prune", "--omit=dev", "--ignore-scripts")); err != nil {
		return fmt.Errorf("npm prune: %w", err)
	}
	// Copy the production runtime into staging: dist + package.json + node_modules.
	for _, name := range []string{"dist", "package.json", "package-lock.json", "node_modules", "THIRD_PARTY_NOTICES.md"} {
		src := filepath.Join(work, name)
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if err := copyTree(src, filepath.Join(bridgeStaging, name)); err != nil {
			return fmt.Errorf("stage %s: %w", name, err)
		}
	}
	return rejectSymlinks(bridgeStaging)
}

// rejectSymlinks ensures no symlink exists under root (returns an error if one is
// found). node_modules/.bin symlinks are the only exception commonly produced by
// npm; we still reject them here because the pibundle extractor would, so the
// builder must not produce them.
func rejectSymlinks(root string) error {
	return filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink not allowed in staging: %s", path)
		}
		return nil
	})
}

func run(cmd *exec.Cmd) (string, error) {
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%s: %w", cmd.String(), err)
	}
	return string(out), nil
}

// copyTree copies a file or directory tree, skipping symlinks (e.g.
// node_modules/.bin) and any non-regular entries rather than copying them.
func copyTree(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return filepath.Walk(src, func(p string, fi os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			if fi.Mode()&os.ModeSymlink != 0 {
				return nil // skip symlinks (e.g. node_modules/.bin)
			}
			rel, err := filepath.Rel(src, p)
			if err != nil {
				return err
			}
			target := filepath.Join(dst, rel)
			if fi.IsDir() {
				return os.MkdirAll(target, fi.Mode())
			}
			if !fi.Mode().IsRegular() {
				return nil // skip specials
			}
			return copyFile(p, target, fi.Mode())
		})
	}
	return copyFile(src, dst, info.Mode())
}

func copyFile(src, dst string, mode os.FileMode) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	return os.WriteFile(dst, data, mode.Perm())
}

var _ = io.Discard
