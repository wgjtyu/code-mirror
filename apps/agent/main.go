package main

import (
	"context"
	"embed"
	"fmt"
	"os"
	"strconv"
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
	return map[string]any{
		"cloudUrl":       a.config.CloudURL,
		"deviceId":       a.config.DeviceID,
		"hasDeviceToken": a.config.DeviceToken != "",
		"workspaceRoots": a.config.WorkspaceRoots,
	}
}

func (a *DesktopApp) startup(ctx context.Context) {
	runCtx, cancel := context.WithCancel(ctx)
	a.cancel = cancel

	if a.config.AutoUpdate && a.config.UpdateURL != "" {
		go a.checkUpdate(runCtx)
	}

	if a.config.CloudURL == "" || a.config.DeviceID == "" || a.config.DeviceToken == "" {
		return
	}

	manager := agent.NewOpencodeManager(a.config)
	proxy := &agent.OpencodeProxy{Manager: manager}
	tunnel := agent.TunnelClient{
		CloudURL:    a.config.CloudURL,
		DeviceID:    a.config.DeviceID,
		DeviceToken: a.config.DeviceToken,
		Handler:     proxy.Handle,
	}
	go func() { _ = tunnel.Run(runCtx) }()
}

func (a *DesktopApp) shutdown(ctx context.Context) {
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

func (a *DesktopApp) checkUpdate(ctx context.Context) {
	time.Sleep(5 * time.Second)
	service := update.NewService()
	found, err := service.Check(ctx, a.config.UpdateURL, agent.Version)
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
