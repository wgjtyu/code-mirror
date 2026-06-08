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
		log.Print("agent tunnel disabled until CODE_MIRROR_CLOUD_URL, CODE_MIRROR_DEVICE_ID, and CODE_MIRROR_DEVICE_TOKEN are configured")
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
