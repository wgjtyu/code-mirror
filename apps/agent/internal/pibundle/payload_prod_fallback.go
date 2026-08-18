//go:build prod && !(darwin && arm64) && !(windows && amd64)

package pibundle

// embeddedPayload reports unavailable for prod builds on unsupported targets.
// Supported prod targets are darwin/arm64 and windows/amd64, each provided by
// its own build-tagged file.
func embeddedPayload() ([]byte, error) {
	return nil, errCat(ErrMissingPayload, "pi runtime bundle is not available for this prod target (supported: darwin/arm64, windows/amd64)", nil)
}
