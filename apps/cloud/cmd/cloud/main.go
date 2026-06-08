package main

import (
	"log"

	"code-mirror/apps/cloud/internal/cloud"
)

func main() {
	config := cloud.LoadConfig()
	server := cloud.NewServer(config)

	log.Printf("code-mirror cloud listening on %s", config.Addr)
	if err := server.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
