package cloud

import (
	"context"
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

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(protocol.TunnelReadLimit)
	defer conn.Close(websocket.StatusNormalClosure, "")
	tunnel := newAgentTunnel(conn)

	if s.tunnels.set(deviceID, tunnel) {
		// Replacement invalidates callers attached to the old connection.
		zap.L().Warn("agent tunnel replaced event bridge", zap.String("deviceID", deviceID))
		s.eventBridges.removeDevice(deviceID)
	}
	defer func() {
		tunnel.closePending(ErrTunnelClosed)
		if s.tunnels.removeIfCurrent(deviceID, tunnel) {
			s.eventBridges.removeDevice(deviceID)
			s.devices.setOnline(deviceID, false)
		}
	}()
	s.devices.setOnline(deviceID, true)

	s.serveAgentTunnel(r.Context(), deviceID, tunnel)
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

func bearerToken(header string) string {
	value, ok := strings.CutPrefix(header, "Bearer ")
	if !ok {
		return ""
	}
	return value
}
