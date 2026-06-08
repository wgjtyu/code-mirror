package agent

import (
	"os"
	"strconv"
)

type Config struct {
	CloudURL     string
	DeviceID     string
	DeviceToken  string
	OpencodePath string
	OpencodeHost string
	PortBase     int
}

func LoadConfig() Config {
	return Config{
		CloudURL:     os.Getenv("CODE_MIRROR_CLOUD_URL"),
		DeviceID:     os.Getenv("CODE_MIRROR_DEVICE_ID"),
		DeviceToken:  os.Getenv("CODE_MIRROR_DEVICE_TOKEN"),
		OpencodePath: getenv("CODE_MIRROR_OPENCODE_PATH", "opencode"),
		OpencodeHost: "127.0.0.1",
		PortBase:     getenvInt("CODE_MIRROR_OPENCODE_PORT_BASE", 4096),
	}
}

func getenv(key string, fallback string) string {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	return value
}

func getenvInt(key string, fallback int) int {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}

	parsed, err := strconv.Atoi(value)
	if err != nil {
		return fallback
	}
	return parsed
}
