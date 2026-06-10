package logging

import (
	"os"
	"path/filepath"
	"strings"

	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"gopkg.in/natefinch/lumberjack.v2"
)

const appLogDir = "code-mirror-agent"

type AgentLogger struct {
	Logger *zap.Logger
	Path   string
}

func NewAgentLogger(environment string) (*AgentLogger, error) {
	development := strings.TrimSpace(strings.ToLower(environment)) != "production"
	logPath, err := LogPath(development)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return nil, err
	}

	var logger *zap.Logger
	if development {
		devLogger, err := zap.NewDevelopment()
		if err != nil {
			return nil, err
		}
		fileCore := zapcore.NewCore(
			zapcore.NewConsoleEncoder(zap.NewDevelopmentEncoderConfig()),
			zapcore.AddSync(rotatingWriter(logPath)),
			zap.DebugLevel,
		)
		logger = devLogger.WithOptions(zap.WrapCore(func(core zapcore.Core) zapcore.Core {
			return zapcore.NewTee(core, fileCore)
		}))
	} else {
		logger = zap.New(zapcore.NewCore(
			zapcore.NewJSONEncoder(zap.NewProductionEncoderConfig()),
			zapcore.AddSync(rotatingWriter(logPath)),
			zap.InfoLevel,
		))
	}

	zap.ReplaceGlobals(logger)
	return &AgentLogger{Logger: logger, Path: logPath}, nil
}

func LogPath(development bool) (string, error) {
	if development {
		cwd, err := os.Getwd()
		if err != nil {
			return "", err
		}
		return filepath.Join(cwd, "logs", "detail.dev.log"), nil
	}

	cacheDir, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(cacheDir, appLogDir, "logs", "detail.log"), nil
}

func rotatingWriter(logPath string) *lumberjack.Logger {
	return &lumberjack.Logger{
		Filename:   logPath,
		MaxSize:    2,
		MaxBackups: 5,
	}
}
