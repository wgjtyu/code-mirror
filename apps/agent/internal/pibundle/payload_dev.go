//go:build !prod

package pibundle

// embeddedPayload always reports unavailable for non-prod builds, which compile
// without requiring the generated asset to exist.
func embeddedPayload() ([]byte, error) {
	return nil, errCat(ErrMissingPayload, "pi runtime bundle is not available in non-prod builds", nil)
}
