package main

import (
	"log"

	"code-mirror/apps/agent/internal/agent"
)

func main() {
	config := agent.LoadConfig()
	manager := agent.NewOpencodeManager(config)

	log.Printf("code-mirror agent ready for cloud %q", config.CloudURL)
	_ = manager
}
