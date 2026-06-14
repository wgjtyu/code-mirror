package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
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

type deviceEventBridges struct {
	mu      sync.Mutex
	bridges map[string]*deviceEventBridge
}

type deviceEventBridge struct {
	deviceID       string
	subscriptionID string
	tunnel         *agentTunnel
	hub            *eventHub
	events         chan protocol.Envelope
	subscribers    map[string]deviceEventSubscriber
}

type deviceEventSubscriber struct {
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

func newDeviceEventBridges() *deviceEventBridges {
	return &deviceEventBridges{bridges: map[string]*deviceEventBridge{}}
}

func (b *deviceEventBridges) subscribe(ctx context.Context, deviceID string, tunnel *agentTunnel, events *eventHub) (chan protocol.Envelope, func(), error) {
	b.mu.Lock()
	bridge := b.bridges[deviceID]
	if bridge == nil {
		subscriptionID, err := randomToken()
		if err != nil {
			b.mu.Unlock()
			return nil, nil, err
		}
		subscriptionID = "devsub_" + subscriptionID[:16]
		eventCh := events.subscribe(subscriptionID)
		bridge = &deviceEventBridge{
			deviceID:       deviceID,
			subscriptionID: subscriptionID,
			tunnel:         tunnel,
			hub:            events,
			events:         eventCh,
			subscribers:    map[string]deviceEventSubscriber{},
		}
		requestCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		response, err := tunnel.request(requestCtx, protocol.Envelope{Method: http.MethodGet, Path: "/event", SubscriptionID: subscriptionID})
		cancel()
		if err != nil {
			events.unsubscribe(subscriptionID)
			b.mu.Unlock()
			return nil, nil, err
		}
		if !response.OK {
			events.unsubscribe(subscriptionID)
			b.mu.Unlock()
			return nil, nil, errors.New(response.Error)
		}
		b.bridges[deviceID] = bridge
		go b.runBridge(deviceID, bridge)
	}

	subscriberID, err := randomToken()
	if err != nil {
		b.mu.Unlock()
		return nil, nil, err
	}
	subscriberID = "websub_" + subscriberID[:16]
	ch := make(chan protocol.Envelope, 64)
	bridge.subscribers[subscriberID] = deviceEventSubscriber{ch: ch}
	b.mu.Unlock()

	release := func() { b.unsubscribe(deviceID, subscriberID) }
	return ch, release, nil
}

func (b *deviceEventBridges) runBridge(deviceID string, bridge *deviceEventBridge) {
	for event := range bridge.events {
		b.mu.Lock()
		if b.bridges[deviceID] != bridge {
			b.mu.Unlock()
			return
		}
		subscribers := make([]deviceEventSubscriber, 0, len(bridge.subscribers))
		for _, subscriber := range bridge.subscribers {
			subscribers = append(subscribers, subscriber)
		}
		b.mu.Unlock()

		for _, subscriber := range subscribers {
			select {
			case subscriber.ch <- event:
			default:
			}
		}
	}
}

func (b *deviceEventBridges) unsubscribe(deviceID string, subscriberID string) {
	var cleanup *deviceEventBridge
	b.mu.Lock()
	bridge := b.bridges[deviceID]
	if bridge != nil {
		if subscriber := bridge.subscribers[subscriberID]; subscriber.ch != nil {
			delete(bridge.subscribers, subscriberID)
			close(subscriber.ch)
		}
		if len(bridge.subscribers) == 0 {
			delete(b.bridges, deviceID)
			cleanup = bridge
		}
	}
	b.mu.Unlock()
	if cleanup != nil {
		b.closeBridge(cleanup)
	}
}

func (b *deviceEventBridges) removeDevice(deviceID string) {
	var cleanup *deviceEventBridge
	b.mu.Lock()
	if bridge := b.bridges[deviceID]; bridge != nil {
		delete(b.bridges, deviceID)
		cleanup = bridge
		for subscriberID, subscriber := range bridge.subscribers {
			delete(bridge.subscribers, subscriberID)
			close(subscriber.ch)
		}
	}
	b.mu.Unlock()
	if cleanup != nil {
		b.closeBridge(cleanup)
	}
}

func (b *deviceEventBridges) closeBridge(bridge *deviceEventBridge) {
	bridge.hub.unsubscribe(bridge.subscriptionID)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _ = bridge.tunnel.request(ctx, protocol.Envelope{Method: http.MethodDelete, Path: "/event", SubscriptionID: bridge.subscriptionID})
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
	user, ok := s.currentUser(r)
	if !ok {
		zap.L().Warn("opencode events auth failed", append(requestLogFields(r), zap.String("deviceID", deviceID))...)
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if !s.canAccessDevice(user, deviceID, resourceRoleViewer) {
		zap.L().Warn("opencode events device access denied", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		zap.L().Error("opencode events streaming unavailable", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
		writeError(w, http.StatusInternalServerError, "streaming_unavailable", "streaming is not supported")
		return
	}
	startedAt := time.Now()
	eventsSent := 0
	var release func()
	defer func() {
		if release != nil {
			release()
		}
		zap.L().Info("opencode events stream closed", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username), zap.Duration("duration", time.Since(startedAt)), zap.Int("eventsSent", eventsSent))...)
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	_, _ = fmt.Fprintf(w, "event: connected\ndata: %s\n\n", mustJSON(map[string]string{"deviceId": deviceID}))
	flusher.Flush()
	zap.L().Info("opencode events stream connected", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	retrySubscribe := time.NewTicker(2 * time.Second)
	defer retrySubscribe.Stop()

	var events chan protocol.Envelope
	lastAgentOffline := false
	trySubscribe := func() {
		if events != nil {
			return
		}
		tunnel := s.tunnels.get(deviceID)
		if tunnel == nil {
			if !lastAgentOffline {
				zap.L().Warn("opencode events agent offline", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
				eventsSent++
				writeOpencodeSSE(w, "agent_offline", "", map[string]string{"message": "device agent is offline"})
				flusher.Flush()
				lastAgentOffline = true
			}
			return
		}
		nextEvents, nextRelease, err := s.eventBridges.subscribe(r.Context(), deviceID, tunnel, s.events)
		if err != nil {
			zap.L().Warn("opencode events subscribe failed", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username), zap.Error(err))...)
			eventsSent++
			writeOpencodeSSE(w, "event_subscribe_failed", "", map[string]string{"message": fmt.Sprintf("event subscribe failed: %v", err)})
			flusher.Flush()
			return
		}
		events = nextEvents
		release = nextRelease
		lastAgentOffline = false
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
		case event, ok := <-events:
			if !ok {
				events = nil
				if release != nil {
					release()
					release = nil
				}
				lastAgentOffline = false
				trySubscribe()
				continue
			}
			eventsSent++
			name := event.Event
			if name == "" {
				name = "message"
			}
			writeOpencodeSSE(w, name, event.ProjectPath, json.RawMessage(event.Body))
			flusher.Flush()
		}
	}
}

func writeOpencodeSSE(w http.ResponseWriter, name string, projectPath string, body any) {
	payload := mustJSON(map[string]any{"event": name, "projectPath": projectPath, "body": body})
	_, _ = fmt.Fprint(w, "event: opencode\n")
	_, _ = fmt.Fprintf(w, "data: %s\n\n", payload)
}

func mustJSON(value any) string {
	data, _ := json.Marshal(value)
	return string(data)
}
