package cloud

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

type Config struct {
	Addr                 string
	SocketPath           string
	DBPath               string
	PublicURL            string
	Production           bool
	Username             string
	Password             string
	SessionTTL           time.Duration
	MailsAPIKey          string
	MailsAPIURL          string
	EmailVerificationTTL time.Duration
	TurnstileSecretKey   string
	TurnstileVerifyURL   string
	ResourceHMACSecret   string
	LogEnabled           bool
	LogBackend           string
	LogProjectID         uint
	LogKey               string
	LogLevel             string
	DirectSTUNURLs       []string
	VAPIDPublicKey       string
	VAPIDPrivateKey      string
	VAPIDSubject         string
}

const defaultResourceHMACSecret = "code-mirror-default-resource-secret-change-in-production"

func LoadConfig() Config {
	addr := os.Getenv("CODE_MIRROR_CLOUD_ADDR")
	if addr == "" {
		addr = ":8080"
	}

	username := os.Getenv("CODE_MIRROR_CLOUD_USERNAME")
	if username == "" {
		username = "admin"
	}

	production := os.Getenv("CODE_MIRROR_ENV") == "production"
	resourceHMACSecret := os.Getenv("CODE_MIRROR_RESOURCE_SECRET")
	if !production && resourceHMACSecret == "" {
		resourceHMACSecret = defaultResourceHMACSecret
	}

	return Config{
		Addr:                 addr,
		SocketPath:           os.Getenv("CODE_MIRROR_CLOUD_SOCKET"),
		DBPath:               getenv("CODE_MIRROR_DB_PATH", "code-mirror.db"),
		PublicURL:            os.Getenv("CODE_MIRROR_PUBLIC_URL"),
		Production:           production,
		Username:             username,
		Password:             os.Getenv("CODE_MIRROR_CLOUD_PASSWORD"),
		SessionTTL:           getenvDuration("CODE_MIRROR_SESSION_TTL", 30*24*time.Hour),
		MailsAPIKey:          os.Getenv("CODE_MIRROR_MAILS_API_KEY"),
		MailsAPIURL:          getenv("CODE_MIRROR_MAILS_API_URL", "https://api.mails.dev"),
		EmailVerificationTTL: getenvDuration("CODE_MIRROR_EMAIL_VERIFICATION_TTL", 10*time.Minute),
		TurnstileSecretKey:   os.Getenv("CODE_MIRROR_TURNSTILE_SECRET_KEY"),
		TurnstileVerifyURL:   getenv("CODE_MIRROR_TURNSTILE_VERIFY_URL", "https://challenges.cloudflare.com/turnstile/v0/siteverify"),
		ResourceHMACSecret:   resourceHMACSecret,
		LogEnabled:           getenvBool("CODE_MIRROR_LOG_ENABLED", true),
		LogBackend:           os.Getenv("CODE_MIRROR_LOG_BACKEND"),
		LogProjectID:         getenvUint("CODE_MIRROR_LOG_PROJECT_ID", 0),
		LogKey:               os.Getenv("CODE_MIRROR_LOG_KEY"),
		LogLevel:             getenv("CODE_MIRROR_LOG_LEVEL", "debug"),
		DirectSTUNURLs:       getenvCSV("CODE_MIRROR_DIRECT_STUN_URLS"),
		VAPIDPublicKey:       os.Getenv("CODE_MIRROR_VAPID_PUBLIC_KEY"),
		VAPIDPrivateKey:      os.Getenv("CODE_MIRROR_VAPID_PRIVATE_KEY"),
		VAPIDSubject:         os.Getenv("CODE_MIRROR_VAPID_SUBJECT"),
	}
}

func (c Config) VerificationTTL() time.Duration {
	if c.EmailVerificationTTL > 0 {
		return c.EmailVerificationTTL
	}
	return 10 * time.Minute
}

func (c Config) AuthSessionTTL() time.Duration {
	if c.SessionTTL > 0 {
		return c.SessionTTL
	}
	return 30 * 24 * time.Hour
}

func (c Config) SecureCookies() bool {
	if c.Production {
		return true
	}
	publicURL, err := url.Parse(c.PublicURL)
	return err == nil && publicURL.Scheme == "https"
}

func (c Config) WebPushEnabled() bool {
	return c.VAPIDPublicKey != "" && c.VAPIDPrivateKey != "" && c.VAPIDSubject != ""
}

// NormalizedVAPIDPublicKey returns the application server key in canonical
// base64url form so both the browser and webpush-go see a consistent value.
func (c Config) NormalizedVAPIDPublicKey() string {
	canonical, err := canonicalVAPIDKey(c.VAPIDPublicKey)
	if err != nil {
		return c.VAPIDPublicKey
	}
	return canonical
}

// NormalizedVAPIDSubject returns the subscriber value in the exact form the
// webpush-go dependency expects (https: URL or bare e-mail address). See
// normalizeVAPIDSubject.
func (c Config) NormalizedVAPIDSubject() string {
	normalized, err := normalizeVAPIDSubject(c.VAPIDSubject)
	if err != nil {
		return c.VAPIDSubject
	}
	return normalized
}

func (c Config) Validate() error {
	if c.Production && c.Password == "" {
		return fmt.Errorf("CODE_MIRROR_CLOUD_PASSWORD is required in production")
	}
	if c.Production {
		publicURL, err := url.Parse(c.PublicURL)
		if err != nil || publicURL.Scheme != "https" || publicURL.Host == "" {
			return fmt.Errorf("CODE_MIRROR_PUBLIC_URL must be an https URL in production")
		}
	}
	if c.Production {
		if c.ResourceHMACSecret == "" {
			return fmt.Errorf("CODE_MIRROR_RESOURCE_SECRET is required in production: set it to a long random string")
		}
		if c.ResourceHMACSecret == defaultResourceHMACSecret {
			return fmt.Errorf("CODE_MIRROR_RESOURCE_SECRET must not use the development default in production")
		}
	}
	if err := protocol.ValidateSTUNURLs(c.DirectSTUNURLs); err != nil {
		return fmt.Errorf("CODE_MIRROR_DIRECT_STUN_URLS: %w", err)
	}
	if !c.WebPushEnabled() {
		if c.VAPIDPublicKey != "" || c.VAPIDPrivateKey != "" || c.VAPIDSubject != "" {
			return fmt.Errorf("CODE_MIRROR_VAPID_PUBLIC_KEY, CODE_MIRROR_VAPID_PRIVATE_KEY, and CODE_MIRROR_VAPID_SUBJECT must all be set together or all left empty to disable idle Web Push")
		}
		return nil
	}
	publicKey, err := decodeVAPIDPublicKey(c.VAPIDPublicKey)
	if err != nil {
		return fmt.Errorf("CODE_MIRROR_VAPID_PUBLIC_KEY is invalid: %w", err)
	}
	privateKey, err := decodeVAPIDPrivateKey(c.VAPIDPrivateKey)
	if err != nil {
		return fmt.Errorf("CODE_MIRROR_VAPID_PRIVATE_KEY is invalid: %w", err)
	}
	if !vapidKeyPairMatches(publicKey, privateKey) {
		return fmt.Errorf("CODE_MIRROR_VAPID_PUBLIC_KEY and CODE_MIRROR_VAPID_PRIVATE_KEY do not match")
	}
	if _, err := normalizeVAPIDSubject(c.VAPIDSubject); err != nil {
		return fmt.Errorf("CODE_MIRROR_VAPID_SUBJECT must be a mailto: or https: URL: %w", err)
	}
	return nil
}

func getenv(key string, fallback string) string {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	return value
}

func getenvBool(key string, fallback bool) bool {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	return value == "1" || value == "true" || value == "TRUE" || value == "yes" || value == "YES"
}

func getenvUint(key string, fallback uint) uint {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		return fallback
	}
	return uint(parsed)
}

func getenvDuration(key string, fallback time.Duration) time.Duration {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func getenvCSV(key string) []string {
	value := os.Getenv(key)
	if value == "" {
		return nil
	}
	values := strings.Split(value, ",")
	for i := range values {
		values[i] = strings.TrimSpace(values[i])
	}
	return values
}
