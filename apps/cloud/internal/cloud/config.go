package cloud

import "os"

type Config struct {
	Addr string
}

func LoadConfig() Config {
	addr := os.Getenv("CODE_MIRROR_CLOUD_ADDR")
	if addr == "" {
		addr = ":8080"
	}

	return Config{Addr: addr}
}
