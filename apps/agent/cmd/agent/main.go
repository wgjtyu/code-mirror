package main

import (
	"context"
	"log"

	"code-mirror/apps/agent/internal/agent"
)

func main() {
	config := agent.LoadConfig()
	manager := agent.NewOpencodeManager(config)
	proxy := &agent.OpencodeProxy{Manager: manager}

	log.Printf("code-mirror agent ready for cloud %q", config.CloudURL)
	if config.CloudURL == "" || config.DeviceID == "" || config.DeviceToken == "" {
		configPath, err := agent.ConfigPath()
		if err != nil {
			log.Printf("agent tunnel disabled until local config is created: %v", err)
			return
		}
		log.Printf("agent tunnel disabled until Cloud URL, Device ID, and Device Token are configured in %s", configPath)
		return
	}

	tunnel := agent.TunnelClient{
		CloudURL:    config.CloudURL,
		DeviceID:    config.DeviceID,
		DeviceToken: config.DeviceToken,
		Handler:     proxy.Handle,
	}
	if err := tunnel.Run(context.Background()); err != nil {
		log.Fatal(err)
	}
}
