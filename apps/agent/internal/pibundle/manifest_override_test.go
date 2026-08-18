package pibundle

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
)

// Manifest override helpers for tests: each builds a valid manifest and then
// mutates one field so the archive-level validation rejects it. baseManifest
// declares read-only payload files (0o444) and an executable node (0o555) so
// mode validation passes and each test fails on its intended mutation.

func baseManifest(target, nodePath, bridgePath string, extraFiles []FileEntry) Manifest {
	m := Manifest{
		Version:     manifestVersion,
		Target:      target,
		NodeVersion: expectedNodeVersion,
		SDKVersion:  expectedSDKVersion,
		NodePath:    nodePath,
		BridgePath:  bridgePath,
	}
	for _, p := range []string{nodePath, bridgePath} {
		mode := uint32(0o444)
		if p == nodePath {
			mode = 0o555
		}
		m.Files = append(m.Files, FileEntry{
			Path:   p,
			SHA256: sha256HexStr("x"),
			Size:   1,
			Mode:   mode,
		})
	}
	m.Files = append(m.Files, extraFiles...)
	return m
}

func sha256HexStr(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func overrideTarget(target, badTarget, nodePath, bridgePath string) []byte {
	m := baseManifest(badTarget, nodePath, bridgePath, nil)
	d, _ := json.Marshal(m)
	return d
}

func overrideNodeVersion(target, ver, nodePath, bridgePath string) []byte {
	m := baseManifest(target, nodePath, bridgePath, nil)
	m.NodeVersion = ver
	d, _ := json.Marshal(m)
	return d
}

func overrideSDKVersion(target, ver, nodePath, bridgePath string) []byte {
	m := baseManifest(target, nodePath, bridgePath, nil)
	m.SDKVersion = ver
	d, _ := json.Marshal(m)
	return d
}

func overrideManifestVersion(ver int, target, nodePath, bridgePath string) []byte {
	m := baseManifest(target, nodePath, bridgePath, nil)
	m.Version = ver
	d, _ := json.Marshal(m)
	return d
}

func overrideUnsorted(target, nodePath, bridgePath string) []byte {
	m := baseManifest(target, nodePath, bridgePath, []FileEntry{
		{Path: "zzz.js", SHA256: sha256HexStr("z"), Size: 1, Mode: 0o644},
		{Path: "aaa.js", SHA256: sha256HexStr("a"), Size: 1, Mode: 0o644},
	})
	d, _ := json.Marshal(m)
	return d
}

func overrideDuplicate(target, nodePath, bridgePath string) []byte {
	h := sha256HexStr("x")
	m := baseManifest(target, nodePath, bridgePath, []FileEntry{
		{Path: "dup.js", SHA256: h, Size: 1, Mode: 0o644},
		{Path: "dup.js", SHA256: h, Size: 1, Mode: 0o644},
	})
	d, _ := json.Marshal(m)
	return d
}

// overrideMissingBoth declares both nodePath and bridgePath in the manifest but
// is paired with an archive that only contains nodePath, so the cross-check
// reports a missing declared file.
func overrideMissingBoth(target, nodePath, bridgePath string) []byte {
	m := baseManifest(target, nodePath, bridgePath, nil)
	d, _ := json.Marshal(m)
	return d
}

func overrideHash(target, nodePath, bridgePath, file, hash string) []byte {
	m := baseManifest(target, nodePath, bridgePath, nil)
	for i := range m.Files {
		if m.Files[i].Path == file {
			m.Files[i].SHA256 = hash
		}
	}
	d, _ := json.Marshal(m)
	return d
}

func overrideSize(target, nodePath, bridgePath, file string, size int64) []byte {
	m := baseManifest(target, nodePath, bridgePath, nil)
	for i := range m.Files {
		if m.Files[i].Path == file {
			m.Files[i].Size = size
		}
	}
	d, _ := json.Marshal(m)
	return d
}
