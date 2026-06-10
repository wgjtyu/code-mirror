package logging

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/wgjtyu/logMansion/lib"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"gopkg.in/natefinch/lumberjack.v2"
)

type Config struct {
	Production   bool
	DataDir      string
	LogEnabled   bool
	LogBackend   string
	LogProjectID uint
	LogKey       string
	LogLevel     string
}

type CloudLogger struct {
	Logger             *zap.Logger
	Path               string
	RemoteLogForwarder bool
}

func NewCloudLogger(config Config) (*CloudLogger, error) {
	logPath, err := LogPath(config.Production, config.DataDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return nil, err
	}

	if !config.Production {
		logger, err := newDevelopmentLogger(logPath)
		if err != nil {
			return nil, err
		}
		zap.ReplaceGlobals(logger)
		return &CloudLogger{Logger: logger, Path: logPath}, nil
	}

	fileCore := zapcore.NewCore(
		zapcore.NewJSONEncoder(zap.NewProductionEncoderConfig()),
		zapcore.AddSync(rotatingWriter(logPath)),
		parseLogLevel(config.LogLevel),
	)
	core := zapcore.Core(fileCore)
	remoteEnabled := config.LogEnabled && strings.TrimSpace(config.LogBackend) != "" && config.LogProjectID > 0 && strings.TrimSpace(config.LogKey) != ""
	if remoteEnabled {
		core = zapcore.NewTee(fileCore, lib.NewCore(config.LogBackend, config.LogProjectID, config.LogKey, parseLogLevel(config.LogLevel)))
	}

	logger := zap.New(core)
	zap.ReplaceGlobals(logger)
	return &CloudLogger{Logger: logger, Path: logPath, RemoteLogForwarder: remoteEnabled}, nil
}

func LogPath(production bool, dataDir string) (string, error) {
	if production {
		if dataDir == "" {
			dataDir = "."
		}
		return filepath.Join(dataDir, "logs", "detail.log"), nil
	}

	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	return filepath.Join(cwd, "logs", "detail.dev.log"), nil
}

func newDevelopmentLogger(logPath string) (*zap.Logger, error) {
	devLogger, err := zap.NewDevelopment()
	if err != nil {
		return nil, err
	}
	fileCore := zapcore.NewCore(
		zapcore.NewConsoleEncoder(zap.NewDevelopmentEncoderConfig()),
		zapcore.AddSync(rotatingWriter(logPath)),
		zap.DebugLevel,
	)
	return devLogger.WithOptions(zap.WrapCore(func(core zapcore.Core) zapcore.Core {
		return zapcore.NewTee(core, fileCore)
	})), nil
}

func parseLogLevel(level string) zapcore.LevelEnabler {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "info":
		return zapcore.InfoLevel
	case "warn", "warning":
		return zapcore.WarnLevel
	case "error":
		return zapcore.ErrorLevel
	default:
		return zapcore.DebugLevel
	}
}

func rotatingWriter(logPath string) *lumberjack.Logger {
	return &lumberjack.Logger{
		Filename:   logPath,
		MaxSize:    2,
		MaxBackups: 5,
	}
}
