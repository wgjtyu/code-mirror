package cloud

import (
	"context"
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

type eventCursorValue struct {
	Epoch    string
	Sequence uint64
}

func eventCursor(event protocol.Envelope) *eventCursorValue {
	var epoch, sequenceValue string
	for name, value := range event.Headers {
		switch {
		case strings.EqualFold(name, protocol.EventEpochHeader):
			epoch = value
		case strings.EqualFold(name, protocol.EventSequenceHeader):
			sequenceValue = value
		}
	}
	if !validEventEpoch(epoch) || sequenceValue == "" {
		return nil
	}
	for _, r := range sequenceValue {
		if r < '0' || r > '9' {
			return nil
		}
	}
	sequence, err := strconv.ParseUint(sequenceValue, 10, 64)
	if err == nil && sequence > 0 {
		return &eventCursorValue{Epoch: epoch, Sequence: sequence}
	}
	return nil
}

func validEventEpoch(value string) bool {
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
