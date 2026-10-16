package cloud

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"code-mirror/packages/protocol"
)

const piEventScopeRefreshInterval = 30 * time.Second

// handleDevicePiEvents exposes the Pi runtime's event stream only for one
// canonical Cloud session. Agent events contain native session IDs; Cloud
// filters on that ID and replaces it with the authorized pis_ ID before the
// event leaves the server.
func (s *Server) handleDevicePiEvents(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	sessionID, ok := singlePiEventSessionID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "session_not_found", "session not found")
		return
	}
	meta, err := s.piSessionByID(sessionID)
	if err != nil || meta.DeviceID != deviceID || !s.devices.active(deviceID) || !s.canAccessPiSession(user, meta, resourceRoleViewer) {
		writeError(w, http.StatusNotFound, "session_not_found", "session not found")
		return
	}
	if !protocol.SupportsPi(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusForbidden, "unsupported_backend", "Pi events are not supported by this device")
		return
	}
	// presence 登记（ADR-0099）：连接打开期间该用户在此设备上算「在看」。
	s.piPresenceAdd(user.ID, deviceID)
	defer s.piPresenceRemove(user.ID, deviceID)
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming_unavailable", "streaming is not supported")
		return
	}

	authCookie, _ := r.Cookie(sessionCookieName)
	authToken := ""
	if authCookie != nil {
		authToken = authCookie.Value
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	retrySubscribe := time.NewTicker(2 * time.Second)
	defer retrySubscribe.Stop()
	refreshScope := time.NewTicker(piEventScopeRefreshInterval)
	defer refreshScope.Stop()

	var events chan protocol.Envelope
	var release func()
	defer func() {
		if release != nil {
			release()
		}
	}()
	lastAgentOffline := false
	connected := false
	trySubscribe := func() {
		if events != nil {
			return
		}
		tunnel := s.tunnels.get(deviceID)
		if tunnel == nil {
			if !lastAgentOffline {
				writePiSSE(w, "agent_offline", map[string]string{"message": "device agent is offline"})
				flusher.Flush()
				lastAgentOffline = true
			}
			return
		}
		nextEvents, nextRelease, err := s.piEventBridges.subscribe(r.Context(), deviceID, tunnel, s.events)
		if err != nil {
			writePiSSE(w, "event_subscribe_failed", map[string]string{"message": "Pi event subscription failed"})
			flusher.Flush()
			return
		}
		events = nextEvents
		release = nextRelease
		lastAgentOffline = false
		if !connected {
			writePiSSE(w, "connected", map[string]string{"deviceId": deviceID, "sessionId": sessionID})
			flusher.Flush()
			connected = true
		}
	}

	scopeValid := func() bool {
		validation := s.auth.validateSession(authToken)
		if !validation.OK || validation.User.ID != user.ID {
			return false
		}
		current, err := s.piSessionByID(sessionID)
		return err == nil && current.DeviceID == deviceID && current.ProjectID == meta.ProjectID && current.Cwd == meta.Cwd && current.NativeID == meta.NativeID && s.devices.active(deviceID) && s.canAccessPiSession(validation.User, current, resourceRoleViewer)
	}

	trySubscribe()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			_, _ = fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
		case <-retrySubscribe.C:
			trySubscribe()
		case <-refreshScope.C:
			if !scopeValid() {
				return
			}
		case envelope, open := <-events:
			if !open {
				writePiSSE(w, "event_subscribe_failed", map[string]string{"message": "Pi event bridge closed"})
				flusher.Flush()
				return
			}
			if !scopeValid() {
				return
			}
			if envelope.Event == "pi.reset" {
				writePiSSE(w, "event_subscribe_failed", map[string]string{"message": "Pi event runtime restarted"})
				flusher.Flush()
				return
			}
			name, event, ok := s.canonicalPiEnvelopeEvent(meta, envelope)
			if !ok {
				continue
			}
			// Pi event bodies are ephemeral replacements. They are sent directly
			// and are intentionally neither persisted nor logged.
			writePiSSE(w, name, event)
			flusher.Flush()
		}
	}
}

func singlePiEventSessionID(r *http.Request) (string, bool) {
	query := r.URL.Query()
	values := query["sessionId"]
	returnValue := ""
	if len(values) == 1 {
		returnValue = values[0]
	}
	return returnValue, len(query) == 1 && len(values) == 1 && isPiSessionID(returnValue)
}

func (s *Server) canonicalPiEvent(meta *piSessionRow, envelope protocol.Envelope) (protocol.PiChatEvent, bool) {
	if meta == nil || envelope.Event != "pi" || len(envelope.Body) == 0 || len(envelope.Body) > protocol.MaxPiEventBytes || hasDuplicateJSONKeys(envelope.Body) {
		return protocol.PiChatEvent{}, false
	}
	var event protocol.PiChatEvent
	if err := decodeJSONStrict(&event, envelope.Body); err != nil || event.Validate() != nil || event.SessionID != meta.NativeID {
		return protocol.PiChatEvent{}, false
	}
	cwd := event.Cwd
	if cwd != "" && envelope.ProjectPath != "" && cwd != envelope.ProjectPath {
		return protocol.PiChatEvent{}, false
	}
	if cwd == "" {
		cwd = envelope.ProjectPath
	}
	if cwd != "" {
		if cwd != meta.Cwd {
			return protocol.PiChatEvent{}, false
		}
	} else if !s.uniquePiNativeSession(meta) {
		return protocol.PiChatEvent{}, false
	}
	event.SessionID = meta.ID
	event.Cwd = ""
	return event, true
}

func (s *Server) canonicalPiEnvelopeEvent(meta *piSessionRow, envelope protocol.Envelope) (string, any, bool) {
	switch envelope.Event {
	case "pi":
		event, ok := s.canonicalPiEvent(meta, envelope)
		return "pi", event, ok
	case "pi-approval":
		event, ok := s.canonicalPiApprovalEvent(meta, envelope)
		return "pi-approval", event, ok
	default:
		return "", nil, false
	}
}

func (s *Server) canonicalPiApprovalEvent(meta *piSessionRow, envelope protocol.Envelope) (protocol.PiApprovalEvent, bool) {
	if meta == nil || envelope.Event != "pi-approval" || len(envelope.Body) == 0 || len(envelope.Body) > protocol.MaxPiApprovalSnapshotBytes || hasDuplicateJSONKeys(envelope.Body) {
		return protocol.PiApprovalEvent{}, false
	}
	var event protocol.PiApprovalEvent
	if err := decodeJSONStrict(&event, envelope.Body); err != nil || event.Validate() != nil || event.SessionID != meta.NativeID {
		return protocol.PiApprovalEvent{}, false
	}
	eventCwd := event.Cwd
	if eventCwd != "" && envelope.ProjectPath != "" && eventCwd != envelope.ProjectPath {
		return protocol.PiApprovalEvent{}, false
	}
	if eventCwd == "" {
		eventCwd = envelope.ProjectPath
	}
	if eventCwd != "" {
		if eventCwd != meta.Cwd {
			return protocol.PiApprovalEvent{}, false
		}
	} else if !s.uniquePiNativeSession(meta) {
		return protocol.PiApprovalEvent{}, false
	}
	event.SessionID = meta.ID
	event.Cwd = ""
	for i := range event.Approvals {
		event.Approvals[i].SessionID = meta.ID
	}
	return event, true
}

// Legacy Agent Pi events carry only a native session ID. If persisted metadata
// makes that ID ambiguous on the device, fail closed rather than cross scope.
func (s *Server) uniquePiNativeSession(meta *piSessionRow) bool {
	if meta == nil || s.resources == nil || s.resources.db == nil {
		return false
	}
	var matches int
	err := s.resources.db.QueryRow("SELECT COUNT(*) FROM pi_sessions WHERE device_id = ? AND native_id = ?", meta.DeviceID, meta.NativeID).Scan(&matches)
	return err == nil && matches == 1
}

func writePiSSE(w http.ResponseWriter, name string, body any) {
	payload, err := json.Marshal(struct {
		Body any `json:"body"`
	}{Body: body})
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, payload)
}
