package cloud

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type eventHub struct {
	register   chan eventSubscriber
	unregister chan string
	publish    chan protocol.Envelope
}

type eventSubscriber struct {
	id string
	ch chan protocol.Envelope
}

func newEventHub() *eventHub {
	hub := &eventHub{
		register:   make(chan eventSubscriber),
		unregister: make(chan string),
		publish:    make(chan protocol.Envelope, 128),
	}
	go hub.run()
	return hub
}

func (h *eventHub) run() {
	subscribers := map[string]chan protocol.Envelope{}
	for {
		select {
		case subscriber := <-h.register:
			subscribers[subscriber.id] = subscriber.ch
		case id := <-h.unregister:
			if ch := subscribers[id]; ch != nil {
				delete(subscribers, id)
				close(ch)
			}
		case event := <-h.publish:
			ch := subscribers[event.SubscriptionID]
			if ch == nil {
				continue
			}
			select {
			case ch <- event:
			default:
			}
		}
	}
}

func (h *eventHub) subscribe(id string) chan protocol.Envelope {
	ch := make(chan protocol.Envelope, 64)
	h.register <- eventSubscriber{id: id, ch: ch}
	return ch
}

func (h *eventHub) unsubscribe(id string) {
	h.unregister <- id
}

func (h *eventHub) send(event protocol.Envelope) {
	select {
	case h.publish <- event:
	default:
		zap.L().Warn("event hub dropped event", zap.String("subscriptionID", event.SubscriptionID), zap.String("event", event.Event))
	}
}

func (s *Server) handleDeviceOpencodeEvents(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming_unavailable", "streaming is not supported")
		return
	}

	subscriptionID, err := randomToken()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "subscription_failed", "failed to create subscription")
		return
	}
	subscriptionID = "sub_" + subscriptionID[:16]
	projectPath := r.URL.Query().Get("projectPath")
	events := s.events.subscribe(subscriptionID)
	defer s.events.unsubscribe(subscriptionID)

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	response, err := tunnel.request(ctx, protocol.Envelope{
		Method:         http.MethodGet,
		Path:           "/event",
		ProjectPath:    projectPath,
		SubscriptionID: subscriptionID,
	})
	cancel()
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "event_subscribe_failed", fmt.Sprintf("event subscribe failed: %v", err))
		return
	}
	if !response.OK {
		writeError(w, http.StatusBadGateway, "event_subscribe_failed", response.Error)
		return
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, _ = tunnel.request(ctx, protocol.Envelope{Method: http.MethodDelete, Path: "/event", SubscriptionID: subscriptionID})
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	_, _ = fmt.Fprintf(w, "event: connected\ndata: %s\n\n", mustJSON(map[string]string{"subscriptionId": subscriptionID}))
	flusher.Flush()

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			_, _ = fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
		case event, ok := <-events:
			if !ok {
				return
			}
			if projectPath != "" && event.ProjectPath != "" && event.ProjectPath != projectPath {
				continue
			}
			name := event.Event
			if name == "" {
				name = "message"
			}
			payload := mustJSON(map[string]any{"event": name, "projectPath": event.ProjectPath, "body": json.RawMessage(event.Body)})
			_, _ = fmt.Fprint(w, "event: opencode\n")
			_, _ = fmt.Fprintf(w, "data: %s\n\n", payload)
			flusher.Flush()
		}
	}
}

func mustJSON(value any) string {
	data, _ := json.Marshal(value)
	return string(data)
}
