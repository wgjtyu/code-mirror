// Package pibundlebuild assembles the deterministic embedded Pi runtime
// archive (Node + compiled bridge) that pibundle extracts at runtime. It is the
// build-time counterpart of pibundle: everything this package writes is
// validated by pibundle on extraction, so the two share the same hard pins and
// path conventions.
package pibundlebuild

import (
	"fmt"
)

// Node runtime + Pi SDK pins. These MUST stay in sync with the values pibundle
// validates at extract time (see pibundle.Manifest).
const (
	NodeVersion  = "22.23.1"
	BridgeSDK    = "0.84.1"
	manifestName = "manifest.json"
)

// Archive entry modes. These MUST equal the exact modes the pibundle validator
// accepts (pibundle.nodeMode / pibundle.payloadMode) so builder output is
// always valid.
const (
	nodeMode    = 0o555
	payloadMode = 0o444
)

// NodeDistribution names used by nodejs.org.
const (
	nodeDistDarwin  = "darwin-arm64"
	nodeDistWindows = "win-x64"
)

// Target describes one supported release target and how it maps onto Node's
// distribution naming and npm's os/cpu selectors.
type Target struct {
	// GOOS/GOARCH is the Go/pibundle target form (runtime target key).
	GOOS   string
	GOARCH string
	// NodeDist is the nodejs.org distribution suffix.
	NodeDist string
	// NodeArchive is the archive kind for this platform.
	NodeArchive string
	// NPMOS/NPMCpu are the npm `--os`/`--cpu` values used for `npm ci`/`prune`.
	NPMOS  string
	NPMCpu string
	// NodeExe is the executable name inside the official archive.
	NodeExe string
	// NodeBinRel is the archive-relative path to the node executable.
	NodeBinRel string
	// nodeURL/nodeSHA256 are the pinned download coordinates.
	nodeURL    string
	nodeSHA256 string
}

// SupportedTargets are the exact set of release targets, in deterministic order.
var supportedTargets = map[string]Target{
	"darwin/arm64": {
		GOOS: "darwin", GOARCH: "arm64", NodeDist: nodeDistDarwin,
		NodeArchive: "tar.gz", NPMOS: "darwin", NPMCpu: "arm64",
		NodeExe: "node", NodeBinRel: "bin/node",
		nodeURL:    "https://nodejs.org/dist/v22.23.1/node-v22.23.1-darwin-arm64.tar.gz",
		nodeSHA256: "ef28d8fab2c0e4314522d4bb1b7173270aa3937e93b92cb7de79c112ac1fa953",
	},
	"windows/amd64": {
		GOOS: "windows", GOARCH: "amd64", NodeDist: nodeDistWindows,
		NodeArchive: "zip", NPMOS: "win32", NPMCpu: "x64",
		NodeExe: "node.exe", NodeBinRel: "node.exe",
		nodeURL:    "https://nodejs.org/dist/v22.23.1/node-v22.23.1-win-x64.zip",
		nodeSHA256: "7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29",
	},
}

// LookupTarget returns the named target or an error if it is not supported.
func LookupTarget(name string) (Target, error) {
	t, ok := supportedTargets[name]
	if !ok {
		return Target{}, fmt.Errorf("unsupported pi runtime target %q (supported: darwin/arm64, windows/amd64)", name)
	}
	return t, nil
}

// NodeURL returns the pinned download URL for a target.
func (t Target) NodeURL() string { return t.nodeURL }

// NodeSHA256 returns the pinned SHA-256 (lowercase hex) for a target.
func (t Target) NodeSHA256() string { return t.nodeSHA256 }

// AllTargets returns the supported targets in deterministic order.
func AllTargets() []Target {
	return []Target{supportedTargets["darwin/arm64"], supportedTargets["windows/amd64"]}
}
