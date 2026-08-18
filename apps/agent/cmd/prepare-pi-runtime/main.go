// Command prepare-pi-runtime assembles the deterministic embedded Pi runtime
// archive (Node + compiled bridge) for one target and writes it to the
// target-specific path the prod-tagged Agent build embeds. It is the build-time
// counterpart of the pibundle extractor.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"code-mirror/apps/agent/internal/pibundle"
	"code-mirror/apps/agent/internal/pibundlebuild"
)

func main() {
	ctx := context.Background()
	var (
		repoRoot    = flag.String("repo-root", "", "repository root (locates apps/pi-bridge)")
		target      = flag.String("target", "", "release target: darwin/arm64 or windows/amd64")
		output      = flag.String("output", "", "output archive path (default: target-specific asset under repo pibundle assets)")
		nodeCache   = flag.String("node-cache", "", "Node download cache dir (default $repo-root/.cache/pi-node)")
		nodeArchive = flag.String("node-archive", "", "optional local Node archive override (still checksum-verified)")
		bridgeDir   = flag.String("bridge-dir", "", "optional pi-bridge source dir (default $repo-root/apps/pi-bridge)")
	)
	flag.Parse()
	if *target == "" {
		flag.Usage()
		os.Exit(2)
	}
	if *repoRoot == "" {
		wd, err := os.Getwd()
		if err != nil {
			fmt.Fprintln(os.Stderr, "determine repo root:", err)
			os.Exit(2)
		}
		*repoRoot = wd
	}
	// Default to the target-specific asset path so the matching prod build embeds
	// it. Each target has its own filename, so concurrent cross-target builds never
	// overwrite each other.
	if *output == "" {
		*output = filepath.Join(*repoRoot, pibundle.AssetPath(*target))
	}
	absOutput, err := filepath.Abs(*output)
	if err != nil {
		fmt.Fprintln(os.Stderr, "output path:", err)
		os.Exit(2)
	}
	cfg := pibundlebuild.BuildConfig{
		RepoRoot:            *repoRoot,
		Target:              *target,
		Output:              absOutput,
		NodeCache:           *nodeCache,
		NodeArchiveOverride: *nodeArchive,
		BridgeDir:           *bridgeDir,
	}
	if err := pibundlebuild.Build(ctx, cfg); err != nil {
		fmt.Fprintf(os.Stderr, "prepare-pi-runtime failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("Built %s for %s\n", absOutput, *target)
}
