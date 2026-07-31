package cloud

import "testing"

func TestLoadConfigReadsDirectSTUNURLs(t *testing.T) {
	t.Setenv("CODE_MIRROR_DIRECT_STUN_URLS", " stun:one.example.com:3478, stuns:two.example.com ")
	config := LoadConfig()
	if got, want := config.DirectSTUNURLs, []string{"stun:one.example.com:3478", "stuns:two.example.com"}; len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("DirectSTUNURLs = %#v, want %#v", got, want)
	}
}

func TestConfigRejectsInvalidDirectSTUNURL(t *testing.T) {
	if err := (Config{DirectSTUNURLs: []string{"https://not-stun.example.com"}}).Validate(); err == nil {
		t.Fatal("expected invalid STUN URL to fail validation")
	}
}

func TestLoadConfigReadsSocketPath(t *testing.T) {
	t.Setenv("CODE_MIRROR_CLOUD_SOCKET", "/tmp/code-mirror-cloud.sock")
	config := LoadConfig()
	if config.SocketPath != "/tmp/code-mirror-cloud.sock" {
		t.Fatalf("expected socket path to be loaded, got %q", config.SocketPath)
	}
}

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

func TestProductionConfigRequiresResourceSecret(t *testing.T) {
	config := Config{Production: true, Password: "secret", PublicURL: "https://code-mirror.example.com"}
	if err := config.Validate(); err == nil {
		t.Fatal("expected production config without resource secret to fail")
	}
}

func TestProductionConfigRejectsDefaultResourceSecret(t *testing.T) {
	config := Config{
		Production:         true,
		Password:           "secret",
		PublicURL:          "https://code-mirror.example.com",
		ResourceHMACSecret: "code-mirror-default-resource-secret-change-in-production",
	}
	if err := config.Validate(); err == nil {
		t.Fatal("expected production config with default resource secret to fail")
	}
}

func TestProductionConfigAcceptsCustomResourceSecret(t *testing.T) {
	config := Config{
		Production:         true,
		Password:           "secret",
		PublicURL:          "https://code-mirror.example.com",
		ResourceHMACSecret: "a-long-random-secret-value-for-production-only",
	}
	if err := config.Validate(); err != nil {
		t.Fatalf("expected production config with custom resource secret to pass, got %v", err)
	}
}

func TestLoadConfigDevelopmentUsesFallbackResourceSecret(t *testing.T) {
	t.Setenv("CODE_MIRROR_ENV", "development")
	t.Setenv("CODE_MIRROR_RESOURCE_SECRET", "")
	config := LoadConfig()
	if config.ResourceHMACSecret != "code-mirror-default-resource-secret-change-in-production" {
		t.Fatalf("expected development fallback for resource secret, got %q", config.ResourceHMACSecret)
	}
}

func TestLoadConfigProductionDoesNotUseFallbackResourceSecret(t *testing.T) {
	t.Setenv("CODE_MIRROR_ENV", "production")
	t.Setenv("CODE_MIRROR_RESOURCE_SECRET", "")
	config := LoadConfig()
	if config.ResourceHMACSecret != "" {
		t.Fatalf("expected production to not set fallback resource secret, got %q", config.ResourceHMACSecret)
	}
}

func TestLoadConfigProductionAcceptsExplicitResourceSecret(t *testing.T) {
	t.Setenv("CODE_MIRROR_ENV", "production")
	t.Setenv("CODE_MIRROR_RESOURCE_SECRET", "explicit-production-secret")
	config := LoadConfig()
	if config.ResourceHMACSecret != "explicit-production-secret" {
		t.Fatalf("expected explicit production resource secret, got %q", config.ResourceHMACSecret)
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
