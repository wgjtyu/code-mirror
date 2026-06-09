package cloud

import "testing"

func TestProductionConfigRequiresPassword(t *testing.T) {
	config := Config{Production: true, PublicURL: "https://code-mirror.example.com"}
	if err := config.Validate(); err == nil {
		t.Fatal("expected production config without password to fail")
	}
}

func TestProductionConfigRequiresHTTPSPublicURL(t *testing.T) {
	config := Config{Production: true, Password: "secret", PublicURL: "http://code-mirror.example.com"}
	if err := config.Validate(); err == nil {
		t.Fatal("expected production config without https public url to fail")
	}
}

func TestSecureCookies(t *testing.T) {
	if !(Config{Production: true}).SecureCookies() {
		t.Fatal("expected production cookies to be secure")
	}
	if !(Config{PublicURL: "https://code-mirror.example.com"}).SecureCookies() {
		t.Fatal("expected https public url cookies to be secure")
	}
	if (Config{PublicURL: "http://localhost:8080"}).SecureCookies() {
		t.Fatal("expected http public url cookies to be insecure")
	}
}
