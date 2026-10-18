package cloud

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"nhooyr.io/websocket"
)

type eventHub struct {
	register   chan eventSubscriber
	unregister chan string
	publish    chan protocol.Envelope
}

type grantEventHub struct {
	register   chan grantEventSubscriber
	unregister chan string
	publish    chan grantEvent
}

// sessionDeletionEventHub fans out Cloud-origin targeted session-deletion
// events to subscribed browsers. Unlike grantEventHub it is not lossy: a slow
// subscriber that fills its channel is closed and forced to reconnect through
// a snapshot, matching the deviceEventBridges semantics. Deletion events carry
// the deleted session IDs and must reach the recipient so a reconnecting
// browser can drop the cards; overloading the lossy grant hub would risk a
// dropped session never leaving a browser cache.
type sessionDeletionEventHub struct {
	register   chan sessionDeletionEventSubscriber
	unregister chan string
	publish    chan sessionDeletionEvent
	mu         sync.Mutex
	pending    map[sessionDeletionPendingKey]*sessionDeletionEvent
}

type sessionDeletionPendingKey struct {
	UserID   string
	DeviceID string
}

type sessionPreferenceEventHub struct {
	register   chan sessionPreferenceEventSubscriber
	unregister chan string
	publish    chan sessionPreferenceEvent
	// pendingPublish retains, per recipient key, the highest revision that
	// could not be enqueued because publish was full. Only the highest
	// revision per key survives, and the queue drains as capacity returns.
	pendingMu sync.Mutex
	pending   map[sessionPreferenceKey]sessionPreferenceEvent
}

// sessionPreferenceCoalesceFlushInterval bounds how long a slow subscriber's
// highest revision stays coalesced after its channel regains capacity.
const sessionPreferenceCoalesceFlushInterval = 50 * time.Millisecond

type sessionPreferenceEvent struct {
	TargetUserID string `json:"-"`
	DeviceID     string `json:"deviceId"`
	ProjectID    string `json:"projectId"`
	Revision     int64  `json:"revision,string"`
}

// sessionPreferenceKey identifies the recipient and preference scope whose
// latest revision must eventually reach the browser. Coalescing by this key
// lets lower or duplicate revisions be discarded without ever losing the
// highest committed revision for that recipient device/project.
type sessionPreferenceKey struct {
	UserID    string
	DeviceID  string
	ProjectID string
}

type sessionPreferenceEventSubscriber struct {
	id        string
	userID    string
	ch        chan sessionPreferenceEvent
	coalesced map[sessionPreferenceKey]sessionPreferenceEvent
}

type grantEvent struct {
	TargetUserID string `json:"targetUserId"`
	DeviceID     string `json:"deviceId,omitempty"`
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	Role         string `json:"role,omitempty"`
	Action       string `json:"action"`
}

// sessionDeletionEvent is the Cloud-origin targeted deletion event. It carries
// the deleted session IDs (not just the root) so a browser receiving the event
// can drop every cached card in a single reconciliation pass.
type sessionDeletionEvent struct {
	TargetUserID      string   `json:"targetUserId"`
	DeviceID          string   `json:"deviceId"`
	ProjectID         string   `json:"projectId,omitempty"`
	DeletedSessionIDs []string `json:"deletedSessionIds"`
}

type sessionDeletionEventSubscriber struct {
	id     string
	userID string
	ch     chan sessionDeletionEvent
}

type eventSubscriber struct {
	id string
	ch chan protocol.Envelope
}

type grantEventSubscriber struct {
	id     string
	userID string
	ch     chan grantEvent
}

type deviceEventBridges struct {
	mu          sync.Mutex
	deviceLocks [256]sync.Mutex
	bridges     map[string]*deviceEventBridge
	target      protocol.RouteTarget
	name        string
}

type deviceEventBridge struct {
	deviceID        string
	subscriptionID  string
	tunnel          *agentTunnel
	hub             *eventHub
	target          protocol.RouteTarget
	name            string
	events          chan protocol.Envelope
	subscribers     map[string]deviceEventSubscriber
	latestSnapshots map[string]protocol.Envelope
}

type deviceEventSubscriber struct {
	ch chan protocol.Envelope
}

// piEventBaseline 是网页订阅者提供的增量起点，使用 native 会话 id 与 cwd。
// 只用于建立设备级 Agent 订阅时的一次追赶。
type piEventBaseline struct {
	SessionID string
	Cwd       string
	MessageID string
}

func (b *deviceEventBridge) closeSubscribersLocked() {
	for id, subscriber := range b.subscribers {
		delete(b.subscribers, id)
		close(subscriber.ch)
	}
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

func newGrantEventHub() *grantEventHub {
	hub := &grantEventHub{
		register:   make(chan grantEventSubscriber),
		unregister: make(chan string),
		publish:    make(chan grantEvent, 128),
	}
	go hub.run()
	return hub
}

func newSessionDeletionEventHub() *sessionDeletionEventHub {
	hub := &sessionDeletionEventHub{
		register:   make(chan sessionDeletionEventSubscriber),
		unregister: make(chan string),
		publish:    make(chan sessionDeletionEvent, 128),
		pending:    map[sessionDeletionPendingKey]*sessionDeletionEvent{},
	}
	go hub.run()
	return hub
}

func newSessionPreferenceEventHub() *sessionPreferenceEventHub {
	hub := &sessionPreferenceEventHub{
		register:   make(chan sessionPreferenceEventSubscriber),
		unregister: make(chan string),
		publish:    make(chan sessionPreferenceEvent, 128),
		pending:    map[sessionPreferenceKey]sessionPreferenceEvent{},
	}
	go hub.run()
	return hub
}

func newDeviceEventBridges() *deviceEventBridges {
	return newTargetEventBridges(protocol.RouteTargetOpencode, "opencode")
}

func newPiEventBridges() *deviceEventBridges {
	return newTargetEventBridges(protocol.RouteTargetPi, "pi")
}

func newTargetEventBridges(target protocol.RouteTarget, name string) *deviceEventBridges {
	return &deviceEventBridges{bridges: map[string]*deviceEventBridge{}, target: target, name: name}
}

func (b *deviceEventBridges) lockDevice(deviceID string) func() {
	var hash uint32 = 2166136261
	for i := 0; i < len(deviceID); i++ {
		hash ^= uint32(deviceID[i])
		hash *= 16777619
	}
	deviceMu := &b.deviceLocks[hash%uint32(len(b.deviceLocks))]
	deviceMu.Lock()
	return deviceMu.Unlock
}

func (b *deviceEventBridges) subscribe(ctx context.Context, deviceID string, tunnel *agentTunnel, events *eventHub) (chan protocol.Envelope, func(), error) {
	return b.subscribeWithBaseline(ctx, deviceID, tunnel, events, piEventBaseline{})
}

// subscribeWithBaseline 只给 Pi 事件使用：把订阅者的增量起点随设备订阅下发。
func (b *deviceEventBridges) subscribeWithBaseline(ctx context.Context, deviceID string, tunnel *agentTunnel, events *eventHub, baseline piEventBaseline) (chan protocol.Envelope, func(), error) {
	subscriberToken, err := randomToken()
	if err != nil {
		return nil, nil, err
	}
	subscriberID := "websub_" + subscriberToken[:16]

	unlockDevice := b.lockDevice(deviceID)
	defer unlockDevice()

	b.mu.Lock()
	bridge := b.bridges[deviceID]
	var stale *deviceEventBridge
	if bridge != nil && bridge.tunnel != tunnel {
		delete(b.bridges, deviceID)
		stale = bridge
		bridge.closeSubscribersLocked()
		bridge = nil
		zap.L().Warn(b.name+" event bridge replaced stale tunnel", zap.String("deviceID", deviceID), zap.String("subscriptionID", stale.subscriptionID))
	}
	if stale != nil {
		b.mu.Unlock()
		b.closeBridge(stale)
		b.mu.Lock()
		bridge = b.bridges[deviceID]
	}
	if bridge == nil {
		subscriptionToken, err := randomToken()
		if err != nil {
			b.mu.Unlock()
			return nil, nil, err
		}
		subscriptionID := "devsub_" + subscriptionToken[:16]
		eventCh := events.subscribe(subscriptionID)
		bridge = &deviceEventBridge{
			deviceID:        deviceID,
			subscriptionID:  subscriptionID,
			tunnel:          tunnel,
			hub:             events,
			target:          b.target,
			name:            b.name,
			events:          eventCh,
			subscribers:     map[string]deviceEventSubscriber{},
			latestSnapshots: map[string]protocol.Envelope{},
		}
		requestCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		b.mu.Unlock()
		// 只有第一个订阅者的基线会随设备订阅下发；后续网页依靠 chat.history 对齐。
		query := url.Values{}
		if baseline.MessageID != "" {
			query.Set("baselineSessionId", baseline.SessionID)
			query.Set("baselineCwd", baseline.Cwd)
			query.Set("baselineMessageId", baseline.MessageID)
		}
		response, err := tunnel.request(requestCtx, protocol.Envelope{Method: http.MethodGet, Path: "/event", SubscriptionID: subscriptionID, Target: b.target, Query: query.Encode()})
		cancel()
		if err != nil {
			events.unsubscribe(subscriptionID)
			return nil, nil, err
		}
		if !response.OK {
			events.unsubscribe(subscriptionID)
			return nil, nil, errors.New(response.Error)
		}
		b.mu.Lock()
		b.bridges[deviceID] = bridge
		zap.L().Info(b.name+" event bridge created", zap.String("deviceID", deviceID), zap.String("subscriptionID", subscriptionID))
		go b.runBridge(deviceID, bridge)
	} else {
		zap.L().Info(b.name+" event bridge reused", zap.String("deviceID", deviceID), zap.String("subscriptionID", bridge.subscriptionID), zap.Int("subscriberCount", len(bridge.subscribers)))
	}

	ch := make(chan protocol.Envelope, 64)
	for _, eventName := range []string{"pi-approval-index", "pi-session-status-index"} {
		if snapshot, ok := bridge.latestSnapshots[eventName]; ok {
			ch <- snapshot
		}
	}
	bridge.subscribers[subscriberID] = deviceEventSubscriber{ch: ch}
	b.mu.Unlock()

	release := func() { b.unsubscribe(deviceID, subscriberID) }
	return ch, release, nil
}

func (b *deviceEventBridges) runBridge(deviceID string, bridge *deviceEventBridge) {
	for event := range bridge.events {
		unlockDevice := b.lockDevice(deviceID)
		b.mu.Lock()
		if b.bridges[deviceID] != bridge {
			b.mu.Unlock()
			unlockDevice()
			return
		}
		if b.target == protocol.RouteTargetPi && event.Event == "pi.reset" {
			delete(b.bridges, deviceID)
			bridge.closeSubscribersLocked()
			b.mu.Unlock()
			unlockDevice()
			b.closeBridge(bridge)
			return
		}
		if b.target == protocol.RouteTargetPi && (validPiApprovalIndexEnvelope(event) || validPiSessionStatusIndexEnvelope(event)) {
			if bridge.latestSnapshots == nil {
				bridge.latestSnapshots = map[string]protocol.Envelope{}
			}
			bridge.latestSnapshots[event.Event] = event
		}
		for id, subscriber := range bridge.subscribers {
			select {
			case subscriber.ch <- event:
			default:
				// A slow browser cannot safely resume after an event loss. Closing
				// its stream makes it reconnect through a snapshot boundary.
				delete(bridge.subscribers, id)
				close(subscriber.ch)
			}
		}
		b.mu.Unlock()
		unlockDevice()
	}
	b.removeBridge(deviceID, bridge)
}

func validPiApprovalIndexEnvelope(envelope protocol.Envelope) bool {
	if envelope.Event != "pi-approval-index" || len(envelope.Body) == 0 || hasDuplicateJSONKeys(envelope.Body) {
		return false
	}
	var event protocol.PiApprovalIndexEvent
	return decodeJSONStrict(&event, envelope.Body) == nil && event.Validate() == nil
}

func validPiSessionStatusIndexEnvelope(envelope protocol.Envelope) bool {
	if envelope.Event != "pi-session-status-index" || len(envelope.Body) == 0 || len(envelope.Body) > protocol.MaxPiStatusIndexBytes || hasDuplicateJSONKeys(envelope.Body) {
		return false
	}
	var event protocol.PiSessionStatusIndexEvent
	return decodeJSONStrict(&event, envelope.Body) == nil && event.Validate() == nil
}

func (b *deviceEventBridges) removeBridge(deviceID string, expected *deviceEventBridge) {
	unlockDevice := b.lockDevice(deviceID)
	defer unlockDevice()

	var cleanup *deviceEventBridge
	b.mu.Lock()
	if b.bridges[deviceID] == expected {
		delete(b.bridges, deviceID)
		cleanup = expected
		expected.closeSubscribersLocked()
	}
	b.mu.Unlock()
	if cleanup != nil {
		b.closeBridge(cleanup)
	}
}

func (b *deviceEventBridges) unsubscribe(deviceID string, subscriberID string) {
	unlockDevice := b.lockDevice(deviceID)
	defer unlockDevice()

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
	unlockDevice := b.lockDevice(deviceID)
	defer unlockDevice()

	var cleanup *deviceEventBridge
	b.mu.Lock()
	if bridge := b.bridges[deviceID]; bridge != nil {
		delete(b.bridges, deviceID)
		cleanup = bridge
		bridge.closeSubscribersLocked()
	}
	b.mu.Unlock()
	if cleanup != nil {
		b.closeBridge(cleanup)
	}
}

func (b *deviceEventBridges) closeBridge(bridge *deviceEventBridge) {
	zap.L().Info(bridge.name+" event bridge closed", zap.String("deviceID", bridge.deviceID), zap.String("subscriptionID", bridge.subscriptionID))
	bridge.hub.unsubscribe(bridge.subscriptionID)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _ = bridge.tunnel.request(ctx, protocol.Envelope{Method: http.MethodDelete, Path: "/event", SubscriptionID: bridge.subscriptionID, Target: bridge.target})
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
				delete(subscribers, event.SubscriptionID)
				close(ch)
				zap.L().Warn("event hub subscriber overflow", zap.String("subscriptionID", event.SubscriptionID), zap.String("event", event.Event))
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
		// The hub owns channel closure. Queue the removal rather than silently
		// losing a state mutation for a browser that cannot reconcile it.
		go h.unsubscribe(event.SubscriptionID)
		zap.L().Warn("event hub publish overflow", zap.String("subscriptionID", event.SubscriptionID), zap.String("event", event.Event))
	}
}

func (h *grantEventHub) run() {
	subscribers := map[string]grantEventSubscriber{}
	for {
		select {
		case subscriber := <-h.register:
			subscribers[subscriber.id] = subscriber
		case id := <-h.unregister:
			if subscriber, ok := subscribers[id]; ok {
				delete(subscribers, id)
				close(subscriber.ch)
			}
		case event := <-h.publish:
			for _, subscriber := range subscribers {
				if subscriber.userID != event.TargetUserID {
					continue
				}
				select {
				case subscriber.ch <- event:
				default:
					zap.L().Warn("grant event hub dropped event", zap.String("targetUserID", event.TargetUserID), zap.String("resourceType", event.ResourceType), zap.String("resourceID", event.ResourceID))
				}
			}
		}
	}
}

func (h *grantEventHub) subscribe(userID string) (chan grantEvent, func()) {
	id, err := randomToken()
	if err != nil {
		id = fmt.Sprintf("grantsub_%d", time.Now().UnixNano())
	} else {
		id = "grantsub_" + id[:16]
	}
	ch := make(chan grantEvent, 16)
	h.register <- grantEventSubscriber{id: id, userID: userID, ch: ch}
	return ch, func() { h.unregister <- id }
}

func (h *grantEventHub) send(event grantEvent) {
	if event.TargetUserID == "" {
		return
	}
	select {
	case h.publish <- event:
	default:
		zap.L().Warn("grant event hub publish queue full", zap.String("targetUserID", event.TargetUserID), zap.String("resourceType", event.ResourceType), zap.String("resourceID", event.ResourceID))
	}
}

func (h *sessionDeletionEventHub) run() {
	subscribers := map[string]sessionDeletionEventSubscriber{}
	for {
		select {
		case subscriber := <-h.register:
			subscribers[subscriber.id] = subscriber
			h.drainPendingFor(subscriber.userID)
		case id := <-h.unregister:
			if subscriber, ok := subscribers[id]; ok {
				delete(subscribers, id)
				close(subscriber.ch)
			}
		case event := <-h.publish:
			for _, subscriber := range subscribers {
				if subscriber.userID != event.TargetUserID {
					continue
				}
				select {
				case subscriber.ch <- event:
				default:
					h.coalescePending(event)
					delete(subscribers, subscriber.id)
					close(subscriber.ch)
					zap.L().Warn("session deletion event hub dropped slow subscriber", zap.String("targetUserID", event.TargetUserID), zap.Int("sessionCount", len(event.DeletedSessionIDs)))
				}
			}
		}
	}
}

func (h *sessionDeletionEventHub) subscribe(userID string) (chan sessionDeletionEvent, func()) {
	id, err := randomToken()
	if err != nil {
		id = fmt.Sprintf("deletesub_%d", time.Now().UnixNano())
	} else {
		id = "deletesub_" + id[:16]
	}
	ch := make(chan sessionDeletionEvent, 16)
	h.register <- sessionDeletionEventSubscriber{id: id, userID: userID, ch: ch}
	return ch, func() { h.unregister <- id }
}

// sessionDeletionSendTimeout bounds how long send() waits on a saturated
// publish channel before coalescing into the pending map. Tests may override.
var sessionDeletionSendTimeout = 2 * time.Second

func (h *sessionDeletionEventHub) send(event sessionDeletionEvent) {
	if event.TargetUserID == "" || len(event.DeletedSessionIDs) == 0 {
		return
	}
	// Block briefly to enqueue so the event reaches a subscriber before we
	// silently drop. A short timeout guards against a stuck hub goroutine; on
	// timeout we coalesce into a pending entry keyed on the target user so the
	// next drain still surfaces the deletion rather than dropping it
	// entirely. The pending entry is coalesced per target so repeated
	// overflows cannot grow without bound.
	select {
	case h.publish <- event:
		return
	case <-time.After(sessionDeletionSendTimeout):
	}
	h.coalescePending(event)
	zap.L().Warn("session deletion event hub publish queue blocked; coalesced pending", zap.String("targetUserID", event.TargetUserID), zap.Int("sessionCount", len(event.DeletedSessionIDs)))
}

// coalescePending stores an overflow event keyed on the target user and device
// so the next register/drain surfaces the deletion. Cross-device events are
// never merged into one frame.
func (h *sessionDeletionEventHub) coalescePending(event sessionDeletionEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.mergePendingLocked(event)
}

// mergePendingLocked merges event into the pending map under h.mu. If a
// same-key entry already exists the session IDs are unioned and the project
// is filled in when empty. New same-key events that arrive between a snapshot
// deletion and a failed restoration are never overwritten.
func (h *sessionDeletionEventHub) mergePendingLocked(event sessionDeletionEvent) {
	if h.pending == nil {
		h.pending = map[sessionDeletionPendingKey]*sessionDeletionEvent{}
	}
	key := sessionDeletionPendingKey{UserID: event.TargetUserID, DeviceID: event.DeviceID}
	existing, ok := h.pending[key]
	if !ok {
		h.pending[key] = &sessionDeletionEvent{
			TargetUserID:      event.TargetUserID,
			DeviceID:          event.DeviceID,
			ProjectID:         event.ProjectID,
			DeletedSessionIDs: append([]string(nil), event.DeletedSessionIDs...),
		}
		return
	}
	seen := map[string]struct{}{}
	for _, id := range existing.DeletedSessionIDs {
		seen[id] = struct{}{}
	}
	for _, id := range event.DeletedSessionIDs {
		if _, dup := seen[id]; !dup {
			existing.DeletedSessionIDs = append(existing.DeletedSessionIDs, id)
			seen[id] = struct{}{}
		}
	}
	if event.ProjectID != "" {
		existing.ProjectID = event.ProjectID
	}
}

// drainPendingFor flushes any coalesced pending deletion events for the target
// user by re-enqueuing them on the publish channel. It snapshots under h.mu
// then sends without holding the mutex so the publish channel (read by this
// same goroutine) cannot deadlock.
func (h *sessionDeletionEventHub) drainPendingFor(targetUserID string) {
	h.mu.Lock()
	if h.pending == nil {
		h.mu.Unlock()
		return
	}
	var drained []*sessionDeletionEvent
	var drainedKeys []sessionDeletionPendingKey
	for key, event := range h.pending {
		if key.UserID != targetUserID {
			continue
		}
		drained = append(drained, event)
		drainedKeys = append(drainedKeys, key)
	}
	for _, key := range drainedKeys {
		delete(h.pending, key)
	}
	h.mu.Unlock()
	for i, event := range drained {
		select {
		case h.publish <- *event:
		default:
			h.mu.Lock()
			for j := i; j < len(drained); j++ {
				h.mergePendingLocked(*drained[j])
			}
			h.mu.Unlock()
			return
		}
	}
}

func (h *sessionPreferenceEventHub) run() {
	subscribers := map[string]*sessionPreferenceEventSubscriber{}
	flushTicker := time.NewTicker(sessionPreferenceCoalesceFlushInterval)
	defer flushTicker.Stop()
	for {
		select {
		case subscriber := <-h.register:
			entry := subscriber
			subscribers[entry.id] = &entry
		case id := <-h.unregister:
			if subscriber, ok := subscribers[id]; ok {
				delete(subscribers, id)
				close(subscriber.ch)
			}
		case event := <-h.publish:
			h.drainPending()
			for _, subscriber := range subscribers {
				if subscriber.userID == event.TargetUserID {
					subscriber.coalesce(event)
				}
			}
			h.flushSubscribers(subscribers)
		case <-flushTicker.C:
			h.drainPending()
			h.flushSubscribers(subscribers)
		}
	}
}

func (h *sessionPreferenceEventHub) subscribe(userID string) (chan sessionPreferenceEvent, func()) {
	id, err := randomToken()
	if err != nil {
		id = fmt.Sprintf("prefsub_%d", time.Now().UnixNano())
	} else {
		id = "prefsub_" + id[:16]
	}
	ch := make(chan sessionPreferenceEvent, 16)
	h.register <- sessionPreferenceEventSubscriber{id: id, userID: userID, ch: ch, coalesced: map[sessionPreferenceKey]sessionPreferenceEvent{}}
	return ch, func() { h.unregister <- id }
}

func (h *sessionPreferenceEventHub) send(event sessionPreferenceEvent) {
	if event.TargetUserID == "" || event.DeviceID == "" || event.ProjectID == "" || event.Revision < 1 {
		return
	}
	key := sessionPreferenceKey{UserID: event.TargetUserID, DeviceID: event.DeviceID, ProjectID: event.ProjectID}
	h.pendingMu.Lock()
	defer h.pendingMu.Unlock()
	if pending, ok := h.pending[key]; ok && pending.Revision >= event.Revision {
		return
	}
	h.pending[key] = event
	h.enqueuePendingLocked()
}

// enqueuePendingLocked moves coalesced pending revisions into publish while it
// has capacity. It must only be called with pendingMu held.
func (h *sessionPreferenceEventHub) enqueuePendingLocked() {
	for key, event := range h.pending {
		select {
		case h.publish <- event:
			delete(h.pending, key)
		default:
			return
		}
	}
}

func (h *sessionPreferenceEventHub) drainPending() {
	h.pendingMu.Lock()
	h.enqueuePendingLocked()
	h.pendingMu.Unlock()
}

func (h *sessionPreferenceEventHub) flushSubscribers(subscribers map[string]*sessionPreferenceEventSubscriber) {
	for _, subscriber := range subscribers {
		subscriber.flushCoalesced()
	}
}

func (s *sessionPreferenceEventSubscriber) coalesce(event sessionPreferenceEvent) {
	key := sessionPreferenceKey{UserID: event.TargetUserID, DeviceID: event.DeviceID, ProjectID: event.ProjectID}
	if pending, ok := s.coalesced[key]; ok && pending.Revision >= event.Revision {
		return
	}
	s.coalesced[key] = event
}

func (s *sessionPreferenceEventSubscriber) flushCoalesced() {
	for key, event := range s.coalesced {
		select {
		case s.ch <- event:
			delete(s.coalesced, key)
		default:
			return
		}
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
	// Device-visibility/scope authorization is checked before the backend
	// capability gate so an unauthorized/invisible caller never learns whether
	// the device supports OpenCode (non-disclosing 401/404/403 first).
	scope := s.opencodeEventScope(user, deviceID, resourceRoleViewer)
	if !scope.Allowed() {
		zap.L().Warn("opencode events device access denied", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusForbidden, "opencode_not_supported", "device backend does not support opencode")
		return
	}
	// presence 登记（ADR-0099）：连接打开期间该用户在此设备上算「在看」。
	s.piPresenceAdd(user.ID, deviceID)
	defer s.piPresenceRemove(user.ID, deviceID)
	flusher, ok := w.(http.Flusher)
	if !ok {
		zap.L().Error("opencode events streaming unavailable", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
		writeError(w, http.StatusInternalServerError, "streaming_unavailable", "streaming is not supported")
		return
	}
	startedAt := time.Now()
	eventsSent := 0
	var release func()
	grantEvents, releaseGrantEvents := s.grantEvents.subscribe(user.ID)
	preferenceEvents, releasePreferenceEvents := s.preferenceEvents.subscribe(user.ID)
	deletionEvents, releaseDeletionEvents := s.sessionDeletionEvents.subscribe(user.ID)
	defer func() {
		if release != nil {
			release()
		}
		releaseGrantEvents()
		releasePreferenceEvents()
		releaseDeletionEvents()
		zap.L().Info("opencode events stream closed", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username), zap.Duration("duration", time.Since(startedAt)), zap.Int("eventsSent", eventsSent))...)
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	retrySubscribe := time.NewTicker(2 * time.Second)
	defer retrySubscribe.Stop()
	refreshScope := time.NewTicker(30 * time.Second)
	defer refreshScope.Stop()

	var events chan protocol.Envelope
	lastAgentOffline := false
	connected := false
	trySubscribe := func() {
		if events != nil {
			return
		}
		tunnel := s.tunnels.get(deviceID)
		if tunnel == nil {
			if !lastAgentOffline {
				zap.L().Warn("opencode events agent offline", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
				eventsSent++
				writeOpencodeSSE(w, "agent_offline", "", "", map[string]string{"message": "device agent is offline"})
				flusher.Flush()
				lastAgentOffline = true
			}
			return
		}
		nextEvents, nextRelease, err := s.eventBridges.subscribe(r.Context(), deviceID, tunnel, s.events)
		if err != nil {
			zap.L().Warn("opencode events subscribe failed", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username), zap.Error(err))...)
			eventsSent++
			writeOpencodeSSE(w, "event_subscribe_failed", "", "", map[string]string{"message": fmt.Sprintf("event subscribe failed: %v", err)})
			flusher.Flush()
			return
		}
		events = nextEvents
		release = nextRelease
		lastAgentOffline = false
		if !connected {
			eventsSent++
			writeOpencodeSSE(w, "connected", "", "", map[string]string{"deviceId": deviceID})
			flusher.Flush()
			connected = true
			zap.L().Info("opencode events stream connected", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
		}
	}
	trySubscribe()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			_, _ = fmt.Fprintf(w, ": keepalive\nevent: keepalive\ndata: %s\n\n", mustJSON(map[string]string{"deviceId": deviceID}))
			flusher.Flush()
		case <-retrySubscribe.C:
			trySubscribe()
		case <-refreshScope.C:
			scope = s.opencodeEventScope(user, deviceID, resourceRoleViewer)
		case grantEvent, ok := <-grantEvents:
			if !ok {
				grantEvents = nil
				continue
			}
			scope = s.opencodeEventScope(user, deviceID, resourceRoleViewer)
			eventsSent++
			writeCloudOpencodeSSE(w, "resource_grants_changed", "", "", grantEvent)
			flusher.Flush()
		case preferenceEvent, ok := <-preferenceEvents:
			if !ok {
				preferenceEvents = nil
				continue
			}
			if preferenceEvent.DeviceID != deviceID {
				continue
			}
			eventsSent++
			writeCloudOpencodeSSE(w, "session_preferences_changed", preferenceEvent.ProjectID, "", preferenceEvent)
			flusher.Flush()
		case deletionEvent, ok := <-deletionEvents:
			if !ok {
				return
			}
			if deletionEvent.DeviceID != deviceID {
				continue
			}
			eventsSent++
			writeCloudOpencodeSSE(w, "session_deleted", deletionEvent.ProjectID, "", deletionEvent)
			flusher.Flush()
		case event, ok := <-events:
			if !ok {
				if release != nil {
					release()
					release = nil
				}
				eventsSent++
				writeOpencodeSSE(w, "event_subscribe_failed", "", "", map[string]string{"message": "event bridge closed"})
				flusher.Flush()
				return
			}
			name := event.Event
			if name == "" {
				name = "message"
			}
			allowed := s.canSendOpencodeEvent(scope, event)
			debug := opencodeEventDebug(event)
			if shouldLogOpencodeEventDebug(debug.EventType) {
				zap.L().Info("opencode event routing decision", append(requestLogFields(r),
					zap.String("deviceID", deviceID),
					zap.String("userID", user.ID),
					zap.String("username", user.Username),
					zap.String("eventType", debug.EventType),
					zap.String("sessionID", debug.SessionID),
					zap.String("messageID", debug.MessageID),
					zap.String("partID", debug.PartID),
					zap.String("projectPath", event.ProjectPath),
					zap.String("projectID", event.ProjectID),
					zap.Bool("hasPartSessionID", debug.HasPartSessionID),
					zap.Bool("hasPartMessageID", debug.HasPartMessageID),
					zap.Bool("scopeFullDevice", scope.FullDevice),
					zap.Bool("forwarded", allowed),
					zap.String("dropReason", s.opencodeEventDropReason(scope, event)),
				)...)
			}
			if !allowed {
				continue
			}
			eventsSent++
			writeOpencodeSSE(w, name, event.ProjectID, event.ProjectPath, json.RawMessage(event.Body), opencodeEventCursor(event))
			flusher.Flush()
		}
	}
}

func (s *Server) handleDeviceOpencodeEventsWS(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		zap.L().Warn("opencode events websocket auth failed", append(requestLogFields(r), zap.String("deviceID", deviceID))...)
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// Device-visibility/scope authorization is checked before the backend
	// capability gate so an unauthorized/invisible caller never learns whether
	// the device supports OpenCode (non-disclosing 401/404/403 first).
	scope := s.opencodeEventScope(user, deviceID, resourceRoleViewer)
	if !scope.Allowed() {
		zap.L().Warn("opencode events websocket device access denied", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusForbidden, "opencode_not_supported", "device backend does not support opencode")
		return
	}
	// presence 登记（ADR-0099）。
	s.piPresenceAdd(user.ID, deviceID)
	defer s.piPresenceRemove(user.ID, deviceID)
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	startedAt := time.Now()
	eventsSent := 0
	var release func()
	grantEvents, releaseGrantEvents := s.grantEvents.subscribe(user.ID)
	preferenceEvents, releasePreferenceEvents := s.preferenceEvents.subscribe(user.ID)
	deletionEvents, releaseDeletionEvents := s.sessionDeletionEvents.subscribe(user.ID)
	defer func() {
		if release != nil {
			release()
		}
		releaseGrantEvents()
		releasePreferenceEvents()
		releaseDeletionEvents()
		zap.L().Info("opencode events websocket closed", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username), zap.Duration("duration", time.Since(startedAt)), zap.Int("eventsSent", eventsSent))...)
	}()

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	retrySubscribe := time.NewTicker(2 * time.Second)
	defer retrySubscribe.Stop()
	refreshScope := time.NewTicker(30 * time.Second)
	defer refreshScope.Stop()

	var events chan protocol.Envelope
	lastAgentOffline := false
	connected := false
	trySubscribe := func() bool {
		if events != nil {
			return true
		}
		tunnel := s.tunnels.get(deviceID)
		if tunnel == nil {
			if !lastAgentOffline {
				zap.L().Warn("opencode events websocket agent offline", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
				eventsSent++
				if err := writeOpencodeWS(r.Context(), conn, "agent_offline", "", "", map[string]string{"message": "device agent is offline"}); err != nil {
					return false
				}
				lastAgentOffline = true
			}
			return true
		}
		nextEvents, nextRelease, err := s.eventBridges.subscribe(r.Context(), deviceID, tunnel, s.events)
		if err != nil {
			zap.L().Warn("opencode events websocket subscribe failed", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username), zap.Error(err))...)
			eventsSent++
			if err := writeOpencodeWS(r.Context(), conn, "event_subscribe_failed", "", "", map[string]string{"message": fmt.Sprintf("event subscribe failed: %v", err)}); err != nil {
				return false
			}
			return true
		}
		events = nextEvents
		release = nextRelease
		lastAgentOffline = false
		if !connected {
			eventsSent++
			if err := writeOpencodeWS(r.Context(), conn, "connected", "", "", map[string]string{"deviceId": deviceID}); err != nil {
				return false
			}
			connected = true
			zap.L().Info("opencode events websocket connected", append(requestLogFields(r), zap.String("deviceID", deviceID), zap.String("userID", user.ID), zap.String("username", user.Username))...)
		}
		return true
	}
	if !trySubscribe() {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			if err := writeOpencodeWS(r.Context(), conn, "keepalive", "", "", map[string]string{"deviceId": deviceID}); err != nil {
				return
			}
		case <-retrySubscribe.C:
			if !trySubscribe() {
				return
			}
		case <-refreshScope.C:
			scope = s.opencodeEventScope(user, deviceID, resourceRoleViewer)
		case grantEvent, ok := <-grantEvents:
			if !ok {
				grantEvents = nil
				continue
			}
			scope = s.opencodeEventScope(user, deviceID, resourceRoleViewer)
			eventsSent++
			if err := writeCloudOpencodeWS(r.Context(), conn, "resource_grants_changed", "", "", grantEvent); err != nil {
				return
			}
		case preferenceEvent, ok := <-preferenceEvents:
			if !ok {
				preferenceEvents = nil
				continue
			}
			if preferenceEvent.DeviceID != deviceID {
				continue
			}
			eventsSent++
			if err := writeCloudOpencodeWS(r.Context(), conn, "session_preferences_changed", preferenceEvent.ProjectID, "", preferenceEvent); err != nil {
				return
			}
		case deletionEvent, ok := <-deletionEvents:
			if !ok {
				return
			}
			if deletionEvent.DeviceID != deviceID {
				continue
			}
			eventsSent++
			if err := writeCloudOpencodeWS(r.Context(), conn, "session_deleted", deletionEvent.ProjectID, "", deletionEvent); err != nil {
				return
			}
		case event, ok := <-events:
			if !ok {
				if release != nil {
					release()
					release = nil
				}
				eventsSent++
				_ = writeOpencodeWS(r.Context(), conn, "event_subscribe_failed", "", "", map[string]string{"message": "event bridge closed"})
				return
			}
			name := event.Event
			if name == "" {
				name = "message"
			}
			allowed := s.canSendOpencodeEvent(scope, event)
			debug := opencodeEventDebug(event)
			if shouldLogOpencodeEventDebug(debug.EventType) {
				zap.L().Info("opencode event routing decision", append(requestLogFields(r),
					zap.String("deviceID", deviceID),
					zap.String("userID", user.ID),
					zap.String("username", user.Username),
					zap.String("eventType", debug.EventType),
					zap.String("sessionID", debug.SessionID),
					zap.String("messageID", debug.MessageID),
					zap.String("partID", debug.PartID),
					zap.String("projectPath", event.ProjectPath),
					zap.String("projectID", event.ProjectID),
					zap.Bool("hasPartSessionID", debug.HasPartSessionID),
					zap.Bool("hasPartMessageID", debug.HasPartMessageID),
					zap.Bool("scopeFullDevice", scope.FullDevice),
					zap.Bool("forwarded", allowed),
					zap.String("dropReason", s.opencodeEventDropReason(scope, event)),
				)...)
			}
			if !allowed {
				continue
			}
			eventsSent++
			if err := writeOpencodeWS(r.Context(), conn, name, event.ProjectID, event.ProjectPath, json.RawMessage(event.Body), opencodeEventCursor(event)); err != nil {
				return
			}
		}
	}
}

func (s *Server) handleDeviceControlEventsWS(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if !s.canAccessDevice(user, deviceID, resourceRoleViewer) {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	// presence 登记（ADR-0099）：控制通道打开期间该用户在此设备上算「在看」。
	s.piPresenceAdd(user.ID, deviceID)
	defer s.piPresenceRemove(user.ID, deviceID)

	grantEvents, releaseGrantEvents := s.grantEvents.subscribe(user.ID)
	preferenceEvents, releasePreferenceEvents := s.preferenceEvents.subscribe(user.ID)
	deletionEvents, releaseDeletionEvents := s.sessionDeletionEvents.subscribe(user.ID)
	defer releaseGrantEvents()
	defer releasePreferenceEvents()
	defer releaseDeletionEvents()
	if err := writeOpencodeWS(r.Context(), conn, "connected", "", "", map[string]string{"deviceId": deviceID}); err != nil {
		return
	}

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	refreshAccess := time.NewTicker(30 * time.Second)
	defer refreshAccess.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			if err := writeOpencodeWS(r.Context(), conn, "keepalive", "", "", map[string]string{"deviceId": deviceID}); err != nil {
				return
			}
		case <-refreshAccess.C:
			currentUser, valid := s.auth.userForToken(cookie.Value)
			if !valid || currentUser.ID != user.ID || !s.canAccessDevice(currentUser, deviceID, resourceRoleViewer) {
				_ = conn.Close(websocket.StatusPolicyViolation, "access revoked")
				return
			}
		case event, ok := <-grantEvents:
			if !ok {
				grantEvents = nil
				continue
			}
			if err := writeCloudOpencodeWS(r.Context(), conn, "resource_grants_changed", "", "", event); err != nil {
				return
			}
		case event, ok := <-preferenceEvents:
			if !ok {
				preferenceEvents = nil
				continue
			}
			if event.DeviceID != deviceID {
				continue
			}
			if err := writeCloudOpencodeWS(r.Context(), conn, "session_preferences_changed", event.ProjectID, "", event); err != nil {
				return
			}
		case event, ok := <-deletionEvents:
			if !ok {
				return
			}
			if event.DeviceID != deviceID {
				continue
			}
			if err := writeCloudOpencodeWS(r.Context(), conn, "session_deleted", event.ProjectID, "", event); err != nil {
				return
			}
		}
	}
}

type opencodeEventScope struct {
	FullDevice         bool
	ProjectIDs         map[string]bool
	OpencodeProjectIDs map[string]bool
	ProjectPaths       map[string]bool
	SessionIDs         map[string]bool
	user               User
	minRole            string
}

func (s opencodeEventScope) Allowed() bool {
	return s.FullDevice || len(s.ProjectIDs) > 0 || len(s.OpencodeProjectIDs) > 0 || len(s.ProjectPaths) > 0 || len(s.SessionIDs) > 0
}

func (s *Server) opencodeEventScope(user User, deviceID string, minRole string) opencodeEventScope {
	scope := opencodeEventScope{ProjectIDs: map[string]bool{}, OpencodeProjectIDs: map[string]bool{}, ProjectPaths: map[string]bool{}, SessionIDs: map[string]bool{}, user: user, minRole: minRole}
	if !s.devices.active(deviceID) {
		return scope
	}
	if s.canAccessDevice(user, deviceID, minRole) {
		scope.FullDevice = true
		return scope
	}
	projects, _ := s.resources.listProjects()
	totalOpencodeIDs := map[string]int{}
	scopeOpencodeIDCount := map[string]int{}
	for _, project := range projects {
		if project.DeviceID != deviceID {
			continue
		}
		// Pi backend projects are owned by the dedicated Pi project API; never
		// authorize or reveal OpenCode events via a same-cwd Pi project grant.
		// Only OpenCode-backed projects contribute to OpenCode event scope.
		if project.BackendKind != string(protocol.BackendKindOpencode) {
			continue
		}
		if project.OpencodeProjectID != "" {
			totalOpencodeIDs[project.OpencodeProjectID]++
		}
	}
	for _, project := range projects {
		if project.DeviceID != deviceID || project.BackendKind != string(protocol.BackendKindOpencode) || !s.canAccessProject(user, project.ID, minRole) {
			continue
		}
		scope.ProjectIDs[project.ID] = true
		if project.OpencodeProjectID != "" {
			scopeOpencodeIDCount[project.OpencodeProjectID]++
		}
		if project.Directory != "" {
			scope.ProjectPaths[project.Directory] = true
		}
	}
	for id, count := range scopeOpencodeIDCount {
		if id == "global" {
			continue
		}
		if totalOpencodeIDs[id] == count {
			scope.OpencodeProjectIDs[id] = true
		}
	}
	sessions, _ := s.resources.listSessions()
	for _, session := range sessions {
		if session.DeviceID != deviceID {
			continue
		}
		if scope.ProjectIDs[session.ProjectID] || (session.Directory != "" && scope.ProjectPaths[session.Directory]) {
			scope.SessionIDs[session.ID] = true
			continue
		}
		if session.ProjectID == "" && session.Directory == "" && session.OpencodeProjectID != "" && scope.OpencodeProjectIDs[session.OpencodeProjectID] {
			scope.SessionIDs[session.ID] = true
			continue
		}
		if s.canAccessSession(user, session.ID, minRole) {
			scope.SessionIDs[session.ID] = true
		}
	}
	return scope
}

type opencodeEventResource struct {
	ProjectID   string
	ProjectPath string
	SessionID   string
}

func (s *Server) canSendOpencodeEvent(scope opencodeEventScope, event protocol.Envelope) bool {
	if scope.FullDevice {
		return true
	}
	resource := extractOpencodeEventResource(event)
	if resource.SessionID != "" && resource.ProjectPath != "" {
		session, err := s.resources.sessionByID(resource.SessionID)
		if err != nil || session.Directory != resource.ProjectPath {
			return false
		}
		if !s.canAccessSessionResource(scope.user, session, scope.minRole) {
			return false
		}
	}
	if resource.SessionID != "" {
		if scope.SessionIDs[resource.SessionID] {
			return true
		}
		if session, err := s.resources.sessionByID(resource.SessionID); err == nil {
			if scope.ProjectIDs[session.ProjectID] {
				return true
			}
			if session.Directory != "" && scope.ProjectPaths[session.Directory] {
				return true
			}
			if session.ProjectID == "" && session.Directory == "" && session.OpencodeProjectID != "" && scope.OpencodeProjectIDs[session.OpencodeProjectID] {
				return true
			}
			return false
		}
	}
	if resource.ProjectPath != "" {
		return scope.ProjectPaths[resource.ProjectPath]
	}
	return resource.ProjectID != "" && scope.OpencodeProjectIDs[resource.ProjectID]
}

func (s *Server) opencodeEventDropReason(scope opencodeEventScope, event protocol.Envelope) string {
	if scope.FullDevice {
		return ""
	}
	if !scope.Allowed() {
		return "no_scope"
	}
	resource := extractOpencodeEventResource(event)
	if resource.SessionID != "" && resource.ProjectPath != "" {
		session, err := s.resources.sessionByID(resource.SessionID)
		if err != nil || session.Directory != resource.ProjectPath {
			return "project_path_not_allowed"
		}
		if !s.canAccessSessionResource(scope.user, session, scope.minRole) {
			return "project_path_not_allowed"
		}
	}
	if resource.SessionID != "" {
		if scope.SessionIDs[resource.SessionID] {
			return ""
		}
		if session, err := s.resources.sessionByID(resource.SessionID); err == nil {
			if scope.ProjectIDs[session.ProjectID] {
				return ""
			}
			if session.Directory != "" && scope.ProjectPaths[session.Directory] {
				return ""
			}
			if session.ProjectID == "" && session.Directory == "" && session.OpencodeProjectID != "" && scope.OpencodeProjectIDs[session.OpencodeProjectID] {
				return ""
			}
			return "session_project_not_allowed"
		}
		return "session_not_allowed"
	}
	if resource.ProjectPath != "" {
		if scope.ProjectPaths[resource.ProjectPath] {
			return ""
		}
		return "project_path_not_allowed"
	}
	if resource.ProjectID != "" {
		if scope.OpencodeProjectIDs[resource.ProjectID] {
			return ""
		}
		return "project_not_allowed"
	}
	return "missing_resource_identity"
}

func extractOpencodeEventResource(event protocol.Envelope) opencodeEventResource {
	resource := opencodeEventResource{ProjectID: event.ProjectID, ProjectPath: cleanDirectory(event.ProjectPath)}
	var body any
	if len(event.Body) > 0 && json.Unmarshal(event.Body, &body) == nil {
		if value := stringFromNested(body, "sessionID", "sessionId"); value != "" {
			resource.SessionID = value
		}
		if resource.ProjectPath == "" {
			resource.ProjectPath = cleanDirectory(stringFromNested(body, "projectPath", "directory"))
		}
		if resource.ProjectID == "" {
			resource.ProjectID = stringFromNested(body, "projectId", "projectID")
		}
	}
	return resource
}

type opencodeEventDebugInfo struct {
	EventType        string
	SessionID        string
	MessageID        string
	PartID           string
	HasPartSessionID bool
	HasPartMessageID bool
}

func opencodeEventDebug(event protocol.Envelope) opencodeEventDebugInfo {
	var body any
	if len(event.Body) == 0 || json.Unmarshal(event.Body, &body) != nil {
		return opencodeEventDebugInfo{}
	}
	return opencodeEventDebugInfo{
		EventType:        stringFromNested(body, "type"),
		SessionID:        firstStringFromNested(body, []string{"sessionID", "sessionId"}, []string{"properties", "sessionID"}, []string{"properties", "sessionId"}, []string{"properties", "part", "sessionID"}, []string{"properties", "part", "sessionId"}),
		MessageID:        firstStringFromNested(body, []string{"messageID", "messageId"}, []string{"properties", "messageID"}, []string{"properties", "messageId"}, []string{"properties", "info", "id"}, []string{"properties", "part", "messageID"}, []string{"properties", "part", "messageId"}),
		PartID:           firstStringFromNested(body, []string{"partID", "partId"}, []string{"properties", "partID"}, []string{"properties", "partId"}, []string{"properties", "part", "id"}),
		HasPartSessionID: firstStringFromNested(body, []string{"properties", "part", "sessionID"}, []string{"properties", "part", "sessionId"}) != "",
		HasPartMessageID: firstStringFromNested(body, []string{"properties", "part", "messageID"}, []string{"properties", "part", "messageId"}) != "",
	}
}

func shouldLogOpencodeEventDebug(eventType string) bool {
	switch eventType {
	case "message.updated", "message.part.updated", "message.part.removed", "session.idle", "session.status":
		return true
	default:
		return false
	}
}

func firstStringFromNested(value any, paths ...[]string) string {
	for _, path := range paths {
		if text := stringFromNested(value, path...); text != "" {
			return text
		}
	}
	return ""
}

func stringFromNested(value any, keys ...string) string {
	switch typed := value.(type) {
	case map[string]any:
		for _, key := range keys {
			if raw, ok := typed[key].(string); ok && raw != "" {
				return raw
			}
		}
		for _, raw := range typed {
			if result := stringFromNested(raw, keys...); result != "" {
				return result
			}
		}
	case []any:
		for _, raw := range typed {
			if result := stringFromNested(raw, keys...); result != "" {
				return result
			}
		}
	}
	return ""
}

func writeOpencodeSSE(w http.ResponseWriter, name string, projectID string, projectPath string, body any, cursor ...*opencodeEventCursorValue) {
	payload := mustJSON(opencodeEventPayload(name, projectID, projectPath, body, cursor...))
	_, _ = fmt.Fprint(w, "event: opencode\n")
	_, _ = fmt.Fprintf(w, "data: %s\n\n", payload)
}

func writeCloudOpencodeSSE(w http.ResponseWriter, name, projectID, projectPath string, body any) {
	frame := opencodeEventPayload(name, projectID, projectPath, body)
	frame["cloudOrigin"] = true
	payload := mustJSON(frame)
	_, _ = fmt.Fprintf(w, "event: opencode\ndata: %s\n\n", payload)
}

func writeOpencodeWS(ctx context.Context, conn *websocket.Conn, name string, projectID string, projectPath string, body any, cursor ...*opencodeEventCursorValue) error {
	payload, err := json.Marshal(opencodeEventPayload(name, projectID, projectPath, body, cursor...))
	if err != nil {
		return err
	}
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(payload); err != nil {
		_ = writer.Close()
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageBinary, buffer.Bytes())
}

func writeCloudOpencodeWS(ctx context.Context, conn *websocket.Conn, name, projectID, projectPath string, body any) error {
	frame := opencodeEventPayload(name, projectID, projectPath, body)
	frame["cloudOrigin"] = true
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(payload); err != nil {
		_ = writer.Close()
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageBinary, buffer.Bytes())
}

func opencodeEventPayload(name, projectID, projectPath string, body any, cursor ...*opencodeEventCursorValue) map[string]any {
	if object, ok := body.(map[string]any); ok {
		cleanBody := make(map[string]any, len(object))
		for key, value := range object {
			if key != "cloudOrigin" {
				cleanBody[key] = value
			}
		}
		body = cleanBody
	}
	payload := map[string]any{"event": name, "projectId": projectID, "projectPath": projectPath, "body": body}
	if len(cursor) == 1 && cursor[0] != nil {
		payload["epoch"] = cursor[0].Epoch
		payload["sequence"] = cursor[0].Sequence
	}
	return payload
}

type opencodeEventCursorValue struct {
	Epoch    string
	Sequence uint64
}

func opencodeEventCursor(event protocol.Envelope) *opencodeEventCursorValue {
	var epoch, sequenceValue string
	for name, value := range event.Headers {
		switch {
		case strings.EqualFold(name, protocol.OpencodeEventEpochHeader):
			epoch = value
		case strings.EqualFold(name, protocol.OpencodeEventSequenceHeader):
			sequenceValue = value
		}
	}
	if !validOpencodeEventEpoch(epoch) || sequenceValue == "" {
		return nil
	}
	for _, r := range sequenceValue {
		if r < '0' || r > '9' {
			return nil
		}
	}
	sequence, err := strconv.ParseUint(sequenceValue, 10, 64)
	if err == nil && sequence > 0 {
		return &opencodeEventCursorValue{Epoch: epoch, Sequence: sequence}
	}
	return nil
}

func validOpencodeEventEpoch(value string) bool {
	if len(value) < 16 || len(value) > 128 {
		return false
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func mustJSON(value any) string {
	data, _ := json.Marshal(value)
	return string(data)
}
