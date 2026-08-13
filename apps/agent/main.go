package main

import (
	"context"
	"embed"
	"fmt"
	"os"
	"strconv"
	"sync"
	"time"

	"code-mirror/apps/agent/internal/agent"
	agentlog "code-mirror/apps/agent/internal/logging"
	"code-mirror/apps/agent/internal/update"
	"code-mirror/apps/agent/internal/updater"
	"code-mirror/packages/protocol"
	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/runtime"
	"go.uber.org/zap"
)

var (
	BuildTime   = "dev"
	GitTag      = "dev"
	Environment = "development"
)

//go:embed all:frontend/dist
var assets embed.FS

type DesktopApp struct {
	ctx              context.Context
	mu               sync.Mutex
	config           agent.Config
	cancel           context.CancelFunc
	manager          *agent.OpencodeManager
	piRuntime        *agent.PiRuntime
	store            *agent.OpencodeServeStore
	status           string
	runtimeAvailable bool
	logger           *zap.Logger
	logPath          string
	focused          bool
	pending          bool
}

func NewDesktopApp(logger *zap.Logger, logPath string) *DesktopApp {
	if logger == nil {
		logger = zap.L()
	}
	return &DesktopApp{config: agent.LoadConfig(), status: "not_configured", runtimeAvailable: true, logger: logger, logPath: logPath, focused: true}
}

func (a *DesktopApp) Version() map[string]string {
	return map[string]string{
		"buildTime": BuildTime,
		"gitTag":    GitTag,
		"agent":     agent.Version,
	}
}

func (a *DesktopApp) Status() map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.statusLocked()
}

func (a *DesktopApp) statusLocked() map[string]any {
	opencodeServes := []agent.OpencodeServeStatus{}
	if a.manager != nil {
		opencodeServes = a.manager.Status()
	}
	connectionStatus := a.status
	if a.config.CloudURL == "" || a.config.DeviceID == "" || a.config.DeviceToken == "" {
		connectionStatus = "not_configured"
	}

	runtimeAvailable := runtimeAvailableForPi(a.config, a.runtimeAvailable, a.piRuntime != nil && a.piRuntime.IsReady())

	status := map[string]any{
		"cloudUrl":         a.config.CloudURL,
		"deviceId":         a.config.DeviceID,
		"hasDeviceToken":   a.config.DeviceToken != "",
		"workspaceRoots":   a.config.WorkspaceRoots,
		"configured":       a.config.CloudURL != "" && a.config.DeviceID != "" && a.config.DeviceToken != "",
		"connectionStatus": connectionStatus,
		"runtimeAvailable": runtimeAvailable,
		"opencodeServes":   opencodeServes,
	}
	if a.piRuntime != nil {
		status["piRuntime"] = a.piRuntime.Status()
	} else {
		status["piRuntime"] = agent.PiRuntimeStatus{State: agent.PiStateStopped, Configured: a.config.PiBridgePath != ""}
	}
	return status
}

func (a *DesktopApp) emitStatus() {
	a.mu.Lock()
	ctx := a.ctx
	status := a.statusLocked()
	if !a.focused {
		a.logger.Debug("agent status emit deferred: window not focused")
		a.pending = true
		a.mu.Unlock()
		return
	}
	a.pending = false
	a.mu.Unlock()
	if ctx != nil {
		runtime.EventsEmit(ctx, "agent-status", status)
	}
}

func (a *DesktopApp) SetWindowFocused(focused bool) {
	a.mu.Lock()
	previous := a.focused
	a.focused = focused
	shouldEmit := focused && a.pending
	if shouldEmit {
		a.pending = false
	}
	a.mu.Unlock()
	if previous != focused {
		a.logger.Debug("agent window focus changed", zap.Bool("focused", focused), zap.Bool("willEmitPendingStatus", shouldEmit))
	}
	if shouldEmit {
		a.logger.Debug("agent status emit resumed: window focused")
		a.emitStatus()
	}
}

func (a *DesktopApp) GetConfig() agent.Config {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.config
}

func (a *DesktopApp) SaveConfig(config agent.Config) error {
	if err := agent.SaveConfig(config); err != nil {
		a.logger.Error("agent config save failed", zap.Error(err))
		return err
	}

	a.mu.Lock()
	a.config = agent.LoadConfig()
	a.logger.Info("agent config saved", zap.String("cloudURL", a.config.CloudURL), zap.String("deviceID", a.config.DeviceID), zap.Int("workspaceRootCount", len(a.config.WorkspaceRoots)), zap.Bool("autoUpdate", a.config.AutoUpdate))
	detached := a.restartLocked()
	a.mu.Unlock()
	if detached != nil {
		detached.Stop()
	}
	a.emitStatus()
	return nil
}

func (a *DesktopApp) ConfigPath() (string, error) {
	return agent.ConfigPath()
}

func (a *DesktopApp) LogPath() string {
	return a.logPath
}

func (a *DesktopApp) startup(ctx context.Context) {
	a.logger.Info("agent desktop starting", zap.String("environment", Environment), zap.String("logPath", a.logPath))
	a.mu.Lock()
	a.ctx = ctx
	detached := a.restartLocked()
	a.mu.Unlock()
	if detached != nil {
		detached.Stop()
	}
	a.emitStatus()
}

func (a *DesktopApp) restartLocked() *agent.PiRuntime {
	if a.cancel != nil {
		a.logger.Info("agent tunnel stopping before restart")
		a.cancel()
		a.cancel = nil
	}
	if a.manager != nil {
		// Disable the status callback before stopping so StopAll's change
		// notification cannot re-enter emitStatus while a.mu is held.
		a.manager.OnStatusChange = nil
		a.manager.StopAll()
		a.manager = nil
	}
	// Detach the Pi runtime under lock; caller must stop it OUTSIDE the lock
	// to avoid blocking reap under mutex.
	detached := a.piRuntime
	a.piRuntime = nil
	if a.store != nil {
		_ = a.store.Close()
		a.store = nil
	}
	a.status = "not_configured"
	a.runtimeAvailable = true
	if a.ctx == nil {
		return detached
	}

	config := a.config
	a.status, a.runtimeAvailable = runtimeStateFor(config)
	if a.status != "connecting" {
		if a.status == "invalid_config" {
			a.logger.Error("agent config invalid; tunnel disabled", zap.Error(agent.ValidateConfig(config)))
		} else {
			a.logger.Info("agent tunnel disabled: config incomplete", zap.Bool("hasCloudURL", config.CloudURL != ""), zap.Bool("hasDeviceID", config.DeviceID != ""), zap.Bool("hasDeviceToken", config.DeviceToken != ""))
		}
		return detached
	}

	runCtx, cancel := context.WithCancel(a.ctx)
	a.cancel = cancel

	if config.AutoUpdate && config.UpdateURL != "" {
		a.logger.Info("agent update check scheduled", zap.String("updateURL", config.UpdateURL))
		go a.checkUpdate(runCtx, config.UpdateURL)
	}

	a.logger.Info("agent tunnel starting", zap.String("cloudURL", config.CloudURL), zap.String("deviceID", config.DeviceID), zap.String("backendKind", config.BackendKind), zap.Int("workspaceRootCount", len(config.WorkspaceRoots)))

	if config.BackendKind == string(protocol.BackendKindPi) {
		a.startPiBackend(runCtx, config)
		return detached
	}

	if config.BackendKind != string(protocol.BackendKindOpencode) {
		a.startUnsupportedBackendTunnel(runCtx, config)
		return detached
	}

	agent.EnsureMCPRegistered()

	manager := agent.NewOpencodeManager(config, a.logger)
	store, err := agent.OpenOpencodeServeStore()
	if err != nil {
		a.logger.Warn("agent opencode serve store unavailable", zap.Error(err))
	} else {
		a.store = store
		if err := manager.AttachStore(store); err != nil {
			a.logger.Warn("restore opencode serves failed", zap.Error(err))
		}
	}
	manager.OnStatusChange = a.emitStatus
	a.manager = manager
	proxy := &agent.OpencodeProxy{Manager: manager}
	direct := agent.NewDirectManager(config.DeviceID, proxy)
	tunnel := agent.TunnelClient{
		CloudURL:     config.CloudURL,
		DeviceID:     config.DeviceID,
		DeviceToken:  config.DeviceToken,
		BackendKind:  config.BackendKind,
		Handler:      direct.Handle,
		EventHandler: proxy.SubscribeEvents,
		OnDisconnect: direct.CloseAll,
		OnStatus:     a.setConnectionStatus,
		Logger:       a.logger,
	}
	go func() {
		if err := tunnel.Run(runCtx); err != nil {
			a.logger.Error("agent tunnel stopped with error", zap.Error(err))
		}
	}()
	return detached
}

// runtimeStateFor reports the connection status and whether the backend is
// supported by this build. For Pi, runtimeAvailable here means "the backend
// code path exists"; the frontend field is later overridden with actual
// readiness from PiRuntime state.
func runtimeStateFor(config agent.Config) (status string, runtimeAvailable bool) {
	if err := agent.ValidateConfig(config); err != nil {
		return "invalid_config", true
	}
	if config.CloudURL == "" || config.DeviceID == "" || config.DeviceToken == "" {
		return "not_configured", true
	}
	return "connecting", true
}

// runtimeAvailableForPi computes the frontend runtimeAvailable flag. For non-Pi
// backends it returns defaultAvailable unchanged. For Pi it reports the actual
// child readiness (piReady), falling back to defaultAvailable when no runtime is
// yet tracked. Pure: no locks, no I/O.
func runtimeAvailableForPi(config agent.Config, defaultAvailable bool, piReady bool) bool {
	if config.BackendKind != string(protocol.BackendKindPi) {
		return defaultAvailable
	}
	return piReady
}

func (a *DesktopApp) startPiBackend(runCtx context.Context, config agent.Config) {
	a.logger.Info("agent pi backend starting", zap.String("piBridgePath", config.PiBridgePath), zap.String("piNodePath", config.PiNodePath))
	piRuntime := agent.NewPiRuntime(config, a.logger)
	doneCh, err := piRuntime.StartAsync(runCtx)
	if err != nil {
		a.logger.Warn("agent pi runtime failed to launch", zap.Error(err))
	}
	a.piRuntime = piRuntime

	// Capture identity so the goroutine never touches a replaced runtime.
	rt := piRuntime

	// Reflect readiness asynchronously, only if this runtime is still current.
	go func() {
		if doneCh != nil {
			<-doneCh
		}
		a.mu.Lock()
		stillCurrent := a.piRuntime == rt
		a.mu.Unlock()
		if stillCurrent {
			a.emitStatus()
		}
	}()

	tunnel := agent.TunnelClient{
		CloudURL:    config.CloudURL,
		DeviceID:    config.DeviceID,
		DeviceToken: config.DeviceToken,
		BackendKind: config.BackendKind,
		Handler:     piRuntime.Handle,
		OnStatus:    a.setConnectionStatus,
		Logger:      a.logger,
	}
	go func() {
		if err := tunnel.Run(runCtx); err != nil {
			a.logger.Error("agent tunnel stopped with error", zap.Error(err))
		}
		// Stop the runtime only if it is still the current one. Do the blocking
		// Stop outside the app lock to avoid deadlock.
		a.mu.Lock()
		stillCurrent := a.piRuntime == rt
		if stillCurrent {
			a.piRuntime = nil
		}
		a.mu.Unlock()
		if stillCurrent {
			rt.Stop()
		}
		a.emitStatus()
	}()
}

func (a *DesktopApp) startUnsupportedBackendTunnel(runCtx context.Context, config agent.Config) {
	a.logger.Warn("agent backend runtime not yet available; tunnel connects without local runtime", zap.String("backendKind", config.BackendKind))
	tunnel := agent.TunnelClient{
		CloudURL:    config.CloudURL,
		DeviceID:    config.DeviceID,
		DeviceToken: config.DeviceToken,
		BackendKind: config.BackendKind,
		Handler:     agent.UnsupportedBackendHandler,
		OnStatus:    a.setConnectionStatus,
		Logger:      a.logger,
	}
	go func() {
		if err := tunnel.Run(runCtx); err != nil {
			a.logger.Error("agent tunnel stopped with error", zap.Error(err))
		}
	}()
}

func (a *DesktopApp) setConnectionStatus(status string) {
	a.mu.Lock()
	a.status = status
	a.mu.Unlock()
	a.emitStatus()
}

func (a *DesktopApp) shutdown(ctx context.Context) {
	a.logger.Info("agent desktop shutting down")
	a.mu.Lock()
	if a.cancel != nil {
		a.cancel()
	}
	if a.manager != nil {
		// Disable the status callback before stopping so StopAll's change
		// notification cannot re-enter emitStatus while a.mu is held.
		a.manager.OnStatusChange = nil
		a.manager.StopAll()
	}
	detached := a.piRuntime
	a.piRuntime = nil
	if a.store != nil {
		_ = a.store.Close()
		a.store = nil
	}
	a.mu.Unlock()
	// Stop outside lock to avoid blocking reap under mutex.
	if detached != nil {
		detached.Stop()
	}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "mcp" {
		if err := agent.RunMCPServer(os.Stdin, os.Stdout, os.Stderr); err != nil {
			fmt.Fprintf(os.Stderr, "mcp fatal: %v\n", err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "--update" {
		if len(os.Args) < 5 {
			return
		}
		pid, err := strconv.Atoi(os.Args[4])
		if err != nil {
			return
		}
		updater.Run(os.Args[2], os.Args[3], pid)
		return
	}

	loggerInfo, err := agentlog.NewAgentLogger(Environment)
	if err != nil {
		println("Logger error:", err.Error())
		return
	}
	defer loggerInfo.Logger.Sync()

	app := NewDesktopApp(loggerInfo.Logger, loggerInfo.Path)
	err = wails.Run(&options.App{
		Title:  fmt.Sprintf("Code Mirror Agent [%s %s]", BuildTime, GitTag),
		Width:  920,
		Height: 620,
		AssetServer: &assetserver.Options{
			Assets: assets,
		},
		OnStartup:  app.startup,
		OnShutdown: app.shutdown,
		Bind: []interface{}{
			app,
		},
	})
	if err != nil {
		loggerInfo.Logger.Fatal("agent desktop failed", zap.Error(err))
	}
}

func (a *DesktopApp) checkUpdate(ctx context.Context, updateURL string) {
	time.Sleep(5 * time.Second)
	service := update.NewService()
	found, err := service.Check(ctx, updateURL, agent.Version)
	if err != nil || !found {
		if err != nil {
			a.logger.Warn("agent update check failed", zap.Error(err))
		}
		return
	}
	a.logger.Info("agent update found", zap.String("updateURL", updateURL))
	newPath, err := service.Download(ctx, func(progress update.Progress) {
		runtime.EventsEmit(ctx, "update-progress", progress)
	})
	if err != nil {
		a.logger.Error("agent update download failed", zap.Error(err))
		runtime.EventsEmit(ctx, "update-progress", update.Progress{Stage: "error", Error: err.Error()})
		return
	}
	a.logger.Info("agent update downloaded", zap.String("path", newPath))
	_ = updater.StartReplacement(newPath)
}
