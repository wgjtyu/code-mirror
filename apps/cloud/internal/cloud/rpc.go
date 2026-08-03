package cloud

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

type tunnelRegistry struct {
	mu      sync.Mutex
	tunnels map[string]*agentTunnel
}

type agentTunnel struct {
	conn      *websocket.Conn
	writeGate chan struct{}
	mu        sync.Mutex
	pending   map[string]chan tunnelResult
	closed    error
}

type tunnelResult struct {
	envelope protocol.Envelope
	err      error
}

var (
	ErrTunnelSaturated = errors.New("tunnel pending request limit reached")
	ErrTunnelClosed    = errors.New("tunnel closed")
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
		conn:      conn,
		pending:   make(map[string]chan tunnelResult),
		writeGate: make(chan struct{}, 1),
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
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}

	var request protocol.Envelope
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid rpc request")
		return
	}
	// Client/operator RPC payloads are never trusted to claim Cloud provenance.
	request.CloudOrigin = false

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
