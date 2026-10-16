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

// BackendRouter is the focused composite/router abstraction that owns the
// OpenCode and Pi runtimes and dispatches each tunnel request to the correct
// backend. It replaces the fragile path switches that previously lived in the
// CLI and desktop entrypoints with one shared composition.
//
// Routing rules (see ADR-0053):
//   - TargetPi       -> PiRuntime only
//   - TargetOpencode -> DirectManager / OpenCode only
//   - TargetAgent    -> aggregate diagnostics
//   - invalid target -> fail closed
//   - empty target   -> path-based compatibility routing:
//     POST /cm/coding-agent -> Pi
//     OpenCode direct/control/event paths -> OpenCode
//     ambiguous diagnostics (/cm/backend-capabilities, /global/health) ->
//     deterministic aggregate behavior in hybrid mode, single backend otherwise.
//
// The router uses an internal mutex to make Handle/Event/OnDisconnect/StartPi/
// getters and Stop safe to call concurrently. Stop waits for active backend
// calls to drain before detaching the Pi runtime, so later requests fail
// unavailable rather than racing with teardown.
type BackendRouter struct {
	config   Config
	logger   *zap.Logger
	opencode *opencodeBackend
	pi       *PiRuntime
	// direct 是设备级直连数据面。它不隶属于某个后端，因此一条 Cloud 签发的
	// 租约可以同时服务 OpenCode 和 Pi（ADR-0094）。
	direct *DirectManager
	// piNotify 是进程级的 Pi 通知上报器（ADR-0099）。
	piNotify *PiNotifyEmitter

	mu      sync.Mutex
	stopped bool
	active  int
	drainCh chan struct{}
}

type opencodeBackend struct {
	manager *OpencodeManager
	proxy   *OpencodeProxy
}

// NewBackendRouter builds the composite for the given config. The opencode and
// pi fields are nil when the corresponding backend is not enabled, which makes
// routing fail closed for requests targeting an absent backend.
func NewBackendRouter(config Config, logger *zap.Logger) *BackendRouter {
	return NewBackendRouterWithDiagnostics(config, logger, nil)
}

// NewBackendRouterWithDiagnostics builds the composite with a process-scoped
// best-effort diagnostic emitter.
func NewBackendRouterWithDiagnostics(config Config, logger *zap.Logger, diagnostics *DiagnosticEmitter) *BackendRouter {
	if logger == nil {
		logger = zap.L()
	}
	rt := &BackendRouter{config: config, logger: logger}
	piNotify := NewPiNotifyEmitter(logger)
	rt.piNotify = piNotify
	if protocol.SupportsOpencode(protocol.BackendKind(config.BackendKind)) {
		manager := NewOpencodeManager(config, logger)
		proxy := &OpencodeProxy{Manager: manager}
		rt.opencode = &opencodeBackend{manager: manager, proxy: proxy}
	}
	if protocol.SupportsPi(protocol.BackendKind(config.BackendKind)) {
		rt.pi = NewPiRuntimeWithObservability(config, logger, diagnostics, piNotify)
	}
	// The direct data plane is device-scoped and needs at least one backend to
	// dispatch to. NewDirectManager takes the router as its backend, so the
	// assignment below must stay after the backend fields are set.
	rt.direct = NewDirectManager(config.DeviceID, rt)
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

// SupportsOpencode reports whether the OpenCode runtime is present.
func (rt *BackendRouter) SupportsOpencode() bool {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return !rt.stopped && rt.opencode != nil
}

// SupportsPi reports whether the Pi runtime is present.
func (rt *BackendRouter) SupportsPi() bool {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return !rt.stopped && rt.pi != nil
}

// OpencodeManager returns the OpenCode manager (nil if absent).
func (rt *BackendRouter) OpencodeManager() *OpencodeManager {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.stopped || rt.opencode == nil {
		return nil
	}
	return rt.opencode.manager
}

// PiRuntime returns the Pi runtime (nil if absent or after Stop). The
// returned pointer is intended for status inspection (Status/IsReady) and
// pointer-identity checks only; it must not be used to invoke operations such
// as Handle or Start after the router has stopped. For a safe status snapshot
// that does not expose the runtime, use PiStatus.
func (rt *BackendRouter) PiRuntime() *PiRuntime {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.pi
}

// PiStatus returns a snapshot of the Pi runtime's status, or a stopped
// sentinel when Pi is absent or the router has stopped. Unlike PiRuntime, this
// does not expose the runtime pointer and is safe to call at any time.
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
// sidecar. The reviewer is read for each approval, so a settings change
// takes effect immediately without restarting the tunnel or the sidecar, which
// would drop running sessions. It reports whether a Pi runtime was present to
// update; a stopped or absent runtime needs no update because the next start
// reads the persisted configuration.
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

// Handle dispatches a tunnel request to the correct backend. Direct control
// paths are device-scoped rather than backend-scoped, so they are answered
// before target dispatch.
func (rt *BackendRouter) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "agent is stopping"}, nil
	}
	rt.active++
	direct := rt.direct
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
		rt.mu.Lock()
		pi := rt.pi
		rt.mu.Unlock()
		if pi == nil {
			return rt.unavailable(request.ID, "pi backend is not available"), nil
		}
		return pi.Handle(ctx, request)
	case protocol.RouteTargetOpencode:
		rt.mu.Lock()
		oc := rt.opencode
		rt.mu.Unlock()
		if oc == nil {
			return rt.unavailable(request.ID, "opencode backend is not available"), nil
		}
		// 中继以前总是收到信封，所以后端错误也必须是一个错误信封，而不是把内部
		// 错误文本变成隧道级错误。
		response, err := oc.proxy.Handle(ctx, request)
		if err != nil {
			return relayBackendError(request.ID, "opencode request failed"), nil
		}
		return response, nil
	case protocol.RouteTargetAgent:
		return rt.handleAgent(ctx, request)
	default:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unsupported route target"}, nil
	}
}

// HandleDirect serves one request that arrived over a direct data channel. The
// lease already authorized the scope, so this dispatches by target without
// re-entering the direct manager.
func (rt *BackendRouter) HandleDirect(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "agent is stopping"}, nil
	}
	rt.active++
	pi, oc := rt.pi, rt.opencode
	rt.mu.Unlock()
	defer rt.decrementActive()

	switch request.Target {
	case protocol.RouteTargetPi:
		if pi == nil {
			return rt.unavailable(request.ID, "pi backend is not available"), nil
		}
		return pi.Handle(ctx, request)
	case protocol.RouteTargetOpencode:
		if oc == nil {
			return rt.unavailable(request.ID, "opencode backend is not available"), nil
		}
		return oc.proxy.Handle(ctx, request)
	default:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unsupported direct target"}, nil
	}
}

// SubscribeDirectEvents serves one event subscription that arrived over a direct
// data channel. Pi and OpenCode keep independent streams and cursor domains, so
// the stream follows the subscription target.
func (rt *BackendRouter) SubscribeDirectEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	rt.mu.Lock()
	if rt.stopped {
		rt.mu.Unlock()
		return errors.New("agent is stopping")
	}
	rt.active++
	pi, oc := rt.pi, rt.opencode
	rt.mu.Unlock()
	defer rt.decrementActive()

	if request.Target == protocol.RouteTargetPi {
		if pi == nil {
			return errors.New("pi events unavailable")
		}
		return pi.SubscribeEvents(ctx, request, emit)
	}
	if request.Target == protocol.RouteTargetOpencode {
		if oc == nil {
			return errors.New("opencode events unavailable")
		}
		return oc.proxy.SubscribeEvents(ctx, request, emit)
	}
	return errors.New("unsupported direct event target")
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
// drain. When the router is stopped and the last active call finishes, it
// closes drainCh to wake Stop.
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

// resolveTarget maps an envelope to a route target. A non-empty stamped
// target is trusted (after validation); an empty target falls back to path-based
// compatibility routing.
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
// without a stamped target. Pi-only action paths go to Pi; diagnostics go to
// the aggregate in hybrid mode and to the available backend otherwise;
// everything else that is OpenCode-shaped goes to OpenCode.
func (rt *BackendRouter) resolveEmptyTarget(request protocol.Envelope) (protocol.RouteTarget, error) {
	if request.Method == http.MethodPost && request.Path == "/cm/coding-agent" {
		// Pi-only action path: route to Pi when supported, otherwise fail
		// closed rather than mis-routing to an absent backend.
		if rt.pi != nil {
			return protocol.RouteTargetPi, nil
		}
		return "", fmt.Errorf("cannot route request without target: %s %s", request.Method, request.Path)
	}
	if isDiagnosticsPath(request) {
		// Hybrid aggregates both backends; single-backend modes preserve the
		// old behavior of routing diagnostics to the available backend.
		if rt.opencode != nil && rt.pi != nil {
			return protocol.RouteTargetAgent, nil
		}
		if rt.pi != nil {
			return protocol.RouteTargetPi, nil
		}
		return protocol.RouteTargetOpencode, nil
	}
	if isOpenCodeEmptyTargetPath(request) {
		return protocol.RouteTargetOpencode, nil
	}
	return "", fmt.Errorf("cannot route request without target: %s %s", request.Method, request.Path)
}

// isDiagnosticsPath reports whether the request is one of the two ambiguous
// diagnostics endpoints that the aggregate answers in hybrid mode.
func isDiagnosticsPath(request protocol.Envelope) bool {
	if request.Method != http.MethodGet {
		return false
	}
	return request.Path == "/cm/backend-capabilities" || request.Path == "/global/health"
}

// isOpenCodeEmptyTargetPath reports whether an empty-target request is shaped
// like an OpenCode request (direct transport, event subscription, or an
// allowlisted opencode path).
func isOpenCodeEmptyTargetPath(request protocol.Envelope) bool {
	if request.Method == http.MethodPost && (request.Path == protocol.DirectOfferPath || request.Path == protocol.DirectClosePath) {
		return true
	}
	if request.Path == "/event" {
		return true
	}
	return protocol.IsAllowedOpencodeRequest(request.Method, request.Path)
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

// aggregateBackendCapabilities reports both enabled backends and the Pi
// sidecar's validated capabilities verbatim.
func (rt *BackendRouter) aggregateBackendCapabilities(request protocol.Envelope) (protocol.Envelope, error) {
	resp := hybridCapabilities{}
	if rt.opencode != nil {
		resp.Backends = append(resp.Backends, string(protocol.BackendKindOpencode))
		resp.Opencode = &opencodeCapabilities{Health: true, Chat: true, Events: true, Direct: rt.direct != nil, ModelInvocation: true, Projects: true, SessionCatalog: true, SessionCreate: true, SessionClose: true, MultiProject: true}
	}
	if rt.pi != nil {
		resp.Backends = append(resp.Backends, string(protocol.BackendKindPi))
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

// aggregateGlobalHealth reports each backend independently plus a degraded flag
// so one backend's failure does not erase the other's status.
func (rt *BackendRouter) aggregateGlobalHealth(request protocol.Envelope) (protocol.Envelope, error) {
	resp := hybridHealth{Degraded: false}
	if rt.opencode != nil {
		resp.Opencode = rt.opencodeHealth()
		// OpenCode is degraded only when it is available but reports a serve
		// error, not merely because no serve has started yet (lazy).
		if resp.Opencode.Available && !resp.Opencode.Running && resp.Opencode.Error != "" {
			resp.Degraded = true
		}
		if resp.Opencode.Running && !resp.Opencode.Healthy {
			resp.Degraded = true
		}
	}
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

func (rt *BackendRouter) opencodeHealth() *backendHealth {
	h := &backendHealth{Status: "unknown"}
	if rt.opencode == nil {
		return h
	}
	// The manager existing means OpenCode is supported/usable even before the
	// lazy serve starts. Availability is therefore distinct from "a serve
	// process is currently running".
	h.Available = true
	statuses := rt.opencode.manager.Status()
	if len(statuses) == 0 {
		// No serve started yet (lazy): report available, not failed.
		h.Status = "available"
		return h
	}
	for _, s := range statuses {
		if s.Running {
			h.Running = true
		}
		if s.RuntimeStatus != "" {
			h.Status = s.RuntimeStatus
		}
		if s.StatusError != "" {
			h.Error = s.StatusError
		}
	}
	// Healthy only when at least one serve is running and none reports an error.
	if h.Running {
		h.Healthy = h.Error == ""
	}
	return h
}

func (rt *BackendRouter) piHealth() *backendHealth {
	h := &backendHealth{Status: "unknown"}
	if rt.pi == nil {
		return h
	}
	status := rt.pi.Status()
	switch status.State {
	case PiStateReady:
		// Ready means the sidecar process is active and healthy: report both
		// available and running so the aggregate reflects a live backend.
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

// EventHandler routes event subscriptions by their stamped target. Pi and
// OpenCode intentionally have independent streams and cursor domains.
//
// The returned wrapper participates in the router's active-call lifecycle: each
// invocation checks whether the router has stopped and, if not, active-counts the
// call so Stop waits for in-flight subscriptions to drain. A handler obtained
// before Stop but invoked after Stop returns nil without touching the backend.
func (rt *BackendRouter) EventHandler() EventHandler {
	rt.mu.Lock()
	if rt.stopped || (rt.opencode == nil && rt.pi == nil) {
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
		pi, opencode := rt.pi, rt.opencode
		rt.mu.Unlock()
		if env.Target == protocol.RouteTargetPi {
			if pi == nil {
				return fmt.Errorf("pi events unavailable")
			}
			return pi.SubscribeEvents(ctx, env, emit)
		}
		if (env.Target == protocol.RouteTargetOpencode || env.Target == "") && opencode != nil {
			return opencode.proxy.SubscribeEvents(ctx, env, emit)
		}
		return fmt.Errorf("unsupported event target")
	}
}

// OnDisconnect closes OpenCode direct leases. Safe to call when OpenCode is
// absent. The CloseAll call participates in the active-call lifecycle so Stop
// waits for it to finish rather than racing with StopAll.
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
// channel (nil if Pi is not supported). The StartAsync call participates in
// the active-call lifecycle so Stop waits for it to return before detaching the
// runtime, preventing Stop from detaching a runtime that StartPi is concurrently
// starting.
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

// Stop halts the OpenCode manager and direct leases, then detaches the Pi
// runtime so the caller can stop it outside any lock. It waits for any active
// backend calls to drain first so Handle cannot race with teardown. Stop is
// idempotent: subsequent calls return nil. The returned Pi runtime is nil when
// Pi is not supported or already detached.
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
	var opencode *opencodeBackend
	direct := rt.direct
	if rt.opencode != nil {
		rt.opencode.manager.SetStatusChange(nil)
		opencode = rt.opencode
	}
	pi := rt.pi
	// Detach the direct manager so a later Handle cannot serve a stopped router.
	rt.direct = nil
	rt.pi = nil
	rt.mu.Unlock()

	// Stop opencode outside the router lock: StopAll may trigger status
	// changes whose callbacks re-enter the router (via DesktopApp.emitStatus),
	// and holding the lock across them would deadlock.
	if opencode != nil {
		opencode.manager.StopAll()
	}
	if direct != nil {
		direct.CloseAll()
	}
	return pi
}

// relayBackendError 把一个后端 Go 错误映射成中继可用的错误信封。
func relayBackendError(id string, message string) protocol.Envelope {
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusInternalServerError, OK: false, Error: message}
}

func (rt *BackendRouter) unavailable(id, msg string) protocol.Envelope {
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: msg}
}

// hybridCapabilities is the aggregate GET /cm/backend-capabilities body.
type hybridCapabilities struct {
	Backends []string               `json:"backends"`
	Opencode *opencodeCapabilities  `json:"opencode,omitempty"`
	Pi       *PiRuntimeCapabilities `json:"pi,omitempty"`
}

type opencodeCapabilities struct {
	Health          bool `json:"health"`
	Chat            bool `json:"chat"`
	Events          bool `json:"events"`
	Direct          bool `json:"direct"`
	ModelInvocation bool `json:"modelInvocation"`
	Projects        bool `json:"projects"`
	SessionCatalog  bool `json:"sessionCatalog"`
	SessionCreate   bool `json:"sessionCreate"`
	SessionClose    bool `json:"sessionClose"`
	MultiProject    bool `json:"multiProject"`
}

// hybridHealth is the aggregate GET /global/health body.
type hybridHealth struct {
	Degraded bool           `json:"degraded"`
	Opencode *backendHealth `json:"opencode,omitempty"`
	Pi       *backendHealth `json:"pi,omitempty"`
}

type backendHealth struct {
	Available bool   `json:"available"`
	Healthy   bool   `json:"healthy"`
	Running   bool   `json:"running,omitempty"`
	Status    string `json:"status,omitempty"`
	Error     string `json:"error,omitempty"`
}
