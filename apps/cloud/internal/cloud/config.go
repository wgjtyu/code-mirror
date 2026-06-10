package cloud

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
)

type Config struct {
	Addr         string
	SocketPath   string
	DBPath       string
	PublicURL    string
	Production   bool
	Username     string
	Password     string
	LogEnabled   bool
	LogBackend   string
	LogProjectID uint
	LogKey       string
	LogLevel     string
}

func LoadConfig() Config {
	addr := os.Getenv("CODE_MIRROR_CLOUD_ADDR")
	if addr == "" {
		addr = ":8080"
	}

	username := os.Getenv("CODE_MIRROR_CLOUD_USERNAME")
	if username == "" {
		username = "admin"
	}

	return Config{
		Addr:         addr,
		SocketPath:   os.Getenv("CODE_MIRROR_CLOUD_SOCKET"),
		DBPath:       getenv("CODE_MIRROR_DB_PATH", "code-mirror.db"),
		PublicURL:    os.Getenv("CODE_MIRROR_PUBLIC_URL"),
		Production:   os.Getenv("CODE_MIRROR_ENV") == "production",
		Username:     username,
		Password:     os.Getenv("CODE_MIRROR_CLOUD_PASSWORD"),
		LogEnabled:   getenvBool("CODE_MIRROR_LOG_ENABLED", true),
		LogBackend:   os.Getenv("CODE_MIRROR_LOG_BACKEND"),
		LogProjectID: getenvUint("CODE_MIRROR_LOG_PROJECT_ID", 0),
		LogKey:       os.Getenv("CODE_MIRROR_LOG_KEY"),
		LogLevel:     getenv("CODE_MIRROR_LOG_LEVEL", "debug"),
	}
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
	return nil
}

func (c Config) SecureCookies() bool {
	if c.Production {
		return true
	}
	publicURL, err := url.Parse(c.PublicURL)
	return err == nil && publicURL.Scheme == "https"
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
