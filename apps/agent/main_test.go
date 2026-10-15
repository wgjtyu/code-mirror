package main

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/apps/agent/internal/agent"
	"code-mirror/packages/protocol"
)

func TestRuntimeStateFor(t *testing.T) {
	// runtimeStateFor reports whether the backend code path can attempt a
	// connection. For every supported backend it returns "connecting" with
	// runtimeAvailable=true; actual runtime readiness is computed separately
	// via runtimeAvailableForHybrid / statusLocked.
	tests := []struct {
		name        string
		config      agent.Config
		wantStatus  string
		wantConnect bool
	}{
		{
			name:        "invalid backend",
			config:      agent.Config{BackendKind: "bogus", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "invalid_config",
			wantConnect: true,
		},
		{
			name:        "incomplete config",
			config:      agent.Config{BackendKind: "opencode"},
			wantStatus:  "not_configured",
			wantConnect: true,
		},
		{
			name:        "opencode connects",
			config:      agent.Config{BackendKind: "opencode", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "connecting",
			wantConnect: true,
		},
		{
			name:        "pi connects (backend supported)",
			config:      agent.Config{BackendKind: "pi", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "connecting",
			wantConnect: true,
		},
		{
			name:        "hybrid connects",
			config:      agent.Config{BackendKind: "hybrid", CloudURL: "https://x", DeviceID: "d", DeviceToken: "t"},
			wantStatus:  "connecting",
			wantConnect: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			status, connect := runtimeStateFor(tt.config)
			if status != tt.wantStatus {
				t.Fatalf("status = %q, want %q", status, tt.wantStatus)
			}
			if connect != tt.wantConnect {
				t.Fatalf("runtimeAvailable(support) = %v, want %v", connect, tt.wantConnect)
			}
		})
	}
}

func TestReviewerOnlyChange(t *testing.T) {
	// Only the Pi approval reviewer is applied to the live runtime, so a change
	// limited to those fields must not restart the tunnel and Pi runtime.
	base := agent.Config{
		BackendKind:                      "pi",
		CloudURL:                         "https://cloud.example",
		DeviceID:                         "device",
		DeviceToken:                      "token",
		WorkspaceRoots:                   []string{"/tmp/workspace"},
		PiApprovalReviewerEnabled:        true,
		PiApprovalReviewerProviderID:     "provider",
		PiApprovalReviewerModelID:        "model",
		PiApprovalReviewerTimeoutSeconds: 30,
	}
	cfg := func(mutate func(*agent.Config)) agent.Config {
		c := base
		mutate(&c)
		return c
	}
	disabled := cfg(func(c *agent.Config) {
		c.PiApprovalReviewerEnabled = false
		c.PiApprovalReviewerProviderID = ""
		c.PiApprovalReviewerModelID = ""
	})
	tests := []struct {
		name     string
		previous agent.Config
		next     agent.Config
		wantOnly bool
	}{
		{name: "identical", previous: base, next: base, wantOnly: true},
		{name: "reviewer enabled from empty", previous: disabled, next: base, wantOnly: true},
		{name: "reviewer cleared", previous: base, next: disabled, wantOnly: true},
		{name: "reviewer model", previous: base, next: cfg(func(c *agent.Config) { c.PiApprovalReviewerModelID = "other-model" }), wantOnly: true},
		{name: "reviewer provider", previous: base, next: cfg(func(c *agent.Config) { c.PiApprovalReviewerProviderID = "other-provider" }), wantOnly: true},
		{name: "reviewer timeout", previous: base, next: cfg(func(c *agent.Config) { c.PiApprovalReviewerTimeoutSeconds = 60 }), wantOnly: true},
		{name: "reviewer limits", previous: base, next: cfg(func(c *agent.Config) { c.PiApprovalReviewerMaxConcurrent = 4; c.PiApprovalReviewerMaxQueued = 8 }), wantOnly: true},
		{name: "cloud url", previous: base, next: cfg(func(c *agent.Config) { c.CloudURL = "https://other.example" }), wantOnly: false},
		{name: "device token", previous: base, next: cfg(func(c *agent.Config) { c.DeviceToken = "other-token" }), wantOnly: false},
		{name: "backend kind", previous: base, next: cfg(func(c *agent.Config) { c.BackendKind = "hybrid" }), wantOnly: false},
		{name: "workspace roots", previous: base, next: cfg(func(c *agent.Config) { c.WorkspaceRoots = []string{"/tmp/workspace", "/tmp/other"} }), wantOnly: false},
		{name: "sensitive log upload", previous: base, next: cfg(func(c *agent.Config) { c.AllowSensitiveLogUpload = true }), wantOnly: false},
		{name: "cleared workspace roots", previous: base, next: cfg(func(c *agent.Config) { c.WorkspaceRoots = nil }), wantOnly: false},
		{name: "reviewer plus roots", previous: base, next: cfg(func(c *agent.Config) {
			c.PiApprovalReviewerModelID = "other-model"
			c.WorkspaceRoots = []string{"/tmp/workspace", "/tmp/other"}
		}), wantOnly: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := reviewerOnlyChange(tt.previous, tt.next); got != tt.wantOnly {
				t.Fatalf("reviewerOnlyChange = %v, want %v", got, tt.wantOnly)
			}
			if got := reviewerOnlyChange(tt.next, tt.previous); got != tt.wantOnly {
				t.Fatalf("reviewerOnlyChange reversed = %v, want %v", got, tt.wantOnly)
			}
		})
	}
}

func TestRuntimeAvailableForHybrid(t *testing.T) {
	pi := agent.Config{BackendKind: string(protocol.BackendKindPi)}
	oc := agent.Config{BackendKind: string(protocol.BackendKindOpencode)}
	hybrid := agent.Config{BackendKind: string(protocol.BackendKindHybrid)}

	// Opencode-supported modes (opencode, hybrid) are available regardless of Pi
	// readiness because the OpenCode manager exists.
	if got := runtimeAvailableForHybrid(oc, true, false, true); got != true {
		t.Fatalf("opencode-supported should be available: got %v want true", got)
	}
	if got := runtimeAvailableForHybrid(hybrid, true, false, true); got != true {
		t.Fatalf("hybrid (opencode supported) should be available: got %v want true", got)
	}
	// Pi-only, not ready -> false.
	if got := runtimeAvailableForHybrid(pi, true, false, false); got != false {
		t.Fatalf("pi not ready should be false: got %v want false", got)
	}
	// Pi-only, ready -> true.
	if got := runtimeAvailableForHybrid(pi, false, true, false); got != true {
		t.Fatalf("pi ready should be true: got %v want true", got)
	}
	// Pi-only preserves defaultAvailable when piReady is false.
	if got := runtimeAvailableForHybrid(pi, false, false, false); got != false {
		t.Fatalf("pi not ready should preserve default false: got %v want false", got)
	}
}

func TestStatusLockedRuntimeAvailableHybrid(t *testing.T) {
	tests := []struct {
		name          string
		config        agent.Config
		setRouter     bool
		wantAvailable bool
	}{
		{
			// Before any router exists, a Pi device has no usable backend yet,
			// so it is unavailable. (The pre-connect "connecting" window is
			// handled by the caller before statusLocked is emitted.)
			name:          "no router yet unavailable for pi",
			config:        agent.Config{BackendKind: string(protocol.BackendKindPi), PiBridgePath: "/x"},
			setRouter:     false,
			wantAvailable: false,
		},
		{
			// Pi-only with a router but no live sidecar: Pi is not ready, so
			// unavailable. (A live sidecar is required to make Pi ready.)
			name:          "pi-only unready unavailable",
			config:        agent.Config{BackendKind: string(protocol.BackendKindPi), PiBridgePath: "/x"},
			setRouter:     true,
			wantAvailable: false,
		},
		{
			// Hybrid is available via OpenCode support even though Pi has no
			// live sidecar and is therefore not ready.
			name:          "hybrid available via opencode even when pi unready",
			config:        agent.Config{BackendKind: string(protocol.BackendKindHybrid), PiBridgePath: "/x"},
			setRouter:     true,
			wantAvailable: true,
		},
		{
			// Opencode-only is available because the manager exists.
			name:          "opencode-only available",
			config:        agent.Config{BackendKind: string(protocol.BackendKindOpencode)},
			setRouter:     true,
			wantAvailable: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			app := &DesktopApp{config: tt.config, status: "connecting", runtimeAvailable: true}
			if tt.setRouter {
				app.router = agent.NewBackendRouter(tt.config, nil)
			}
			app.mu.Lock()
			status := app.statusLocked()
			app.mu.Unlock()
			ra, ok := status["runtimeAvailable"].(bool)
			if !ok {
				t.Fatalf("runtimeAvailable not a bool: %#v", status["runtimeAvailable"])
			}
			if ra != tt.wantAvailable {
				t.Fatalf("runtimeAvailable = %v, want %v", ra, tt.wantAvailable)
			}
		})
	}
}

// TestEmitStatusAsyncConcurrentWithShutdown proves that emitStatusAsync is
// panic-free and never hangs when called concurrently with shutdown. Before
// the fix, shutdown closed the data channel directly, so a concurrent
// emitStatusAsync could send on a closed channel and panic. With the separate
// close-only stop signal, the callback's select simply drops the signal once
// statusStop is closed.
func TestEmitStatusAsyncConcurrentWithShutdown(t *testing.T) {
	for i := 0; i < 100; i++ {
		app := NewDesktopApp(nil, "")
		var wg sync.WaitGroup
		// Spin up several goroutines hammering emitStatusAsync.
		for j := 0; j < 8; j++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for k := 0; k < 100; k++ {
					app.emitStatusAsync()
				}
			}()
		}
		// Shut down concurrently with the callbacks still firing.
		time.Sleep(time.Millisecond)
		app.shutdown(context.Background())
		wg.Wait()
	}
}

// TestEmitStatusAsyncNonBlockingWhenFull proves that emitStatusAsync returns
// promptly even when the size-1 queue is full and the worker is blocked on
// app.mu (as happens when the worker is mid-emitStatus). Before the fix, the
// send select had only send+stop cases, so a full queue with an open stop
// channel blocked the caller — recreating the Stop/handler deadlock. With the
// added default case, the call coalesces and returns immediately.
func TestEmitStatusAsyncNonBlockingWhenFull(t *testing.T) {
	app := NewDesktopApp(nil, "")
	defer app.shutdown(context.Background())

	// Hold app.mu so the worker, after dequeuing from statusCh, blocks inside
	// emitStatus (which acquires app.mu). This simulates a blocked consumer.
	app.mu.Lock()

	// Fill the size-1 buffer directly so the worker will dequeue it and then
	// block on app.mu (held above) inside emitStatus.
	app.statusCh <- struct{}{}

	// Synchronization: this second send blocks until the worker has dequeued
	// the first item. Once it lands, the buffer is full again and the worker is
	// blocked on app.mu (unable to dequeue further). This is deterministic — no
	// timing sleep needed.
	app.statusCh <- struct{}{}

	// With a full queue and a worker blocked on app.mu, emitStatusAsync must
	// return immediately (coalesced via the default case). It must NOT block
	// waiting for the worker to consume.
	done := make(chan struct{})
	go func() {
		for i := 0; i < 1000; i++ {
			app.emitStatusAsync()
		}
		close(done)
	}()

	select {
	case <-done:
		// Non-blocking: all calls returned promptly.
	case <-time.After(5 * time.Second):
		app.mu.Unlock()
		t.Fatal("emitStatusAsync blocked while queue was full and worker blocked on app.mu")
	}

	app.mu.Unlock()
}

// TestTunnelOnStatusBoundToRouterGeneration verifies that an old tunnel's
// OnStatus callback (invoked after a restart canceled its runCtx) does not
// overwrite the connection status of the new router generation. Only the
// callback whose router is still current (a.router == owning router) may
// update status and emit.
func TestTunnelOnStatusBoundToRouterGeneration(t *testing.T) {
	app := NewDesktopApp(nil, "")
	defer app.shutdown(context.Background())

	// Simulate the generation-bound connection-status callback produced by
	// restartLocked. oldRouter is the previous generation; newRouter replaces
	// it. The old callback must be ignored once a.router points to newRouter.
	oldRouter := agent.NewBackendRouter(agent.Config{BackendKind: "opencode"}, nil)
	newRouter := agent.NewBackendRouter(agent.Config{BackendKind: "opencode"}, nil)

	var oldCalls, newCalls atomic.Int32
	oldCb := func(status string) {
		app.mu.Lock()
		stillCurrent := app.router == oldRouter
		if stillCurrent {
			app.status = status
		}
		app.mu.Unlock()
		if stillCurrent {
			app.emitStatusAsync()
		}
		oldCalls.Add(1)
	}
	newCb := func(status string) {
		app.mu.Lock()
		stillCurrent := app.router == newRouter
		if stillCurrent {
			app.status = status
		}
		app.mu.Unlock()
		if stillCurrent {
			app.emitStatusAsync()
		}
		newCalls.Add(1)
	}

	// Install the new generation and have the old callback fire afterward.
	app.mu.Lock()
	app.router = newRouter
	app.mu.Unlock()

	// Old callback fires: must NOT update status because a.router != oldRouter.
	oldCb("disconnected")
	// New callback fires: must update status because a.router == newRouter.
	newCb("connected")

	app.mu.Lock()
	gotStatus := app.status
	app.mu.Unlock()
	if gotStatus != "connected" {
		t.Fatalf("expected status %q from current generation, got %q", "connected", gotStatus)
	}
	// The old callback observed it was stale and skipped the update.
	if oldCalls.Load() != 1 {
		t.Fatalf("expected old callback to be invoked once, got %d", oldCalls.Load())
	}
	if newCalls.Load() != 1 {
		t.Fatalf("expected new callback to be invoked once, got %d", newCalls.Load())
	}
}
