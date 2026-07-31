package main

import (
	"context"
	"fmt"
	"os"

	"code-mirror/apps/agent/internal/agent"
	agentlog "code-mirror/apps/agent/internal/logging"
	"go.uber.org/zap"
)

var Environment = "development"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "mcp" {
		if err := agent.RunMCPServer(os.Stdin, os.Stdout, os.Stderr); err != nil {
			fmt.Fprintf(os.Stderr, "mcp fatal: %v\n", err)
			os.Exit(1)
		}
		return
	}

	loggerInfo, err := agentlog.NewAgentLogger(Environment)
	if err != nil {
		panic(err)
	}
	defer loggerInfo.Logger.Sync()
	logger := loggerInfo.Logger

	agent.EnsureMCPRegistered()
	config := agent.LoadConfig()
	manager := agent.NewOpencodeManager(config, logger)
	proxy := &agent.OpencodeProxy{Manager: manager}
	direct := agent.NewDirectManager(config.DeviceID, proxy)

	logger.Info("code-mirror agent ready", zap.String("cloudURL", config.CloudURL), zap.String("logPath", loggerInfo.Path))
	if config.CloudURL == "" || config.DeviceID == "" || config.DeviceToken == "" {
		configPath, err := agent.ConfigPath()
		if err != nil {
			logger.Warn("agent tunnel disabled until local config is created", zap.Error(err))
			return
		}
		logger.Info("agent tunnel disabled until config is complete", zap.String("configPath", configPath))
		return
	}
	logger.Info("agent tunnel starting", zap.String("cloudURL", config.CloudURL), zap.String("deviceID", config.DeviceID), zap.Int("workspaceRootCount", len(config.WorkspaceRoots)))

	tunnel := agent.TunnelClient{
		CloudURL:     config.CloudURL,
		DeviceID:     config.DeviceID,
		DeviceToken:  config.DeviceToken,
		Handler:      direct.Handle,
		EventHandler: proxy.SubscribeEvents,
		OnDisconnect: direct.CloseAll,
		Logger:       logger,
	}
	if err := tunnel.Run(context.Background()); err != nil {
		logger.Fatal("agent tunnel stopped with error", zap.Error(err))
	}
}
