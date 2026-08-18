//go:build !prod

package pibundle

import "testing"

// TestAvailable_NonProd asserts that no payload is embedded and Resolve fails
// in non-prod builds. It is only compiled without the prod tag; the
// complementary prod check lives in available_prod_test.go (compiled only once
// an embedded asset exists).
func TestAvailable_NonProd(t *testing.T) {
	if Available() {
		t.Fatal("Available() should be false in non-prod builds")
	}
	if _, _, err := Resolve(); err == nil {
		t.Fatal("Resolve() should fail in non-prod builds")
	} else if CategoryOf(err) != ErrMissingPayload {
		t.Fatalf("Resolve() category = %q, want missing_payload", CategoryOf(err))
	}
}
