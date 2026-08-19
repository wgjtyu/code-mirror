//go:build !embedded_pi

package pibundle

import "testing"

// TestAvailable_ExternalRuntime asserts that no payload is embedded and Resolve
// fails when the optional embedded_pi tag is not enabled.
func TestAvailable_ExternalRuntime(t *testing.T) {
	if Available() {
		t.Fatal("Available() should be false in non-prod builds")
	}
	if _, _, err := Resolve(); err == nil {
		t.Fatal("Resolve() should fail in non-prod builds")
	} else if CategoryOf(err) != ErrMissingPayload {
		t.Fatalf("Resolve() category = %q, want missing_payload", CategoryOf(err))
	}
}
