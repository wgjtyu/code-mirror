package main

import (
	"log"

	"code-mirror/apps/cloud/internal/cloud"
)

func main() {
	config := cloud.LoadConfig()
	server := cloud.NewServer(config)

	if config.SocketPath != "" {
		log.Printf("code-mirror cloud listening on unix socket %s", config.SocketPath)
	} else {
		log.Printf("code-mirror cloud listening on %s", config.Addr)
	}
	if err := server.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
