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

	// MCP registration occurs whenever OpenCode is supported (opencode or hybrid).
	if protocol.SupportsOpencode(protocol.BackendKind(config.BackendKind)) {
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

	// Install the signal context before launching any runtime so shutdown
	// propagates to the Pi sidecar and the tunnel alike.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	router := agent.NewBackendRouter(config, logger)

	// Launch the Pi sidecar concurrently when supported; launch failure degrades
	// only Pi while the OpenCode tunnel remains usable. We use router identity
	// and the PiStatus snapshot API rather than the raw PiRuntime pointer.
	if router.SupportsPi() {
		doneCh, err := router.StartPi(ctx)
		if err != nil {
			logger.Warn("agent pi runtime failed to launch", zap.Error(err))
		}
		if doneCh != nil {
			go func() {
				<-doneCh
				status := router.PiStatus()
				if status.State == agent.PiStateReady {
					logger.Info("pi runtime ready", zap.String("category", string(status.ErrorCategory)))
				} else {
					logger.Warn("pi runtime failed", zap.String("category", string(status.ErrorCategory)))
				}
			}()
		}
	}

	logger.Info("agent tunnel starting", zap.String("cloudURL", config.CloudURL), zap.String("deviceID", config.DeviceID), zap.String("backendKind", config.BackendKind), zap.Int("workspaceRootCount", len(config.WorkspaceRoots)))

	tunnel := agent.TunnelClient{
		CloudURL:     config.CloudURL,
		DeviceID:     config.DeviceID,
		DeviceToken:  config.DeviceToken,
		BackendKind:  config.BackendKind,
		Handler:      router.Handle,
		EventHandler: router.EventHandler(),
		OnDisconnect: router.OnDisconnect,
		Logger:       logger,
	}
	if err := tunnel.Run(ctx); err != nil {
		logger.Error("agent tunnel stopped with error", zap.Error(err))
	}
	// Deterministic cleanup: stop the OpenCode manager + direct leases under
	// the returned Pi runtime, then reap Pi exactly once outside any lock.
	if pi := router.Stop(); pi != nil {
		pi.Stop()
	}
}
