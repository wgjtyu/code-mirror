//go:build embedded_pi && darwin && arm64

package pibundle

import _ "embed"

//go:embed assets/pi-runtime-darwin-arm64.zip
var embeddedRuntimeDarwinArm64 []byte

// embeddedPayload returns the embedded darwin/arm64 archive for embedded_pi builds on
// this target. A prod build whose asset was not prepared fails at the embed
// stage (missing file), so this only returns the payload when it is present.
func embeddedPayload() ([]byte, error) {
	if len(embeddedRuntimeDarwinArm64) == 0 {
		return nil, errCat(ErrMissingPayload, "prod build embedded an empty darwin/arm64 pi runtime payload", nil)
	}
	return embeddedRuntimeDarwinArm64, nil
}
