package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// BackendRouter owns the Pi runtime, the device-level direct data plane, and
// the Pi notification emitter. Pi is the only coding backend.
//
// Routing rules:
//   - stamped TargetPi -> PiRuntime
//   - stamped TargetAgent or a bare diagnostics path -> aggregate diagnostics
//   - empty target -> Pi (all remaining requests are Pi-shaped)
//
// The router uses an internal mutex to make Handle/Event/OnDisconnect/StartPi/
// getters and Stop safe to call concurrently. Stop waits for active backend
// calls to drain before detaching the Pi runtime, so later requests fail
// unavailable rather than racing with teardown.
type BackendRouter struct {
	config   Config
	logger   *zap.Logger
	pi       *PiRuntime
	direct   *DirectManager
	piNotify *PiNotifyEmitter

	mu      sync.Mutex
	stopped bool
	active  int
	drainCh chan struct{}
}

// NewBackendRouter builds the Pi router for the given config.
func NewBackendRouter(config Config, logger *zap.Logger) *BackendRouter {
	return NewBackendRouterWithDiagnostics(config, logger, nil)
}

// NewBackendRouterWithDiagnostics builds the router with a process-scoped
// best-effort diagnostic emitter.
func NewBackendRouterWithDiagnostics(config Config, logger *zap.Logger, diagnostics *DiagnosticEmitter) *BackendRouter {
	if logger == nil {
		logger = zap.L()
	}
	rt := &BackendRouter{config: config, logger: logger}
	piNotify := NewPiNotifyEmitter(logger)
	rt.piNotify = piNotify
	rt.pi = NewPiRuntimeWithObservability(config, logger, diagnostics, piNotify)
	// The direct data plane is device-scoped. NewDirectManager takes the
	// router as its backend, so the assignment must stay after pi is set.
	rt.direct = NewDirectManager(config.DeviceID, rt)
	rt.direct.Logger = logger
	rt.direct.SetPiNotify(piNotify)
	piNotify.BindLeaseSource(rt.direct.liveLeaseIDs)
	return rt
}

// PiNotifyEmitter 返回进程级的 Pi 通知上报器（ADR-0099），隧道循环从它取事件。
func (rt *BackendRouter) PiNotifyEmitter() *PiNotifyEmitter {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.piNotify
}

// SupportsPi reports whether the Pi runtime is present.
func (rt *BackendRouter) SupportsPi() bool {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return !rt.stopped && rt.pi != nil
}

// PiRuntime returns the Pi runtime (nil if absent or after Stop). The returned
// pointer is intended for status inspection only; use PiStatus for a safe
// snapshot.
func (rt *BackendRouter) PiRuntime() *PiRuntime {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.pi
}

// PiStatus returns a snapshot of the Pi runtime's status, or a stopped
// sentinel when Pi is absent or the router has stopped.
func (rt *BackendRouter) PiStatus() PiRuntimeStatus {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.stopped || rt.pi == nil {
		return PiRuntimeStatus{State: PiStateStopped}
	}
	return rt.pi.Status()
}

// ListPiModels safely keeps the router generation alive while the local
// desktop settings UI reads the Pi model catalog.
func (rt *BackendRouter) ListPiModels(ctx context.Context) ([]protocol.PiModel, error) {
	rt.mu.Lock()
	if rt.stopped || rt.pi == nil {
		rt.mu.Unlock()
		return nil, errors.New("pi runtime is unavailable")
	}
	rt.active++
	pi := rt.pi
	rt.mu.Unlock()
	defer rt.decrementActive()
	return pi.ListModels(ctx)
}

// SetPiApprovalReviewer applies new Pi approval reviewer settings to the live
// sidecar without restarting the tunnel. It reports whether a Pi runtime was
// present to update.
func (rt *BackendRouter) SetPiApprovalReviewer(enabled bool, providerID, modelID string, timeoutSeconds, maxConcurrent, maxQueued int) (bool, error) {
	rt.mu.Lock()
	if rt.stopped || rt.pi == nil {
		rt.mu.Unlock()
		return false, nil
	}
	rt.active++
	pi := rt.pi
	rt.mu.Unlock()
	defer rt.decrementActive()
	return true, pi.SetApprovalReviewer(enabled, providerID, modelID, timeoutSeconds, maxConcurrent, maxQueued)
}

// Handle dispatches a tunnel request. Direct control paths are device-scoped,
// so they are answered before backend dispatch.
func (rt *BackendRouter) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "agent is stopping"}, nil
	}
	rt.active++
	direct := rt.direct
	pi := rt.pi
	rt.mu.Unlock()
	defer rt.decrementActive()

	if isDirectControlPath(request) && direct != nil {
		return direct.Handle(ctx, request)
	}

	target, err := rt.resolveTarget(request)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: err.Error()}, nil
	}
	switch target {
	case protocol.RouteTargetPi:
		if pi == nil {
			return rt.unavailable(request.ID, "pi backend is not available"), nil
		}
		return pi.Handle(ctx, request)
	case protocol.RouteTargetAgent:
		return rt.handleAgent(ctx, request)
	default:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unsupported route target"}, nil
	}
}

// HandleDirect serves one request that arrived over a direct data channel. The
// lease already authorized the scope, so this dispatches without re-entering
// the direct manager.
func (rt *BackendRouter) HandleDirect(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "agent is stopping"}, nil
	}
	rt.active++
	pi := rt.pi
	rt.mu.Unlock()
	defer rt.decrementActive()

	if request.Target != protocol.RouteTargetPi {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unsupported direct target"}, nil
	}
	if pi == nil {
		return rt.unavailable(request.ID, "pi backend is not available"), nil
	}
	return pi.Handle(ctx, request)
}

// SubscribeDirectEvents serves one event subscription that arrived over a
// direct data channel.
func (rt *BackendRouter) SubscribeDirectEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return errors.New("agent is stopping")
	}
	rt.active++
	pi := rt.pi
	rt.mu.Unlock()
	defer rt.decrementActive()

	if request.Target != protocol.RouteTargetPi {
		return errors.New("unsupported direct event target")
	}
	if pi == nil {
		return errors.New("pi events unavailable")
	}
	return pi.SubscribeEvents(ctx, request, emit)
}

// isDirectControlPath reports whether a tunnel request is a device-scoped direct
// control message rather than a backend request.
func isDirectControlPath(request protocol.Envelope) bool {
	if request.Method != http.MethodPost {
		return false
	}
	switch request.Path {
	case protocol.DirectOfferPath, protocol.DirectRenewPath, protocol.DirectClosePath:
		return true
	}
	return false
}

// decrementActive tracks in-flight Handle calls so Stop can wait for them to
// drain.
func (rt *BackendRouter) decrementActive() {
	rt.mu.Lock()
	rt.active--
	if rt.stopped && rt.active == 0 {
		select {
		case rt.drainCh <- struct{}{}:
		default:
		}
	}
	rt.mu.Unlock()
}

// resolveTarget maps an envelope to a route target. A non-empty stamped target
// is trusted (after validation); an empty target falls back to path-based
// routing.
func (rt *BackendRouter) resolveTarget(request protocol.Envelope) (protocol.RouteTarget, error) {
	if request.Target != "" {
		if !protocol.IsValidRouteTarget(request.Target) {
			return "", fmt.Errorf("invalid route target %q", request.Target)
		}
		return request.Target, nil
	}
	return rt.resolveEmptyTarget(request)
}

// resolveEmptyTarget performs path-based compatibility routing for envelopes
// without a stamped target. Diagnostics go to the aggregate; all other
// requests are Pi requests.
func (rt *BackendRouter) resolveEmptyTarget(request protocol.Envelope) (protocol.RouteTarget, error) {
	if isDiagnosticsPath(request) {
		return protocol.RouteTargetAgent, nil
	}
	return protocol.RouteTargetPi, nil
}

// isDiagnosticsPath reports whether the request is one of the two aggregate
// diagnostics endpoints.
func isDiagnosticsPath(request protocol.Envelope) bool {
	if request.Method != http.MethodGet {
		return false
	}
	return request.Path == "/cm/backend-capabilities" || request.Path == "/global/health"
}

// handleAgent serves aggregate diagnostics. It requires an exact bare GET of
// one of the two diagnostics paths; anything else fails closed. Body, query,
// project claims, headers and event/subscription ids are all rejected so a
// forged or confused request can never slip through. TimeoutMS is trusted when
// stamped by Cloud (it derives from the authenticated tunnel's context
// deadline) and is therefore allowed to be nonzero here.
func (rt *BackendRouter) handleAgent(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if request.Method != http.MethodGet {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusMethodNotAllowed, OK: false, Error: "agent diagnostics require GET"}, nil
	}
	if len(request.Body) > 0 || request.Query != "" || len(request.Headers) > 0 || request.ProjectPath != "" || request.ProjectID != "" || request.Event != "" || request.SubscriptionID != "" {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "agent diagnostics request must be bare"}, nil
	}
	switch request.Path {
	case "/cm/backend-capabilities":
		return rt.aggregateBackendCapabilities(request)
	case "/global/health":
		return rt.aggregateGlobalHealth(request)
	default:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "agent does not support this request"}, nil
	}
}

// aggregateBackendCapabilities reports the Pi backend and the sidecar's
// validated capabilities verbatim.
func (rt *BackendRouter) aggregateBackendCapabilities(request protocol.Envelope) (protocol.Envelope, error) {
	resp := backendCapabilities{}
	if rt.pi != nil {
		resp.Backends = append(resp.Backends, "pi")
		if status := rt.pi.Status(); status.Capabilities != nil {
			resp.Pi = status.Capabilities
		}
	}
	body, err := json.Marshal(resp)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusInternalServerError, OK: false, Error: "marshal capabilities failed"}, nil
	}
	return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: json.RawMessage(body)}, nil
}

// aggregateGlobalHealth reports the Pi backend plus a degraded flag.
func (rt *BackendRouter) aggregateGlobalHealth(request protocol.Envelope) (protocol.Envelope, error) {
	resp := routerHealth{Degraded: false}
	if rt.pi != nil {
		resp.Pi = rt.piHealth()
		if !resp.Pi.Healthy {
			resp.Degraded = true
		}
	}
	body, err := json.Marshal(resp)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusInternalServerError, OK: false, Error: "marshal health failed"}, nil
	}
	return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: json.RawMessage(body)}, nil
}

func (rt *BackendRouter) piHealth() *backendHealth {
	h := &backendHealth{Status: "unknown"}
	if rt.pi == nil {
		return h
	}
	status := rt.pi.Status()
	switch status.State {
	case PiStateReady:
		h.Available = true
		h.Running = true
		h.Healthy = true
		h.Status = "ready"
	case PiStateStarting:
		h.Status = "starting"
	case PiStateUnhealthy:
		h.Status = "unhealthy"
	case PiStateNotConfigured:
		h.Status = "not_configured"
	default:
		h.Status = "stopped"
	}
	return h
}

// EventHandler routes event subscriptions to Pi. The returned wrapper
// participates in the router's active-call lifecycle: each invocation checks
// whether the router has stopped and, if not, active-counts the call so Stop
// waits for in-flight subscriptions to drain.
func (rt *BackendRouter) EventHandler() EventHandler {
	rt.mu.Lock()
	if rt.stopped || rt.pi == nil {
		rt.mu.Unlock()
		return nil
	}
	rt.mu.Unlock()

	return func(ctx context.Context, env protocol.Envelope, emit func(protocol.Envelope) error) error {
		rt.mu.Lock()
		if rt.stopped {
			rt.mu.Unlock()
			return nil
		}
		rt.active++
		rt.mu.Unlock()
		defer rt.decrementActive()
		rt.mu.Lock()
		pi := rt.pi
		rt.mu.Unlock()
		if env.Target == protocol.RouteTargetPi && pi != nil {
			return pi.SubscribeEvents(ctx, env, emit)
		}
		return fmt.Errorf("unsupported event target")
	}
}

// OnDisconnect closes direct leases. The CloseAll call participates in the
// active-call lifecycle so Stop waits for it to finish.
func (rt *BackendRouter) OnDisconnect() {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return
	}
	rt.active++
	direct := rt.direct
	rt.mu.Unlock()

	if direct != nil {
		direct.CloseAll()
	}

	rt.mu.Lock()
	rt.active--
	if rt.stopped && rt.active == 0 {
		select {
		case rt.drainCh <- struct{}{}:
		default:
		}
	}
	rt.mu.Unlock()
}

// StartPi launches the Pi sidecar asynchronously and returns its readiness
// channel. The call participates in the active-call lifecycle so Stop waits
// for it to return before detaching the runtime.
func (rt *BackendRouter) StartPi(ctx context.Context) (<-chan struct{}, error) {
	rt.mu.Lock()
	if rt.stopped || rt.pi == nil {
		rt.mu.Unlock()
		return nil, nil
	}
	rt.active++
	pi := rt.pi
	rt.mu.Unlock()

	ch, err := pi.StartAsync(ctx)

	rt.mu.Lock()
	rt.active--
	if rt.stopped && rt.active == 0 {
		select {
		case rt.drainCh <- struct{}{}:
		default:
		}
	}
	rt.mu.Unlock()

	return ch, err
}

// Stop closes direct leases, then detaches the Pi runtime so the caller can
// stop it outside any lock. It waits for active backend calls to drain first.
// Stop is idempotent: subsequent calls return nil.
func (rt *BackendRouter) Stop() *PiRuntime {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return nil
	}
	rt.stopped = true
	if rt.active > 0 {
		rt.drainCh = make(chan struct{}, 1)
		drainCh := rt.drainCh
		rt.mu.Unlock()
		<-drainCh
		rt.mu.Lock()
	}
	direct := rt.direct
	pi := rt.pi
	// Detach the direct manager so a later Handle cannot serve a stopped router.
	rt.direct = nil
	rt.pi = nil
	rt.mu.Unlock()

	if direct != nil {
		direct.CloseAll()
	}
	return pi
}

func (rt *BackendRouter) unavailable(id, msg string) protocol.Envelope {
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: msg}
}

// backendCapabilities is the GET /cm/backend-capabilities body.
type backendCapabilities struct {
	Backends []string               `json:"backends"`
	Pi       *PiRuntimeCapabilities `json:"pi,omitempty"`
}

// routerHealth is the GET /global/health body.
type routerHealth struct {
	Degraded bool           `json:"degraded"`
	Pi       *backendHealth `json:"pi,omitempty"`
}

type backendHealth struct {
	Available bool   `json:"available"`
	Healthy   bool   `json:"healthy"`
	Running   bool   `json:"running,omitempty"`
	Status    string `json:"status,omitempty"`
	Error     string `json:"error,omitempty"`
}
