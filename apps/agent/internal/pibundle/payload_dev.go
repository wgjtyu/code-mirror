//go:build !embedded_pi

package pibundle

// embeddedPayload reports unavailable when the optional embedded Pi payload is
// not requested, including normal production builds.
func embeddedPayload() ([]byte, error) {
	return nil, errCat(ErrMissingPayload, "pi runtime bundle is not embedded in this build", nil)
}
