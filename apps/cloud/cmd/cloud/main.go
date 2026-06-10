package main

import (
	"path/filepath"

	"code-mirror/apps/cloud/internal/cloud"
	cloudlog "code-mirror/apps/cloud/internal/logging"
	"go.uber.org/zap"
)

func main() {
	config := cloud.LoadConfig()
	loggerInfo, err := cloudlog.NewCloudLogger(cloudlog.Config{
		Production:   config.Production,
		DataDir:      filepath.Dir(config.DBPath),
		LogEnabled:   config.LogEnabled,
		LogBackend:   config.LogBackend,
		LogProjectID: config.LogProjectID,
		LogKey:       config.LogKey,
		LogLevel:     config.LogLevel,
	})
	if err != nil {
		panic(err)
	}
	defer loggerInfo.Logger.Sync()
	logger := loggerInfo.Logger

	server := cloud.NewServer(config)

	if config.SocketPath != "" {
		logger.Info("code-mirror cloud listening", zap.String("socket", config.SocketPath), zap.String("logPath", loggerInfo.Path), zap.Bool("logMansion", loggerInfo.RemoteLogForwarder))
	} else {
		logger.Info("code-mirror cloud listening", zap.String("addr", config.Addr), zap.String("logPath", loggerInfo.Path), zap.Bool("logMansion", loggerInfo.RemoteLogForwarder))
	}
	if err := server.ListenAndServe(); err != nil {
		logger.Fatal("code-mirror cloud stopped", zap.Error(err))
	}
}
