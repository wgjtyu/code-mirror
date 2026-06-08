package cloud

import "os"

type Config struct {
	Addr     string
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
		Username: username,
		Password: os.Getenv("CODE_MIRROR_CLOUD_PASSWORD"),
	}
}
