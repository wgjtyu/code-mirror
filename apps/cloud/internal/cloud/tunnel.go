package cloud

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func (s *Server) handleAgentTunnel(w http.ResponseWriter, r *http.Request) {
	deviceID := r.URL.Query().Get("deviceId")
	token := bearerToken(r.Header.Get("Authorization"))
	if !s.devices.authenticate(deviceID, token) {
		writeError(w, http.StatusUnauthorized, "unauthorized_device", "device token is invalid")
		return
	}

	// The Agent declares its backendKind before the upgrade. A persisted
	// opencode device tolerates a missing declaration (legacy Agents) but
	// rejects an explicit mismatch; a pi device requires an explicit "pi".
	if err := s.checkBackendDeclaration(deviceID, r.URL.Query().Get("backendKind")); err != nil {
		writeError(w, http.StatusBadRequest, "backend_declaration_rejected", err.Error())
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(protocol.TunnelReadLimit)
	defer conn.Close(websocket.StatusNormalClosure, "")
	tunnel := newAgentTunnel(conn)

	unlock := s.deviceLocks.lock(deviceID)
	if !s.devices.authenticate(deviceID, token) {
		unlock()
		_ = conn.Close(websocket.StatusPolicyViolation, "device token is invalid")
		return
	}
	previous := s.tunnels.take(deviceID)
	leases := s.directLeases.removeDevice(deviceID)
	if previous != nil {
		previous.closePending(ErrTunnelClosed)
		if previous.conn != nil {
			previous.conn.CloseNow()
		}
		s.eventBridges.removeDevice(deviceID)
		zap.L().Warn("agent tunnel replaced event bridge", zap.String("deviceID", deviceID))
	}
	s.tunnels.install(deviceID, tunnel)
	s.devices.setOnline(deviceID, true)
	unlock()
	s.schedulePromptWatchReconciliation(deviceID)
	s.closeActiveDirectLeases(leases)
	defer func() {
		tunnel.closePending(ErrTunnelClosed)
		unlock := s.deviceLocks.lock(deviceID)
		var leases []*directLease
		if s.tunnels.removeIfCurrent(deviceID, tunnel) {
			leases = s.directLeases.removeDevice(deviceID)
			s.eventBridges.removeDevice(deviceID)
			s.devices.setOnline(deviceID, false)
		}
		unlock()
		s.closeActiveDirectLeases(leases)
	}()

	s.serveAgentTunnel(r.Context(), deviceID, tunnel)
}

// disconnectDeviceLocked must run under the device's lifecycle lock (and the
// server-wide deviceLifecycleMu) after persistence succeeds.
func (s *Server) disconnectDeviceLocked(deviceID string) []*directLease {
	tunnel := s.tunnels.take(deviceID)
	leases := s.directLeases.removeDevice(deviceID)
	if tunnel != nil {
		tunnel.closePending(ErrTunnelClosed)
		if tunnel.conn != nil {
			tunnel.conn.CloseNow()
		}
	}
	s.eventBridges.removeDevice(deviceID)
	s.devices.setOnline(deviceID, false)
	return leases
}

func (s *Server) serveAgentTunnel(ctx context.Context, deviceID string, tunnel *agentTunnel) {
	for {
		var message protocol.Envelope
		if err := wsjson.Read(ctx, tunnel.conn, &message); err != nil {
			if ctx.Err() == nil {
				zap.L().Warn("agent tunnel closed", zap.String("deviceID", deviceID), zap.Error(err))
			}
			return
		}

		if message.Type == protocol.MessageTypeHeartbeat {
			_ = tunnel.write(ctx, protocol.Envelope{ID: message.ID, Type: protocol.MessageTypeHeartbeatAck})
			continue
		}

		if message.Type == protocol.MessageTypeResponse {
			tunnel.deliver(message)
			continue
		}

		if message.Type == protocol.MessageTypeEvent {
			s.events.send(message)
		}
	}
}

func (s *Server) checkBackendDeclaration(deviceID string, declared string) error {
	deviceKind := s.devices.backendKind(deviceID)
	if !protocol.IsValidBackendKind(deviceKind) {
		return fmt.Errorf("device %s has an invalid persisted backendKind", deviceID)
	}
	if declared == "" {
		if deviceKind == protocol.BackendKindPi {
			return errors.New("pi device requires an explicit backendKind=pi declaration")
		}
		return nil
	}
	declaredKind := protocol.BackendKind(declared)
	if !protocol.IsValidBackendKind(declaredKind) {
		return fmt.Errorf("invalid backendKind %q", declared)
	}
	if declaredKind != deviceKind {
		return fmt.Errorf("backendKind mismatch: device is %q but declared %q", deviceKind, declared)
	}
	return nil
}

func bearerToken(header string) string {
	value, ok := strings.CutPrefix(header, "Bearer ")
	if !ok {
		return ""
	}
	return value
}
