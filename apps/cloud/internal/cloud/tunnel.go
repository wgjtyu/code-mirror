package cloud

import (
	"context"
	"net/http"
	"strings"

	"code-mirror/packages/protocol"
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
	defer conn.Close(websocket.StatusNormalClosure, "")

	s.devices.setOnline(deviceID, true)
	defer s.devices.setOnline(deviceID, false)

	s.serveAgentTunnel(r.Context(), conn)
}

func (s *Server) serveAgentTunnel(ctx context.Context, conn *websocket.Conn) {
	for {
		var message protocol.Envelope
		if err := wsjson.Read(ctx, conn, &message); err != nil {
			return
		}

		if message.Type == protocol.MessageTypeHeartbeat {
			_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: message.ID, Type: protocol.MessageTypeHeartbeatAck})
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
