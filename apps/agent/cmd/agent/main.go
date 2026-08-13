package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"code-mirror/apps/agent/internal/agent"
	agentlog "code-mirror/apps/agent/internal/logging"
	"code-mirror/packages/protocol"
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

	config := agent.LoadConfig()

	if err := agent.ValidateConfig(config); err != nil {
		logger.Fatal("agent config invalid; tunnel disabled", zap.Error(err))
		return
	}

	if config.BackendKind == string(protocol.BackendKindOpencode) {
		agent.EnsureMCPRegistered()
	}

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

	if config.BackendKind == string(protocol.BackendKindPi) {
		runPiBackend(logger, config)
		return
	}

	if config.BackendKind != string(protocol.BackendKindOpencode) {
		logger.Warn("agent backend runtime not yet available; tunnel connects without local runtime", zap.String("backendKind", config.BackendKind))
		tunnel := agent.TunnelClient{
			CloudURL:    config.CloudURL,
			DeviceID:    config.DeviceID,
			DeviceToken: config.DeviceToken,
			BackendKind: config.BackendKind,
			Handler:     agent.UnsupportedBackendHandler,
			Logger:      logger,
		}
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := tunnel.Run(ctx); err != nil {
			logger.Fatal("agent tunnel stopped with error", zap.Error(err))
		}
		return
	}

	manager := agent.NewOpencodeManager(config, logger)
	proxy := &agent.OpencodeProxy{Manager: manager}
	direct := agent.NewDirectManager(config.DeviceID, proxy)

	logger.Info("agent tunnel starting", zap.String("cloudURL", config.CloudURL), zap.String("deviceID", config.DeviceID), zap.Int("workspaceRootCount", len(config.WorkspaceRoots)))

	tunnel := agent.TunnelClient{
		CloudURL:     config.CloudURL,
		DeviceID:     config.DeviceID,
		DeviceToken:  config.DeviceToken,
		BackendKind:  config.BackendKind,
		Handler:      direct.Handle,
		EventHandler: proxy.SubscribeEvents,
		OnDisconnect: direct.CloseAll,
		Logger:       logger,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := tunnel.Run(ctx); err != nil {
		logger.Fatal("agent tunnel stopped with error", zap.Error(err))
	}
}

func runPiBackend(logger *zap.Logger, config agent.Config) {
	logger.Info("agent pi backend starting", zap.String("piBridgePath", config.PiBridgePath), zap.String("piNodePath", config.PiNodePath))
	piRuntime := agent.NewPiRuntime(config, logger)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	doneCh, err := piRuntime.StartAsync(ctx)
	if err != nil {
		logger.Warn("agent pi runtime failed to launch", zap.Error(err))
	}
	defer piRuntime.Stop()

	// Log readiness asynchronously; tunnel connects immediately (health 503 until ready).
	if doneCh != nil {
		go func() {
			<-doneCh
			if piRuntime.IsReady() {
				logger.Info("pi runtime ready", zap.String("category", string(piRuntime.Status().ErrorCategory)))
			} else {
				logger.Warn("pi runtime failed", zap.String("category", string(piRuntime.Status().ErrorCategory)))
			}
		}()
	}

	tunnel := agent.TunnelClient{
		CloudURL:    config.CloudURL,
		DeviceID:    config.DeviceID,
		DeviceToken: config.DeviceToken,
		BackendKind: config.BackendKind,
		Handler:     piRuntime.Handle,
		Logger:      logger,
	}
	if err := tunnel.Run(ctx); err != nil {
		logger.Fatal("agent tunnel stopped with error", zap.Error(err))
	}
}
