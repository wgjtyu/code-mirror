package cloud

import "os"

type Config struct {
	Addr     string
	DBPath   string
	Username string
	Password string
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
		Addr:     addr,
		DBPath:   getenv("CODE_MIRROR_DB_PATH", "code-mirror.db"),
		Username: username,
		Password: os.Getenv("CODE_MIRROR_CLOUD_PASSWORD"),
	}
}

func getenv(key string, fallback string) string {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	return value
}
