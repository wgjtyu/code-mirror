package protocol

import "testing"

func TestIsValidBackendKind(t *testing.T) {
	cases := []struct {
		kind BackendKind
		want bool
	}{
		{BackendKindOpencode, true},
		{BackendKindPi, true},
		{BackendKindHybrid, true},
		{"", false},
		{"bogus", false},
		{"OPENCODE", false},
		{"Pi", false},
		{"Hybrid", false},
	}
	for _, tc := range cases {
		if got := IsValidBackendKind(tc.kind); got != tc.want {
			t.Errorf("IsValidBackendKind(%q) = %v, want %v", tc.kind, got, tc.want)
		}
	}
}

func TestSupportsOpencode(t *testing.T) {
	cases := []struct {
		mode BackendKind
		want bool
	}{
		{BackendKindOpencode, true},
		{BackendKindHybrid, true},
		{BackendKindPi, false},
		{"", false},
		{"bogus", false},
	}
	for _, tc := range cases {
		if got := SupportsOpencode(tc.mode); got != tc.want {
			t.Errorf("SupportsOpencode(%q) = %v, want %v", tc.mode, got, tc.want)
		}
	}
}

func TestSupportsPi(t *testing.T) {
	cases := []struct {
		mode BackendKind
		want bool
	}{
		{BackendKindPi, true},
		{BackendKindHybrid, true},
		{BackendKindOpencode, false},
		{"", false},
		{"bogus", false},
	}
	for _, tc := range cases {
		if got := SupportsPi(tc.mode); got != tc.want {
			t.Errorf("SupportsPi(%q) = %v, want %v", tc.mode, got, tc.want)
		}
	}
}

func TestSupportsBackend(t *testing.T) {
	cases := []struct {
		mode    BackendKind
		backend BackendKind
		want    bool
	}{
		{BackendKindOpencode, BackendKindOpencode, true},
		{BackendKindOpencode, BackendKindPi, false},
		{BackendKindPi, BackendKindPi, true},
		{BackendKindPi, BackendKindOpencode, false},
		{BackendKindHybrid, BackendKindOpencode, true},
		{BackendKindHybrid, BackendKindPi, true},
		// hybrid as a requested *runtime* is not an atomic backend and must be false.
		{BackendKindHybrid, BackendKindHybrid, false},
		{BackendKindOpencode, BackendKindHybrid, false},
		{BackendKindPi, BackendKindHybrid, false},
		// unknown values
		{"", BackendKindOpencode, false},
		{"bogus", BackendKindOpencode, false},
		{BackendKindHybrid, "bogus", false},
	}
	for _, tc := range cases {
		if got := SupportsBackend(tc.mode, tc.backend); got != tc.want {
			t.Errorf("SupportsBackend(%q, %q) = %v, want %v", tc.mode, tc.backend, got, tc.want)
		}
	}
}
