package main

import (
	"context"
	"embed"
	"fmt"

	"code-mirror/apps/agent/internal/agent"
	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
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
	if a.config.CloudURL == "" || a.config.DeviceID == "" || a.config.DeviceToken == "" {
		return
	}

	runCtx, cancel := context.WithCancel(ctx)
	a.cancel = cancel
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
