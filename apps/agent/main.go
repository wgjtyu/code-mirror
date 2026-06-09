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
	"code-mirror/apps/agent/internal/update"
	"code-mirror/apps/agent/internal/updater"
	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

var (
	BuildTime = "dev"
	GitTag    = "dev"
)

//go:embed all:frontend/dist
var assets embed.FS

type DesktopApp struct {
	ctx    context.Context
	mu     sync.Mutex
	config agent.Config
	cancel context.CancelFunc
}

func NewDesktopApp() *DesktopApp {
	return &DesktopApp{config: agent.LoadConfig()}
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

	return map[string]any{
		"cloudUrl":       a.config.CloudURL,
		"deviceId":       a.config.DeviceID,
		"hasDeviceToken": a.config.DeviceToken != "",
		"workspaceRoots": a.config.WorkspaceRoots,
		"configured":     a.config.CloudURL != "" && a.config.DeviceID != "" && a.config.DeviceToken != "",
	}
}

func (a *DesktopApp) GetConfig() agent.Config {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.config
}

func (a *DesktopApp) SaveConfig(config agent.Config) error {
	if err := agent.SaveConfig(config); err != nil {
		return err
	}

	a.mu.Lock()
	a.config = agent.LoadConfig()
	a.restartLocked()
	a.mu.Unlock()
	return nil
}

func (a *DesktopApp) ConfigPath() (string, error) {
	return agent.ConfigPath()
}

func (a *DesktopApp) startup(ctx context.Context) {
	a.mu.Lock()
	a.ctx = ctx
	a.restartLocked()
	a.mu.Unlock()
}

func (a *DesktopApp) restartLocked() {
	if a.cancel != nil {
		a.cancel()
		a.cancel = nil
	}
	if a.ctx == nil {
		return
	}

	runCtx, cancel := context.WithCancel(a.ctx)
	a.cancel = cancel
	config := a.config

	if config.AutoUpdate && config.UpdateURL != "" {
		go a.checkUpdate(runCtx, config.UpdateURL)
	}

	if config.CloudURL == "" || config.DeviceID == "" || config.DeviceToken == "" {
		return
	}

	manager := agent.NewOpencodeManager(config)
	proxy := &agent.OpencodeProxy{Manager: manager}
	tunnel := agent.TunnelClient{
		CloudURL:    config.CloudURL,
		DeviceID:    config.DeviceID,
		DeviceToken: config.DeviceToken,
		Handler:     proxy.Handle,
	}
	go func() { _ = tunnel.Run(runCtx) }()
}

func (a *DesktopApp) shutdown(ctx context.Context) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.cancel != nil {
		a.cancel()
	}
}

func main() {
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

	app := NewDesktopApp()
	err := wails.Run(&options.App{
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
		println("Error:", err.Error())
	}
}

func (a *DesktopApp) checkUpdate(ctx context.Context, updateURL string) {
	time.Sleep(5 * time.Second)
	service := update.NewService()
	found, err := service.Check(ctx, updateURL, agent.Version)
	if err != nil || !found {
		return
	}
	newPath, err := service.Download(ctx, func(progress update.Progress) {
		runtime.EventsEmit(ctx, "update-progress", progress)
	})
	if err != nil {
		runtime.EventsEmit(ctx, "update-progress", update.Progress{Stage: "error", Error: err.Error()})
		return
	}
	_ = updater.StartReplacement(newPath)
}
