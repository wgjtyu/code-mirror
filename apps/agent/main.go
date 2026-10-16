package main

import (
	"context"
	"embed"
	"fmt"
	"os"
	"reflect"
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
	UpdateURL   = ""
)

//go:embed all:frontend/dist
var assets embed.FS

type DesktopApp struct {
	ctx                context.Context
	mu                 sync.Mutex
	config             agent.Config
	cancel             context.CancelFunc
	piCancel           context.CancelFunc
	router             *agent.BackendRouter
	store              *agent.OpencodeServeStore
	status             string
	runtimeAvailable   bool
	logger             *zap.Logger
	diagnostics        *agent.DiagnosticEmitter
	diagnosticIdentity string
	quiesce            chan struct{}
	logPath            string
	focused            bool
	pending            bool
	statusCh           chan struct{}
	statusStop         chan struct{}
	statusDone         chan struct{}
	statusOnce         sync.Once
	updateMu           sync.Mutex
	updateRunning      bool
}

type UpdateCheckResult struct {
	Status string `json:"status"`
}

type PiReviewerModelOption struct {
	ProviderID   string `json:"providerId"`
	ProviderName string `json:"providerName,omitempty"`
	ModelID      string `json:"modelId"`
	Name         string `json:"name,omitempty"`
}

func NewDesktopApp(logger *zap.Logger, logPath string) *DesktopApp {
	if logger == nil {
		logger = zap.L()
	}
	if err := agent.CleanupLegacyPiRuntime(); err != nil {
		logger.Warn("legacy Pi runtime cleanup failed", zap.Error(err))
	}
	app := &DesktopApp{config: agent.LoadConfig(), status: "not_configured", runtimeAvailable: true, logger: logger, diagnostics: agent.NewDiagnosticEmitter(logger), logPath: logPath, focused: true, statusCh: make(chan struct{}, 1), statusStop: make(chan struct{}), statusDone: make(chan struct{})}
	go app.statusWorker()
	return app
}

// statusWorker emits coalesced status events on a dedicated goroutine so the
// OpenCode status callback never blocks an in-flight handler on DesktopApp.mu
// (which would deadlock BackendRouter.Stop). The size-1 channel coalesces
// bursts; statusStop is close-only so emitStatusAsync never panics sending on
// a closed channel.
func (a *DesktopApp) statusWorker() {
	defer close(a.statusDone)
	for {
		select {
		case <-a.statusStop:
			return
		case _, ok := <-a.statusCh:
			if !ok {
				return
			}
			a.emitStatus()
		}
	}
}

// emitStatusAsync schedules a coalesced status emission without blocking.
// Installed as the OpencodeManager callback so an in-flight handler never
// blocks on DesktopApp.mu (which would deadlock Stop). Safe to call before,
// during, and after shutdown.
func (a *DesktopApp) emitStatusAsync() {
	select {
	case <-a.statusStop:
		return
	default:
	}
	select {
	case a.statusCh <- struct{}{}:
	case <-a.statusStop:
	default:
	}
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
	piStatus := agent.PiRuntimeStatus{State: agent.PiStateStopped, Configured: true}
	piReady := false
	if a.router != nil {
		if mgr := a.router.OpencodeManager(); mgr != nil {
			opencodeServes = mgr.Status()
		}
		// Use the snapshot API instead of the raw pointer getter so we never
		// expose the runtime and never touch it after Stop has detached it.
		piStatus = a.router.PiStatus()
		piReady = piStatus.State == agent.PiStateReady
	}

	connectionStatus := a.status
	if a.config.CloudURL == "" || a.config.DeviceID == "" || a.config.DeviceToken == "" {
		connectionStatus = "not_configured"
	}

	runtimeAvailable := runtimeAvailableForHybrid(a.config, a.runtimeAvailable, piReady, a.router != nil && a.router.OpencodeManager() != nil)

	return map[string]any{
		"cloudUrl":         a.config.CloudURL,
		"deviceId":         a.config.DeviceID,
		"hasDeviceToken":   a.config.DeviceToken != "",
		"workspaceRoots":   a.config.WorkspaceRoots,
		"backendKind":      a.config.BackendKind,
		"configured":       a.config.CloudURL != "" && a.config.DeviceID != "" && a.config.DeviceToken != "",
		"connectionStatus": connectionStatus,
		"runtimeAvailable": runtimeAvailable,
		"opencodeServes":   opencodeServes,
		"piRuntime":        piStatus,
	}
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

func (a *DesktopApp) ListPiApprovalReviewerModels() ([]PiReviewerModelOption, error) {
	a.mu.Lock()
	ctx := a.ctx
	router := a.router
	a.mu.Unlock()
	if ctx == nil || router == nil {
		return nil, fmt.Errorf("Pi runtime is unavailable")
	}
	requestCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	models, err := router.ListPiModels(requestCtx)
	if err != nil {
		return nil, err
	}
	options := make([]PiReviewerModelOption, len(models))
	for i, model := range models {
		options[i] = PiReviewerModelOption{
			ProviderID: model.ProviderID, ProviderName: model.ProviderName,
			ModelID: model.ModelID, Name: model.Name,
		}
	}
	return options, nil
}

// SaveConfig persists the configuration and applies it to the running Agent. It
// reports whether the tunnel and Pi runtime were restarted.
//
// Changes confined to the Pi approval reviewer are applied to the live Pi
// runtime instead of restarting: the reviewer is read for each approval, so
// changing the reviewer model or timeout does not need to drop running sessions,
// in-flight chats, or the tunnel connection. Every other field still takes
// effect only through a restart, so changing any of them restarts as before.
func (a *DesktopApp) SaveConfig(config agent.Config) (bool, error) {
	if err := agent.SaveConfig(config); err != nil {
		a.logger.Error("agent config save failed", zap.Error(err))
		return false, err
	}

	a.mu.Lock()
	previous := a.config
	a.config = agent.LoadConfig()
	next := a.config
	router := a.router
	reviewerOnly := reviewerOnlyChange(previous, next)
	a.logger.Info("agent config saved", zap.String("cloudURL", next.CloudURL), zap.String("deviceID", next.DeviceID), zap.Int("workspaceRootCount", len(next.WorkspaceRoots)), zap.Bool("autoUpdate", next.AutoUpdate), zap.Bool("allowSensitiveLogUpload", next.AllowSensitiveLogUpload), zap.Bool("reviewerOnlyChange", reviewerOnly))
	if reviewerOnly {
		a.mu.Unlock()
		if router != nil {
			applied, err := router.SetPiApprovalReviewer(next.PiApprovalReviewerEnabled, next.PiApprovalReviewerProviderID, next.PiApprovalReviewerModelID, next.PiApprovalReviewerTimeoutSeconds, next.PiApprovalReviewerMaxConcurrent, next.PiApprovalReviewerMaxQueued)
			if err != nil {
				a.logger.Error("pi approval reviewer update failed", zap.Error(err))
				a.emitStatus()
				return false, err
			}
			if !applied {
				a.logger.Info("pi approval reviewer saved without a live runtime")
			}
		}
		a.emitStatus()
		return false, nil
	}
	detached := a.restartLocked()
	a.mu.Unlock()
	if detached != nil {
		detached.Stop()
	}
	a.emitStatus()
	return true, nil
}

// reviewerOnlyChange reports whether next differs from previous only in the Pi
// approval reviewer fields, which are applied to the live runtime.
func reviewerOnlyChange(previous, next agent.Config) bool {
	return reflect.DeepEqual(withoutReviewerConfig(previous), withoutReviewerConfig(next))
}

// withoutReviewerConfig clears the live-applicable Pi approval reviewer fields
// so two configurations can be compared for restart-relevant differences.
func withoutReviewerConfig(config agent.Config) agent.Config {
	config.PiApprovalReviewerEnabled = false
	config.PiApprovalReviewerProviderID = ""
	config.PiApprovalReviewerModelID = ""
	config.PiApprovalReviewerTimeoutSeconds = 0
	config.PiApprovalReviewerMaxConcurrent = 0
	config.PiApprovalReviewerMaxQueued = 0
	return config
}

func (a *DesktopApp) ConfigPath() (string, error) {
	return agent.ConfigPath()
}

func (a *DesktopApp) LogPath() string {
	return a.logPath
}

func (a *DesktopApp) CheckForUpdate() (UpdateCheckResult, error) {
	a.mu.Lock()
	ctx := a.ctx
	a.mu.Unlock()
	if ctx == nil {
		return UpdateCheckResult{}, fmt.Errorf("Agent is not ready to check for updates")
	}
	return a.runUpdate(ctx)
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
	if a.quiesce != nil {
		close(a.quiesce)
		a.quiesce = nil
	}
	if a.piCancel != nil {
		a.piCancel()
		a.piCancel = nil
	}
	if a.cancel != nil {
		a.logger.Info("agent tunnel stopping before restart")
		a.cancel()
		a.cancel = nil
	}
	var detached *agent.PiRuntime
	if a.router != nil {
		if mgr := a.router.OpencodeManager(); mgr != nil {
			mgr.SetStatusChange(nil)
		}
		detached = a.router.Stop()
		a.router = nil
	}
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
	identity := config.CloudURL + "\x00" + config.DeviceID + "\x00" + config.BackendKind
	if a.diagnosticIdentity != identity {
		a.diagnostics = agent.NewDiagnosticEmitter(a.logger)
		a.diagnosticIdentity = identity
	}

	runCtx, cancel := context.WithCancel(a.ctx)
	a.cancel = cancel
	piCtx, cancelPi := context.WithCancel(a.ctx)
	a.piCancel = cancelPi
	quiesce := make(chan struct{})
	a.quiesce = quiesce

	if UpdateURL != "" {
		a.logger.Info("agent update check scheduled", zap.String("updateURL", UpdateURL))
		go func() {
			select {
			case <-time.After(5 * time.Second):
				if _, err := a.runUpdate(runCtx); err != nil {
					a.logger.Warn("agent update check failed", zap.Error(err))
				}
			case <-runCtx.Done():
			}
		}()
	}

	a.logger.Info("agent tunnel starting", zap.String("cloudURL", config.CloudURL), zap.String("deviceID", config.DeviceID), zap.String("backendKind", config.BackendKind), zap.Int("workspaceRootCount", len(config.WorkspaceRoots)))

	router := agent.NewBackendRouterWithDiagnostics(config, a.logger, a.diagnostics)

	// Desktop-specific: attach the opencode serve store for restore across
	// restarts. The store is a desktop-only concern (the CLI does not persist).
	if mgr := router.OpencodeManager(); mgr != nil {
		if protocol.SupportsOpencode(protocol.BackendKind(config.BackendKind)) {
			agent.EnsureMCPRegistered()
		}
		store, err := agent.OpenOpencodeServeStore()
		if err != nil {
			a.logger.Warn("agent opencode serve store unavailable", zap.Error(err))
		} else {
			a.store = store
			if err := mgr.AttachStore(store); err != nil {
				a.logger.Warn("restore opencode serves failed", zap.Error(err))
			}
		}
		// Install the non-blocking callback so an in-flight backend handler
		// never blocks on DesktopApp.mu (which would deadlock Stop).
		mgr.SetStatusChange(a.emitStatusAsync)
	}

	a.router = router

	// Launch the Pi sidecar concurrently when supported; launch failure
	// degrades only Pi while the OpenCode tunnel remains usable. We use
	// router identity (a.router == router) rather than a raw PiRuntime
	// pointer to detect whether this generation is still current.
	if router.SupportsPi() {
		doneCh, err := router.StartPi(piCtx)
		if err != nil {
			a.logger.Warn("agent pi runtime failed to launch", zap.Error(err))
		}
		if doneCh != nil {
			go func() {
				<-doneCh
				a.mu.Lock()
				stillCurrent := a.router == router
				a.mu.Unlock()
				if stillCurrent {
					a.emitStatusAsync()
				}
			}()
		}
	}

	// Bind OnStatus to this router generation: a stale tunnel (whose runCtx
	// was canceled by a later restart) must not overwrite the connection
	// status of the current router. The callback updates state only while
	// a.router still points to the router that owns this tunnel.
	connStatus := func(status string) {
		a.mu.Lock()
		stillCurrent := a.router == router
		if stillCurrent {
			a.status = status
		}
		a.mu.Unlock()
		if stillCurrent {
			a.emitStatusAsync()
		}
	}
	tunnel := agent.TunnelClient{
		CloudURL:          config.CloudURL,
		DeviceID:          config.DeviceID,
		DeviceToken:       config.DeviceToken,
		BackendKind:       config.BackendKind,
		AgentVersion:      agent.Version,
		AgentPlatform:     agent.AgentPlatform(),
		DiagnosticEmitter: a.diagnostics,
		PiNotifyEmitter:   router.PiNotifyEmitter(),
		Quiesce:           quiesce,
		Handler:           router.Handle,
		EventHandler:      router.EventHandler(),
		OnDisconnect:      router.OnDisconnect,
		OnStatus:          connStatus,
		Logger:            a.logger,
	}
	go func() {
		if err := tunnel.Run(runCtx); err != nil {
			a.logger.Error("agent tunnel stopped with error", zap.Error(err))
		}
		cancelPi()
		// Stop opencode + detach Pi under lock; stop the blocking Pi reap
		// outside the lock to avoid deadlock.
		a.mu.Lock()
		stillCurrent := a.router == router
		var piToStop *agent.PiRuntime
		if stillCurrent {
			if mgr := a.router.OpencodeManager(); mgr != nil {
				mgr.SetStatusChange(nil)
			}
			piToStop = a.router.Stop()
			a.router = nil
		}
		a.mu.Unlock()
		if piToStop != nil {
			piToStop.Stop()
		}
		a.emitStatusAsync()
	}()
	return detached
}

// runtimeStateFor reports the connection status and whether the backend is
// supported by this build. runtimeAvailable here defaults to true; the
// frontend field is later refined with actual Pi readiness.
func runtimeStateFor(config agent.Config) (status string, runtimeAvailable bool) {
	if err := agent.ValidateConfig(config); err != nil {
		return "invalid_config", true
	}
	if config.CloudURL == "" || config.DeviceID == "" || config.DeviceToken == "" {
		return "not_configured", true
	}
	return "connecting", true
}

// runtimeAvailableForHybrid computes the frontend runtimeAvailable flag. It is
// true when OpenCode is supported/usable, or when Pi is ready. This keeps
// single-backend behavior compatible (opencode -> true, pi -> piReady) while
// hybrid reports true if either backend is usable.
func runtimeAvailableForHybrid(config agent.Config, defaultAvailable bool, piReady bool, opencodeSupported bool) bool {
	if opencodeSupported {
		return true
	}
	if protocol.SupportsPi(protocol.BackendKind(config.BackendKind)) {
		return piReady
	}
	return defaultAvailable
}

func (a *DesktopApp) shutdown(ctx context.Context) {
	a.logger.Info("agent desktop shutting down")
	// Signal the status worker to stop, then wait for it to drain outside the
	// lock. Using a separate close-only stop signal (not close(statusCh))
	// keeps emitStatusAsync panic-free: after statusStop closes, concurrent
	// callbacks hit the default branch and drop instead of panicking. Waiting
	// on statusDone without holding mu avoids blocking any in-flight handler
	// that might be invoking the callback concurrently.
	a.statusOnce.Do(func() { close(a.statusStop) })
	<-a.statusDone
	a.mu.Lock()
	var cancel context.CancelFunc
	if a.quiesce != nil {
		close(a.quiesce)
		a.quiesce = nil
	}
	if a.piCancel != nil {
		a.piCancel()
		a.piCancel = nil
	}
	if a.cancel != nil {
		cancel = a.cancel
		a.cancel = nil
	}
	var detached *agent.PiRuntime
	if a.router != nil {
		if mgr := a.router.OpencodeManager(); mgr != nil {
			mgr.SetStatusChange(nil)
		}
		detached = a.router.Stop()
		a.router = nil
	}
	if a.store != nil {
		_ = a.store.Close()
		a.store = nil
	}
	a.mu.Unlock()
	// Stop outside lock to avoid blocking reap under mutex.
	if detached != nil {
		detached.Stop()
	}
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), 500*time.Millisecond)
	a.diagnostics.WaitUntilDrained(drainCtx)
	cancelDrain()
	if cancel != nil {
		cancel()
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

func (a *DesktopApp) runUpdate(ctx context.Context) (UpdateCheckResult, error) {
	if UpdateURL == "" {
		return UpdateCheckResult{}, fmt.Errorf("this Agent installation has no update endpoint")
	}
	a.updateMu.Lock()
	if a.updateRunning {
		a.updateMu.Unlock()
		return UpdateCheckResult{}, fmt.Errorf("an update check is already running")
	}
	a.updateRunning = true
	a.updateMu.Unlock()
	defer func() {
		a.updateMu.Lock()
		a.updateRunning = false
		a.updateMu.Unlock()
	}()

	service := update.NewService()
	found, err := service.Check(ctx, UpdateURL, agent.Version)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	if !found {
		return UpdateCheckResult{Status: "up_to_date"}, nil
	}
	a.logger.Info("agent update found", zap.String("updateURL", UpdateURL))
	newPath, err := service.Download(ctx, func(progress update.Progress) {
		runtime.EventsEmit(ctx, "update-progress", progress)
	})
	if err != nil {
		a.logger.Error("agent update downloaded failed", zap.Error(err))
		runtime.EventsEmit(ctx, "update-progress", update.Progress{Stage: "error", Error: err.Error()})
		return UpdateCheckResult{}, err
	}
	a.logger.Info("agent update downloaded", zap.String("path", newPath))
	if err := updater.StartReplacement(newPath); err != nil {
		a.logger.Error("agent update replacement failed", zap.Error(err))
		runtime.EventsEmit(ctx, "update-progress", update.Progress{Stage: "error", Error: err.Error()})
		return UpdateCheckResult{}, err
	}
	// Trigger a graceful Wails shutdown so OnShutdown runs: it stops the router
	// and reaps the Pi bridge child before the process exits. The updater
	// binary (a copy of us) then replaces and restarts the binary.
	a.logger.Info("agent update: spawning updater and shutting down")
	runtime.Quit(ctx)
	return UpdateCheckResult{Status: "restarting"}, nil
}
