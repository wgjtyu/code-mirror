//go:build embedded_pi && windows && amd64

package pibundle

import _ "embed"

//go:embed assets/pi-runtime-windows-amd64.zip
var embeddedRuntimeWindowsAmd64 []byte

// embeddedPayload returns the embedded windows/amd64 archive for embedded_pi builds on
// this target. A prod build whose asset was not prepared fails at the embed
// stage (missing file), so this only returns the payload when it is present.
func embeddedPayload() ([]byte, error) {
	if len(embeddedRuntimeWindowsAmd64) == 0 {
		return nil, errCat(ErrMissingPayload, "prod build embedded an empty windows/amd64 pi runtime payload", nil)
	}
	return embeddedRuntimeWindowsAmd64, nil
}
