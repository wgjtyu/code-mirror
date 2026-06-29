package cloud

import (
	"context"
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
	conn    *websocket.Conn
	writeMu sync.Mutex
	mu      sync.Mutex
	pending map[string]chan protocol.Envelope
}

func newTunnelRegistry() *tunnelRegistry {
	return &tunnelRegistry{tunnels: make(map[string]*agentTunnel)}
}

func newAgentTunnel(conn *websocket.Conn) *agentTunnel {
	return &agentTunnel{
		conn:    conn,
		pending: make(map[string]chan protocol.Envelope),
	}
}

func (r *tunnelRegistry) set(deviceID string, tunnel *agentTunnel) bool {
	r.mu.Lock()
	previous := r.tunnels[deviceID]
	r.tunnels[deviceID] = tunnel
	r.mu.Unlock()
	return previous != nil && previous != tunnel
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
	if request.ID == "" {
		id, err := randomToken()
		if err != nil {
			return protocol.Envelope{}, err
		}
		request.ID = "req_" + id[:16]
	}
	request.Type = protocol.MessageTypeRequest

	response := make(chan protocol.Envelope, 1)
	t.mu.Lock()
	t.pending[request.ID] = response
	t.mu.Unlock()
	defer t.removePending(request.ID)

	if err := t.write(ctx, request); err != nil {
		return protocol.Envelope{}, err
	}

	select {
	case <-ctx.Done():
		return protocol.Envelope{}, ctx.Err()
	case message := <-response:
		return message, nil
	}
}

func (t *agentTunnel) deliver(message protocol.Envelope) bool {
	t.mu.Lock()
	response := t.pending[message.ID]
	t.mu.Unlock()

	if response == nil {
		return false
	}
	response <- message
	return true
}

func (t *agentTunnel) write(ctx context.Context, message protocol.Envelope) error {
	t.writeMu.Lock()
	defer t.writeMu.Unlock()
	return wsjson.Write(ctx, t.conn, message)
}

func (t *agentTunnel) removePending(id string) {
	t.mu.Lock()
	delete(t.pending, id)
	t.mu.Unlock()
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

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	response, err := tunnel.request(ctx, request)
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "rpc_timeout", fmt.Sprintf("rpc request failed: %v", err))
		return
	}
	writeJSON(w, http.StatusOK, response)
}
