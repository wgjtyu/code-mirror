package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

// envelopeJSONKeys is the exact set of JSON object keys the diagnostics
// Envelope accepts, keyed by their canonical JSON tag. Matching against this
// set is case-sensitive so that case-aliased keys (e.g. "Id", "Method") are
// rejected as unknown rather than folded into the canonical field. The struct
// keeps its known-but-forbidden claims (cloudOrigin, body, status, ...) so the
// diagnostics-only policy can still reject them with its intended 501.
var envelopeJSONKeys = func() map[string]struct{} {
	keys := make(map[string]struct{})
	t := reflect.TypeOf(protocol.Envelope{})
	for i := 0; i < t.NumField(); i++ {
		tag := t.Field(i).Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		name := strings.Split(tag, ",")[0]
		if name == "" {
			continue
		}
		keys[name] = struct{}{}
	}
	return keys
}()

// readDiagnosticsEnvelope decodes a diagnostics Envelope with strict one-object
// JSON rules: it rejects duplicate keys (anywhere in the value), keys that are
// not an exact known Envelope tag (case-sensitive, so case-aliased keys are
// rejected), and trailing data after the first object. Known-but-forbidden
// claims such as cloudOrigin/body/status are still decoded so the
// diagnostics-only policy can reject them with its intended 501. The returned
// raw map records exactly which keys are present (with unconverted values) so
// the diagnostics policy can reject forbidden keys by presence rather than by
// value.
func readDiagnosticsEnvelope(r *http.Request, dst *protocol.Envelope) (map[string]json.RawMessage, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20+1))
	if err != nil {
		return nil, err
	}
	if len(body) > 1<<20 {
		return nil, errors.New("request body too large")
	}
	if hasDuplicateJSONKeys(body) {
		return nil, errors.New("duplicate JSON keys")
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, err
	}
	for key := range raw {
		if _, ok := envelopeJSONKeys[key]; !ok {
			return nil, fmt.Errorf("unexpected key %q", key)
		}
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return nil, err
	}
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); err != nil {
		if errors.Is(err, io.EOF) {
			return raw, nil
		}
		return nil, err
	}
	return nil, errors.New("trailing data after JSON value")
}

type tunnelRegistry struct {
	mu      sync.Mutex
	tunnels map[string]*agentTunnel
}

type agentTunnel struct {
	conn               *websocket.Conn
	writeGate          chan struct{}
	mu                 sync.Mutex
	pending            map[string]chan tunnelResult
	closed             error
	backendKind        protocol.BackendKind
	agentVersion       string
	agentPlatform      string
	connectedAt        time.Time
	disconnectCategory string
}

type tunnelResult struct {
	envelope protocol.Envelope
	err      error
}

var (
	ErrTunnelSaturated = errors.New("tunnel pending request limit reached")
	ErrTunnelClosed    = errors.New("tunnel closed")
	// errInvalidRouteTarget is returned when a production request is about to be
	// sent without a valid stamped Target. Cloud must never rely on Agent path
	// fallback; an empty/invalid target fails closed.
	errInvalidRouteTarget = errors.New("internal route target missing or invalid")
)

func tunnelHTTPError(err error) (int, string) {
	switch {
	case errors.Is(err, ErrTunnelSaturated):
		return http.StatusTooManyRequests, "rpc_saturated"
	case errors.Is(err, ErrTunnelClosed):
		return http.StatusServiceUnavailable, "tunnel_lost"
	default:
		if errors.Is(err, context.Canceled) {
			return http.StatusRequestTimeout, "rpc_canceled"
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return http.StatusGatewayTimeout, "rpc_timeout"
		}
		return http.StatusBadGateway, "rpc_failed"
	}
}

func newTunnelRegistry() *tunnelRegistry {
	return &tunnelRegistry{tunnels: make(map[string]*agentTunnel)}
}

func newAgentTunnel(conn *websocket.Conn) *agentTunnel {
	return &agentTunnel{
		conn:               conn,
		pending:            make(map[string]chan tunnelResult),
		writeGate:          make(chan struct{}, 1),
		connectedAt:        time.Now(),
		disconnectCategory: agentTunnelDisconnectClosed,
	}
}

func (r *tunnelRegistry) install(deviceID string, tunnel *agentTunnel) *agentTunnel {
	r.mu.Lock()
	previous := r.tunnels[deviceID]
	r.tunnels[deviceID] = tunnel
	r.mu.Unlock()
	return previous
}

func (r *tunnelRegistry) set(deviceID string, tunnel *agentTunnel) bool {
	previous := r.install(deviceID, tunnel)
	if previous == nil || previous == tunnel {
		return false
	}
	previous.closePending(ErrTunnelClosed)
	if previous.conn != nil {
		previous.conn.CloseNow()
	}
	return true
}

func (r *tunnelRegistry) take(deviceID string) *agentTunnel {
	r.mu.Lock()
	tunnel := r.tunnels[deviceID]
	delete(r.tunnels, deviceID)
	r.mu.Unlock()
	return tunnel
}

func (r *tunnelRegistry) remove(deviceID string, tunnel *agentTunnel) {
	r.removeIfCurrent(deviceID, tunnel)
}

func (r *tunnelRegistry) removeIfCurrent(deviceID string, tunnel *agentTunnel) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.tunnels[deviceID] == tunnel {
		delete(r.tunnels, deviceID)
		return true
	}
	return false
}

func (r *tunnelRegistry) get(deviceID string) *agentTunnel {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.tunnels[deviceID]
}

func (t *agentTunnel) request(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	// Fail closed on missing/invalid Target: this function always initiates a
	// request (it overwrites Type to MessageTypeRequest below), so the check
	// must be unconditional. Guarding on request.Type == MessageTypeRequest
	// would let callers bypass the invariant by omitting Type, since the
	// assignment happens after this check.
	if !protocol.IsValidRouteTarget(request.Target) {
		return protocol.Envelope{}, errInvalidRouteTarget
	}
	callerID := request.ID
	id, err := randomToken()
	if err != nil {
		return protocol.Envelope{}, err
	}
	request.ID = "req_" + id[:16]
	request.Type = protocol.MessageTypeRequest
	if deadline, ok := ctx.Deadline(); ok {
		request.TimeoutMS = max(1, time.Until(deadline).Milliseconds())
	}

	response := make(chan tunnelResult, 1)
	t.mu.Lock()
	if t.closed != nil {
		err := t.closed
		t.mu.Unlock()
		return protocol.Envelope{}, err
	}
	if len(t.pending) >= 32 {
		t.mu.Unlock()
		return protocol.Envelope{}, ErrTunnelSaturated
	}
	t.pending[request.ID] = response
	t.mu.Unlock()
	defer t.removePending(request.ID)

	if err := t.write(ctx, request); err != nil {
		t.removePending(request.ID)
		return protocol.Envelope{}, err
	}

	select {
	case <-ctx.Done():
		cancelCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		_ = t.write(cancelCtx, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeCancel})
		cancel()
		return protocol.Envelope{}, ctx.Err()
	case result := <-response:
		if result.err == nil && callerID != "" {
			result.envelope.ID = callerID
		}
		return result.envelope, result.err
	}
}

func (t *agentTunnel) deliver(message protocol.Envelope) bool {
	t.mu.Lock()
	response := t.pending[message.ID]
	delete(t.pending, message.ID)
	t.mu.Unlock()

	if response == nil {
		return false
	}
	select {
	case response <- tunnelResult{envelope: message}:
	default:
	}
	return true
}

func (t *agentTunnel) forceClose() {
	t.closePending(ErrTunnelClosed)
	if t.conn != nil {
		t.conn.CloseNow()
	}
}

func (t *agentTunnel) write(ctx context.Context, message protocol.Envelope) error {
	select {
	case t.writeGate <- struct{}{}:
		defer func() { <-t.writeGate }()
	case <-ctx.Done():
		return ctx.Err()
	}
	return wsjson.Write(ctx, t.conn, message)
}

func (t *agentTunnel) removePending(id string) {
	t.mu.Lock()
	delete(t.pending, id)
	t.mu.Unlock()
}

func (t *agentTunnel) closePending(err error) {
	t.mu.Lock()
	if t.closed == nil {
		t.closed = err
	}
	for id, ch := range t.pending {
		delete(t.pending, id)
		select {
		case ch <- tunnelResult{err: err}:
		default:
		}
	}
	t.mu.Unlock()
}

func (t *agentTunnel) closedError() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.closed
}

func max(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func (s *Server) handleDeviceRPC(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if !s.canAccessDevice(user, deviceID, resourceRoleOperator) {
		if s.canAccessDevice(user, deviceID, resourceRoleViewer) {
			writeError(w, http.StatusForbidden, "insufficient_role", "operator access required")
			return
		}
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	var request protocol.Envelope
	raw, err := readDiagnosticsEnvelope(r, &request)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid rpc request")
		return
	}

	// The generic /rpc route is narrowed to exact diagnostics only. All other
	// requests return 501 before any tunnel lookup. Lifecycle operations must
	// use the dedicated /coding-agent route. Check BEFORE clearing
	// CloudOrigin so a caller-supplied cloudOrigin:true claim is rejected by
	// isAllowedDiagnosticsRPC rather than silently stripped.
	if !isAllowedDiagnosticsRPC(raw, request) {
		writeError(w, http.StatusNotImplemented, "rpc_unsupported", "generic rpc is restricted to diagnostics; use /coding-agent for lifecycle")
		return
	}
	// Client/operator RPC payloads are never trusted to claim Cloud provenance
	// or to set the internal route target. Cloud stamps the route target based
	// on the device backend: hybrid devices dispatch through the top-level
	// agent (RouteTargetAgent); atomic OpenCode devices target the OpenCode
	// runtime directly (RouteTargetOpencode); atomic Pi devices target the Pi
	// sidecar (RouteTargetPi). This preserves each native response contract.
	request.CloudOrigin = false
	switch s.devices.backendKind(deviceID) {
	case protocol.BackendKindOpencode:
		request.Target = protocol.RouteTargetOpencode
	case protocol.BackendKindPi:
		request.Target = protocol.RouteTargetPi
	default:
		request.Target = protocol.RouteTargetAgent
	}

	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	response, err := tunnel.request(ctx, request)
	if err != nil {
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, fmt.Sprintf("rpc request failed: %v", err))
		return
	}
	writeJSON(w, http.StatusOK, response)
}

// isAllowedDiagnosticsRPC reports whether the request is one of the exact
// diagnostics operations permitted on the narrowed /rpc route: GET
// /global/health and GET /cm/backend-capabilities. The only allowed public
// keys are id, method and path; any other key is rejected based on presence
// (even when its value is a zero value, empty map or empty string), so a
// caller cannot smuggle a forbidden claim by setting it to its zero value. An
// ID alone is permitted for response correlation.
func isAllowedDiagnosticsRPC(raw map[string]json.RawMessage, request protocol.Envelope) bool {
	if request.Method != http.MethodGet {
		return false
	}
	for key := range raw {
		switch key {
		case "id", "method", "path":
		default:
			return false
		}
	}
	return request.Path == "/global/health" || request.Path == "/cm/backend-capabilities"
}
