//go:build embedded_pi && !(darwin && arm64) && !(windows && amd64)

package pibundle

// embeddedPayload reports unavailable for embedded_pi builds on unsupported targets.
// Supported embedded_pi targets are darwin/arm64 and windows/amd64, each provided by
// its own build-tagged file.
func embeddedPayload() ([]byte, error) {
	return nil, errCat(ErrMissingPayload, "pi runtime bundle is not available for this prod target (supported: darwin/arm64, windows/amd64)", nil)
}
