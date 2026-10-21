package cloud

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
	"go.uber.org/zap"
)

const (
	pushMaxEndpointLength    = 2048
	pushMaxKeyLength         = 512
	pushOutboxTTLSeconds     = 300
	pushOutboxMaxAttempts    = 6
	pushOutboxBaseBackoffMS  = 500
	pushOutboxMaxBackoffMS   = 60 * 1000
	pushPayloadVersion       = 1
	pushTopicMaxLength       = 32
	pushIdleTopicPrefix      = "task:"
	pushEndpointPrefixLength = 24
	// push_outbox.kind records the row's origin (idle completion or interaction)
	// for diagnostics only: both classes share one delivery path (ADR-0102).
	pushOutboxKindIdle        = "idle"
	pushOutboxKindInteraction = "interaction"
	// pushOutboxRetention is how long terminal (delivered or permanently
	// failed) outbox rows and their delivery history are kept before the
	// bounded retention sweep removes them.
	pushOutboxRetention = 7 * 24 * time.Hour
	// pushPendingRetention is how long a pending outbox row may live before the
	// bounded retention sweep drops it as stale, even when its subscription and
	// session are still valid. A pending message is only meaningful while a push
	// service will still accept it: the payload TTL bounds service-side
	// retention, and the retry budget (up to pushOutboxMaxAttempts with the
	// backoff schedule) comfortably fits inside this window, so a pending row
	// that outlives it is undeliverable. This bounds growth in deployments
	// where VAPID delivery was disabled after rows were enqueued and for
	// subscriptions with no expiration that are never pruned otherwise.
	pushPendingRetention = pushOutboxTTLSeconds*time.Second + 10*time.Minute
)

type pushSubscription struct {
	ID             string
	UserID         string
	AuthSessionID  string
	Endpoint       string
	EndpointPrefix string
	P256DHKey      string
	AuthKey        string
	// ClientID 标识注册这个订阅的浏览器客户端（ADR-0117）。推送抑制按它判定。
	ClientID       string
	ExpirationTime *int64
	CreatedAt      time.Time
	UpdatedAt      time.Time
	// AcceptedSinceLastActivity is the legacy ADR-0040 unopened-push counter.
	// ADR-0102 removed the cutoff, so no delivery path reads or updates this
	// column anymore; it is retained for schema compatibility.
	AcceptedSinceLastActivity int
	// LastActivityAt is when the subscription's most recent activity
	// acknowledgement was applied, or nil if none has been acknowledged.
	LastActivityAt *time.Time
}

type pushOutboxState string

const (
	pushOutboxPending          pushOutboxState = "pending"
	pushOutboxDelivered        pushOutboxState = "delivered"
	pushOutboxPermanentFailure pushOutboxState = "permanent_failure"
)

type pushOutboxEntry struct {
	ID             string
	NotificationID string
	UserID         string
	SubscriptionID string
	WatchID        string
	AuthSessionID  string
	EndpointPrefix string
	Topic          string
	Kind           string
	PayloadJSON    string
	TTLSeconds     int
	AttemptCount   int
	NextAttemptAt  time.Time
	State          pushOutboxState
	LastStatus     *int
	LastError      string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

type pushSender interface {
	Send(ctx context.Context, subscription pushSubscription, entry pushOutboxEntry) (int, error)
}

type pushSenderFunc func(ctx context.Context, subscription pushSubscription, entry pushOutboxEntry) (int, error)

func (f pushSenderFunc) Send(ctx context.Context, subscription pushSubscription, entry pushOutboxEntry) (int, error) {
	return f(ctx, subscription, entry)
}

// pushDeliveryRegistry provides per-subscription synchronization for outbox
// delivery. A delivery claims its subscription for the entire
// revalidate -> send -> record window, and session/user invalidation and
// endpoint reassociation acquire the same per-subscription locks. The
// linearization point of a send is the acquisition of its subscription's lock
// plus the identity revalidation: an invalidation that completes before the
// claim removes the rows and blocks the send, and a send whose claim has passed
// is committed (the invalidation waits on the lock and observes its outcome).
// Because the synchronization is keyed per subscription, one slow endpoint
// delays only its own subscription's operations, never every user's revocation.
type pushDeliveryRegistry struct {
	mu    sync.Mutex
	locks map[string]*pushDeliveryLock
}

// pushDeliveryLock is a reference-counted per-subscription mutex. refs counts
// every goroutine that has been handed the entry (holders and blocked waiters),
// so an entry is reclaimed only once nobody holds or waits on it. A new
// acquirer is therefore never handed a different mutex while another goroutine
// is still holding or waiting on the same subscription.
type pushDeliveryLock struct {
	key  string
	refs int
	mu   sync.Mutex
}

func newPushDeliveryRegistry() *pushDeliveryRegistry {
	return &pushDeliveryRegistry{locks: make(map[string]*pushDeliveryLock)}
}

func (r *pushDeliveryRegistry) lock(id string) func() {
	return r.lockMany([]string{id})
}

// lockMany acquires the delivery locks for every distinct key, in sorted order,
// so concurrent multi-key callers can never deadlock on each other. It returns
// a release func that unlocks in reverse order and then reclaims entries whose
// reference count returns to zero, so churned subscription ids never leak.
func (r *pushDeliveryRegistry) lockMany(ids []string) func() {
	if r == nil {
		return func() {}
	}
	unique := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if id != "" {
			unique[id] = struct{}{}
		}
	}
	ordered := make([]string, 0, len(unique))
	for id := range unique {
		ordered = append(ordered, id)
	}
	sort.Strings(ordered)
	if len(ordered) == 0 {
		return func() {}
	}
	// Reference each entry before blocking on its mutex. The reference is the
	// claim that makes the entry unreclaimable until every holder and waiter on
	// it has finished, so two distinct mutexes can never be active for the same
	// subscription.
	r.mu.Lock()
	entries := make([]*pushDeliveryLock, 0, len(ordered))
	for _, id := range ordered {
		entry := r.locks[id]
		if entry == nil {
			entry = &pushDeliveryLock{key: id}
			r.locks[id] = entry
		}
		entry.refs++
		entries = append(entries, entry)
	}
	r.mu.Unlock()
	for _, entry := range entries {
		entry.mu.Lock()
	}
	return func() {
		for i := len(entries) - 1; i >= 0; i-- {
			entries[i].mu.Unlock()
		}
		// Drop the reference only after the mutex is released: a concurrent
		// acquirer either observed the entry before the drop and serializes on
		// the same mutex, or creates a fresh entry only once this holder has
		// fully released the previous one.
		r.mu.Lock()
		for _, entry := range entries {
			entry.refs--
			if entry.refs == 0 && r.locks[entry.key] == entry {
				delete(r.locks, entry.key)
			}
		}
		r.mu.Unlock()
	}
}

type pushDispatcher struct {
	server      *Server
	enabled     bool
	sender      pushSender
	wake        chan struct{}
	stop        chan struct{}
	stopped     chan struct{}
	maxAttempts int
}

func newPushDispatcher(server *Server) *pushDispatcher {
	dispatcher := &pushDispatcher{
		server:  server,
		enabled: server.config.WebPushEnabled(),
		sender: pushSenderFunc(func(ctx context.Context, subscription pushSubscription, entry pushOutboxEntry) (int, error) {
			return sendWebPushHTTP(ctx, subscription, entry, server.config)
		}),
		wake:        make(chan struct{}, 1),
		stop:        make(chan struct{}),
		stopped:     make(chan struct{}),
		maxAttempts: pushOutboxMaxAttempts,
	}
	if !dispatcher.enabled {
		dispatcher.sender = nil
	}
	return dispatcher
}

func (d *pushDispatcher) start() {
	if d == nil || d.server == nil {
		return
	}
	// The loop always runs so retention sweeps execute even when VAPID delivery
	// is disabled; only dispatch is gated on enabled.
	go d.run()
}

func (s *Server) wakeDispatcher() {
	if s == nil || s.pushDispatcher == nil || !s.pushDispatcher.enabled {
		return
	}
	select {
	case s.pushDispatcher.wake <- struct{}{}:
	default:
	}
}

func (d *pushDispatcher) stopDispatcher() {
	if d == nil {
		return
	}
	select {
	case <-d.stop:
		return
	default:
	}
	close(d.stop)
	<-d.stopped
}

func (d *pushDispatcher) run() {
	defer close(d.stopped)
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	retentionTicker := time.NewTicker(10 * time.Minute)
	defer retentionTicker.Stop()
	for {
		select {
		case <-d.stop:
			return
		case <-d.wake:
		case <-ticker.C:
		case <-retentionTicker.C:
			if d.server != nil {
				d.server.runPushRetention()
			}
		}
		if d.enabled {
			d.dispatchOnce()
		}
	}
}

func (d *pushDispatcher) dispatchOnce() {
	if d.server == nil || d.server.pushDB == nil {
		return
	}
	now := time.Now().UTC()
	nowText := now.Format(time.RFC3339Nano)
	rows, err := d.server.pushDB.Query(`SELECT o.id, o.notification_id, o.user_id, o.subscription_id, o.watch_id, o.auth_session_token, o.endpoint_prefix, o.topic, o.kind, o.payload_json, o.ttl_seconds, o.attempt_count, o.next_attempt_at, o.state, o.last_status, COALESCE(o.last_error, ''), o.created_at, o.updated_at, s.endpoint, s.p256dh_key, s.auth_key
FROM push_outbox o
JOIN web_push_subscriptions s ON s.id = o.subscription_id AND o.user_id = s.user_id AND o.auth_session_token = s.auth_session_token
JOIN auth_sessions a ON a.token = s.auth_session_token AND a.user_id = s.user_id
JOIN users u ON u.id = s.user_id AND u.disabled = 0
WHERE o.state = ? AND o.next_attempt_at <= ? AND a.expires_at > ? AND (s.expiration_time IS NULL OR s.expiration_time > ?)
ORDER BY o.next_attempt_at LIMIT 32`, string(pushOutboxPending), nowText, nowText, now.UnixMilli())
	if err != nil {
		zap.L().Warn("push dispatcher could not load outbox", zap.Error(err))
		return
	}
	defer rows.Close()
	type outboxJoined struct {
		entry        pushOutboxEntry
		subscription pushSubscription
	}
	var batch []outboxJoined
	for rows.Next() {
		var joined outboxJoined
		var lastStatus sql.NullInt64
		var attemptCount int
		var nextAttemptAt, createdAt, updatedAt string
		if err := rows.Scan(&joined.entry.ID, &joined.entry.NotificationID, &joined.entry.UserID, &joined.entry.SubscriptionID, &joined.entry.WatchID, &joined.entry.AuthSessionID, &joined.entry.EndpointPrefix, &joined.entry.Topic, &joined.entry.Kind, &joined.entry.PayloadJSON, &joined.entry.TTLSeconds, &attemptCount, &nextAttemptAt, &joined.entry.State, &lastStatus, &joined.entry.LastError, &createdAt, &updatedAt, &joined.subscription.Endpoint, &joined.subscription.P256DHKey, &joined.subscription.AuthKey); err != nil {
			zap.L().Warn("push dispatcher could not scan outbox row", zap.Error(err))
			continue
		}
		joined.entry.AttemptCount = attemptCount
		joined.entry.NextAttemptAt, _ = time.Parse(time.RFC3339Nano, nextAttemptAt)
		joined.entry.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt)
		joined.entry.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAt)
		if lastStatus.Valid {
			value := int(lastStatus.Int64)
			joined.entry.LastStatus = &value
		}
		joined.subscription.ID = joined.entry.SubscriptionID
		joined.subscription.UserID = joined.entry.UserID
		joined.subscription.AuthSessionID = joined.entry.AuthSessionID
		batch = append(batch, joined)
	}
	if err := rows.Err(); err != nil {
		zap.L().Warn("push dispatcher outbox iteration error", zap.Error(err))
	}
	for _, item := range batch {
		d.deliver(item.subscription, item.entry)
	}
}

func (d *pushDispatcher) deliver(subscription pushSubscription, entry pushOutboxEntry) {
	if d.server == nil || d.server.pushDB == nil || d.sender == nil {
		return
	}
	server := d.server
	// Linearization point: the per-subscription delivery lock serializes this
	// send against invalidation of the same subscription (logout, user disable,
	// password change, endpoint reassociation). The lock is held for the whole
	// claim -> send -> outcome window, so an invalidation that completes before
	// the claim deletes the rows and blocks the send, while a send whose claim
	// has passed is committed and its outcome is observed by the invalidation
	// waiting on the lock. A slow endpoint delays only its own subscription's
	// operations, never every user's revocation.
	unlock := server.deliveryLocks.lock(entry.SubscriptionID)
	defer unlock()
	freshSubscription, ok := server.loadOutboxSubscription(entry)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	status, err := d.sender.Send(ctx, freshSubscription, entry)
	d.recordOutcome(entry, status, err)
}

// loadOutboxSubscription re-reads the outbox row together with its subscription
// while holding the delivery lock. It returns the current subscription only if
// the outbox identity still matches (user, session, and subscription all agree)
// and the session and subscription are still valid. Stale rows are removed so
// they can never be picked up again.
func (s *Server) loadOutboxSubscription(entry pushOutboxEntry) (pushSubscription, bool) {
	if s == nil || s.pushDB == nil {
		return pushSubscription{}, false
	}
	var subscription pushSubscription
	var expiration sql.NullInt64
	var createdAt, updatedAt string
	err := s.pushDB.QueryRow(`SELECT s.id, s.user_id, s.auth_session_token, s.endpoint, s.endpoint_prefix, s.p256dh_key, s.auth_key, s.expiration_time, s.created_at, s.updated_at
FROM push_outbox o
JOIN web_push_subscriptions s ON s.id = o.subscription_id AND o.user_id = s.user_id AND o.auth_session_token = s.auth_session_token
JOIN auth_sessions a ON a.token = s.auth_session_token AND a.user_id = s.user_id
JOIN users u ON u.id = s.user_id AND u.disabled = 0
WHERE o.id = ? AND o.state = ? AND a.expires_at > ? AND (s.expiration_time IS NULL OR s.expiration_time > ?)`,
		entry.ID, string(pushOutboxPending), time.Now().UTC().Format(time.RFC3339Nano), time.Now().UTC().UnixMilli()).
		Scan(&subscription.ID, &subscription.UserID, &subscription.AuthSessionID, &subscription.Endpoint, &subscription.EndpointPrefix, &subscription.P256DHKey, &subscription.AuthKey, &expiration, &createdAt, &updatedAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			// The row, its subscription, or its session was invalidated before
			// delivery. Drop the leftover outbox row so it cannot be retried.
			_, _ = s.pushDB.Exec("DELETE FROM push_outbox WHERE id = ? AND state = ?", entry.ID, string(pushOutboxPending))
		}
		return pushSubscription{}, false
	}
	if expiration.Valid {
		value := expiration.Int64
		subscription.ExpirationTime = &value
	}
	subscription.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt)
	subscription.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAt)
	return subscription, true
}

func (d *pushDispatcher) recordOutcome(entry pushOutboxEntry, status int, sendErr error) {
	if d.server == nil || d.server.pushDB == nil {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	attempt := entry.AttemptCount + 1
	message := pushErrorMessage(sendErr)
	terminal, retry := classifyPushOutcome(status, sendErr)
	if terminal == pushOutcomeInvalidSubscription {
		zap.L().Info("push dispatcher removing invalid subscription",
			zap.String("outboxID", entry.ID),
			zap.String("subscriptionID", entry.SubscriptionID),
			zap.Int("status", status))
		d.server.removeSubscriptionByID(entry)
		return
	}
	if terminal == pushOutcomeSuccess {
		if err := d.recordSuccessfulDelivery(entry, attempt, status, message); err != nil {
			zap.L().Warn("push dispatcher could not record successful delivery", zap.String("outboxID", entry.ID), zap.Error(err))
		}
		return
	}
	if !retry || attempt >= d.maxAttempts {
		if _, err := d.server.pushDB.Exec("UPDATE push_outbox SET state = ?, attempt_count = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?",
			string(pushOutboxPermanentFailure), attempt, nullableIntFromInt(status), message, now, entry.ID); err != nil {
			zap.L().Warn("push dispatcher could not mark permanent failure", zap.String("outboxID", entry.ID), zap.Error(err))
		}
		d.recordDelivery(entry.ID, attempt, status, false, pushOutcomePermanent, message)
		return
	}
	backoff := computePushBackoff(attempt)
	nextAttempt := time.Now().UTC().Add(backoff).Format(time.RFC3339Nano)
	if _, err := d.server.pushDB.Exec("UPDATE push_outbox SET attempt_count = ?, last_status = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
		attempt, nullableIntFromInt(status), message, nextAttempt, now, entry.ID); err != nil {
		zap.L().Warn("push dispatcher could not schedule retry", zap.String("outboxID", entry.ID), zap.Error(err))
	}
	d.recordDelivery(entry.ID, attempt, status, false, pushOutcomeRetry, message)
}

// recordSuccessfulDelivery atomically transitions the accepted pending outbox
// row to delivered and, only when exactly one row transitioned, records its
// delivery history. The conditional state transition succeeds only for the row
// that is still pending, so a retried or duplicated processing of an accepted
// row can never record a second delivery. This runs under the subscription's
// delivery lock, so a reassociation or invalidation that wins the lock observes
// the outcome and cannot race the transition.
func (d *pushDispatcher) recordSuccessfulDelivery(entry pushOutboxEntry, attempt int, status int, message string) error {
	server := d.server
	if server == nil || server.pushDB == nil {
		return errors.New("push store unavailable")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	tx, err := server.pushDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.Exec("UPDATE push_outbox SET state = ?, attempt_count = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = ?",
		string(pushOutboxDelivered), attempt, nullableIntFromInt(status), message, now, entry.ID, string(pushOutboxPending))
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		// The row was already transitioned (a duplicate or retried processing of
		// an accepted delivery) or removed; there is nothing to count.
		return tx.Commit()
	}
	token, err := randomToken()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO push_outbox_deliveries (id, outbox_id, attempt, status_code, success, terminal_kind, created_at, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		"pushdlv_"+token[:16], entry.ID, attempt, nullableIntFromInt(status), boolToInt(true), string(pushOutcomeSuccess), now, message); err != nil {
		return err
	}
	return tx.Commit()
}

func (d *pushDispatcher) recordDelivery(outboxID string, attempt int, status int, success bool, kind pushOutcome, message string) {
	token, err := randomToken()
	if err != nil {
		return
	}
	if _, err := d.server.pushDB.Exec(`INSERT INTO push_outbox_deliveries (id, outbox_id, attempt, status_code, success, terminal_kind, created_at, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		"pushdlv_"+token[:16], outboxID, attempt, nullableIntFromInt(status), boolToInt(success), string(kind), time.Now().UTC().Format(time.RFC3339Nano), message); err != nil {
		zap.L().Warn("push dispatcher could not record delivery history", zap.String("outboxID", outboxID), zap.Error(err))
	}
}

type pushOutcome string

const (
	pushOutcomeSuccess             pushOutcome = "success"
	pushOutcomeRetry               pushOutcome = "retry"
	pushOutcomePermanent           pushOutcome = "permanent_failure"
	pushOutcomeInvalidSubscription pushOutcome = "invalid_subscription"
)

// classifyPushOutcome maps a push service response to the action the
// dispatcher must take. Any 2xx status is an accepted delivery,
// regardless of which code the push service uses; the well-known success codes
// are just the common cases. 404/410 identify an invalid subscription and are
// terminal without retry; 408/429 and server errors retry; other 4xx are
// permanent failures; anything else (informational, redirects, malformed
// statuses) retries like before.
func classifyPushOutcome(status int, sendErr error) (pushOutcome, bool) {
	if sendErr != nil {
		return pushOutcomeRetry, true
	}
	switch status {
	case http.StatusNotFound, http.StatusGone:
		return pushOutcomeInvalidSubscription, false
	case http.StatusRequestTimeout, http.StatusTooManyRequests:
		return pushOutcomeRetry, true
	}
	if status >= 200 && status < 300 {
		return pushOutcomeSuccess, false
	}
	if status >= 500 {
		return pushOutcomeRetry, true
	}
	if status >= 400 {
		return pushOutcomePermanent, false
	}
	return pushOutcomeRetry, true
}

func computePushBackoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	delay := pushOutboxBaseBackoffMS
	for i := 1; i < attempt; i++ {
		delay *= 2
		if delay > pushOutboxMaxBackoffMS {
			delay = pushOutboxMaxBackoffMS
			break
		}
	}
	return time.Duration(delay) * time.Millisecond
}

// pushRetentionBatchSize bounds how many rows each retention DELETE removes per
// statement; the sweeps loop so large tables are drained incrementally without
// one long-running write. Both are package vars so tests can exercise the
// batching path deterministically.
var (
	pushRetentionBatchSize  = 500
	pushRetentionMaxBatches = 100
)

// supersededSubscriptionPredicate matches a subscription whose auth session row
// no longer exists. It is written against the outer table name so it can be
// embedded in the bounded delete statements and in the correlated subquery
// that boundedPushDelete builds.
const supersededSubscriptionPredicate = `NOT EXISTS (SELECT 1 FROM auth_sessions a WHERE a.token = web_push_subscriptions.auth_session_token)`

// replacedSubscriptionPredicate matches a subscription that a newer
// subscription of the same device replaced. The device identity is the auth
// session that registered the subscription, or the client key pair that
// identifies the browser's push registration. The correlated subquery compares
// against the outer table name, because boundedPushDelete rewrites the
// statement into a delete over a subquery of the same table.
const replacedSubscriptionPredicate = `EXISTS (SELECT 1 FROM web_push_subscriptions n WHERE n.user_id = web_push_subscriptions.user_id AND (n.auth_session_token = web_push_subscriptions.auth_session_token OR (n.p256dh_key = web_push_subscriptions.p256dh_key AND n.auth_key = web_push_subscriptions.auth_key)) AND (n.created_at > web_push_subscriptions.created_at OR (n.created_at = web_push_subscriptions.created_at AND n.id > web_push_subscriptions.id)))`

// runPushRetention deletes expired subscriptions, expired prompt watches, and
// terminal outbox/delivery history past the retention window. It is bounded and
// idempotent; deliveries that finish after a row is removed simply update zero
// rows. It runs on its own ticker independent of whether VAPID delivery is
// enabled, so disabled deployments still reclaim expired state.
func (s *Server) runPushRetention() {
	if s == nil || s.pushDB == nil {
		return
	}
	now := time.Now().UTC()
	nowText := now.Format(time.RFC3339Nano)
	nowMS := now.UnixMilli()
	cutoff := now.Add(-pushOutboxRetention).Format(time.RFC3339Nano)
	// Expired push subscriptions and their pending outbox rows.
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE subscription_id IN (SELECT id FROM web_push_subscriptions WHERE expiration_time IS NOT NULL AND expiration_time <= ?)", nowMS)
	s.boundedPushDelete("id", "DELETE FROM web_push_subscriptions WHERE expiration_time IS NOT NULL AND expiration_time <= ?", nowMS)
	// Pending outbox rows whose subscription disappeared (for example after a
	// reassociation that cancelled them) or whose session is gone can never be
	// delivered.
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE state = ? AND subscription_id NOT IN (SELECT id FROM web_push_subscriptions)", string(pushOutboxPending))
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE state = ? AND auth_session_token NOT IN (SELECT token FROM auth_sessions)", string(pushOutboxPending))
	// Subscriptions whose auth session row is gone can never deliver again:
	// the dispatcher joins auth_sessions, so it never picks them up, and the
	// 404/410 invalidation only runs for a subscription the dispatcher tried
	// to deliver to. Without this rule such a row stays forever, because the
	// expiry sweep needs an expiration_time and the session sweep needs the
	// session row. The outbox cleanup above already drops their pending work.
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE subscription_id IN (SELECT id FROM web_push_subscriptions WHERE "+supersededSubscriptionPredicate+")")
	s.boundedPushDelete("id", "DELETE FROM web_push_subscriptions WHERE "+supersededSubscriptionPredicate)
	// Superseded subscriptions: a device keeps one push subscription, so a row
	// that a newer row of the same device replaces is retired. The browser
	// only reports the new subscription, so the retired row would never be
	// probed and never removed.
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE subscription_id IN (SELECT id FROM web_push_subscriptions WHERE "+replacedSubscriptionPredicate+")")
	s.boundedPushDelete("id", "DELETE FROM web_push_subscriptions WHERE "+replacedSubscriptionPredicate)
	// Stale pending outbox rows that outlived the payload TTL plus retry
	// budget. This bounds pending work even when its subscription and session
	// are still valid, covering subscriptions with no expiration (never pruned
	// by the expiry sweep) and deployments where VAPID delivery was disabled
	// after rows were enqueued.
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE state = ? AND created_at <= ?", string(pushOutboxPending), now.Add(-pushPendingRetention).Format(time.RFC3339Nano))
	// Client rows (ADR-0117): a client whose auth session is gone can never
	// report again, and a client that has not been seen for a long time is
	// gone for good (the browser cleared its site data and got a new id).
	// Removing them keeps the "last connected client" lookup meaningful.
	s.boundedPushDelete("rowid", "DELETE FROM web_clients WHERE auth_session_token NOT IN (SELECT token FROM auth_sessions)")
	s.boundedPushDelete("rowid", "DELETE FROM web_clients WHERE last_seen_at <= ?", now.Add(-webClientRetention).Format(time.RFC3339Nano))
	// Expired auth sessions: their subscriptions, outbox rows, and watches can
	// never deliver again and are removed together with the session row.
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE auth_session_token IN (SELECT token FROM auth_sessions WHERE expires_at <= ?)", nowText)
	s.boundedPushDelete("id", "DELETE FROM web_push_subscriptions WHERE auth_session_token IN (SELECT token FROM auth_sessions WHERE expires_at <= ?)", nowText)
	s.boundedPushDelete("token", "DELETE FROM auth_sessions WHERE expires_at <= ?", nowText)
	// Expired prompt watches.
	// Terminal outbox rows and delivery history past the retention window. The
	// terminal-retention timestamp is updated_at and is covered by
	// idx_push_outbox_state_updated; delivery history is keyed on created_at and
	// covered by idx_push_outbox_deliveries_created.
	s.boundedPushDelete("id", "DELETE FROM push_outbox_deliveries WHERE created_at <= ?", cutoff)
	s.boundedPushDelete("id", "DELETE FROM push_outbox WHERE state != ? AND updated_at <= ?", string(pushOutboxPending), cutoff)
	// Cursor epochs for devices that no longer have any watch.
}

// boundedPushDelete drains a DELETE in batches of pushRetentionBatchSize rows by
// deleting the primary keys selected by an inner ORDER BY ... LIMIT subquery
// (the bundled SQLite does not support DELETE ... LIMIT, so the bound applies to
// the inner SELECT). key is the primary key of the statement's target table.
// Loops stop once a batch removes fewer than the batch size or the maximum batch
// count is reached, so retention never issues one unbounded write. Errors are
// logged and abort the sweep for that statement; every statement is independent.
func (s *Server) boundedPushDelete(key string, statement string, args ...any) {
	if s == nil || s.pushDB == nil || pushRetentionBatchSize <= 0 {
		return
	}
	if !strings.HasPrefix(statement, "DELETE FROM ") {
		return
	}
	rest := strings.TrimSpace(strings.TrimPrefix(statement, "DELETE FROM "))
	table := rest
	where := ""
	if index := strings.Index(rest, " WHERE "); index >= 0 {
		table = rest[:index]
		where = rest[index+len(" WHERE "):]
	}
	if table == "" || where == "" {
		return
	}
	inner := "SELECT " + key + " FROM " + table + " WHERE " + where + " ORDER BY " + key + " LIMIT ?"
	for batch := 0; batch < pushRetentionMaxBatches; batch++ {
		fullArgs := make([]any, 0, len(args)+1)
		fullArgs = append(fullArgs, args...)
		fullArgs = append(fullArgs, pushRetentionBatchSize)
		result, err := s.pushDB.Exec("DELETE FROM "+table+" WHERE "+key+" IN ("+inner+")", fullArgs...)
		if err != nil {
			zap.L().Warn("push retention bounded delete failed", zap.String("statement", statement), zap.Error(err))
			return
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return
		}
		if affected < int64(pushRetentionBatchSize) {
			return
		}
	}
}

func nullableIntFromInt(value int) sql.NullInt64 {
	if value == 0 {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: int64(value), Valid: true}
}

func pushErrorMessage(err error) string {
	if err == nil {
		return ""
	}
	message := err.Error()
	if len(message) > 512 {
		return message[:512]
	}
	return message
}

type webPushSubscriptionOptions struct {
	Endpoint   string
	P256DHKey  string
	AuthKey    string
	Topic      string
	Payload    []byte
	TTLSeconds int
}

func sendWebPushHTTP(ctx context.Context, subscription pushSubscription, entry pushOutboxEntry, config Config) (int, error) {
	if subscription.Endpoint == "" {
		return 0, errors.New("subscription endpoint missing")
	}
	if _, err := parsePushEndpoint(subscription.Endpoint); err != nil {
		return 0, err
	}
	vapidPublicKey, err := canonicalVAPIDKey(config.VAPIDPublicKey)
	if err != nil {
		return 0, err
	}
	vapidPrivateKey, err := canonicalVAPIDKey(config.VAPIDPrivateKey)
	if err != nil {
		return 0, err
	}
	payload := []byte(entry.PayloadJSON)
	options := &webpush.Options{
		Subscriber:      config.NormalizedVAPIDSubject(),
		TTL:             entry.TTLSeconds,
		Topic:           entry.Topic,
		HTTPClient:      pushHTTPClient(),
		VAPIDPublicKey:  vapidPublicKey,
		VAPIDPrivateKey: vapidPrivateKey,
	}
	pushSubscription := &webpush.Subscription{
		Endpoint: subscription.Endpoint,
		Keys:     webpush.Keys{P256dh: subscription.P256DHKey, Auth: subscription.AuthKey},
	}
	response, err := webpush.SendNotificationWithContext(ctx, payload, pushSubscription, options)
	if response != nil && response.Body != nil {
		defer response.Body.Close()
	}
	if err != nil {
		if response != nil {
			return response.StatusCode, err
		}
		return 0, err
	}
	if response != nil {
		return response.StatusCode, nil
	}
	return http.StatusOK, nil
}

var (
	pushHTTPClientOnce sync.Once
	pushHTTPClientVal  *http.Client
)

// pushHTTPClient returns the dedicated Web Push HTTP client. It uses a custom
// dialer whose Control hook rejects any destination that is not a public
// unicast address (loopback, private, link-local, unspecified, multicast, and
// reserved ranges are refused after DNS resolution, defending against DNS
// rebinding), and it never follows redirects: each redirect hop would require
// the same SSRF and identity revalidation, so redirecting endpoints are
// treated as a retryable failure against the stored endpoint instead.
func pushHTTPClient() *http.Client {
	pushHTTPClientOnce.Do(func() {
		dialer := &net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		dialer.Control = func(network, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return errors.New("push endpoint address is invalid")
			}
			if ip := net.ParseIP(host); ip == nil || !pushSafeDestinationIP(ip) {
				return errors.New("push endpoint does not resolve to a public destination")
			}
			return nil
		}
		pushHTTPClientVal = &http.Client{
			Timeout: 15 * time.Second,
			Transport: &http.Transport{
				// No proxy: only the validating dialer may choose destinations, so
				// a CONNECT proxy cannot bypass the SSRF guard.
				Proxy:               nil,
				DialContext:         dialer.DialContext,
				ForceAttemptHTTP2:   true,
				MaxIdleConns:        10,
				IdleConnTimeout:     60 * time.Second,
				TLSHandshakeTimeout: 10 * time.Second,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	})
	return pushHTTPClientVal
}

// pushSafeDestinationIP reports whether an IP address is an acceptable Web Push
// destination. Push endpoints are always public HTTPS services, so the policy
// is an explicit public-internet allowlist: every special-purpose, non-global,
// and translation range is rejected, while ordinary public IPv4 and IPv6
// (including IPv4-mapped and NAT64 forms of a public IPv4) remain accepted.
// parsePushEndpoint applies it to literal IP endpoints and pushHTTPClient's
// dial-time Control hook applies it again after DNS resolution, so DNS
// rebinding cannot reach a private address.
func pushSafeDestinationIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	// net.IP may be a 4-byte address, Go's 16-byte IPv4-in-IPv6 form, or an
	// IPv4-mapped address; To4 normalizes all of them to the embedded IPv4,
	// which is validated with the IPv4 policy so a private or special-use IPv4
	// can never be smuggled in as a mapped address.
	if v4 := ip.To4(); v4 != nil {
		return pushSafeDestinationIPv4(netip.AddrFrom4([4]byte{v4[0], v4[1], v4[2], v4[3]}))
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	// NAT64 well-known prefix (64:ff9b::/96, RFC 6052): the destination is the
	// IPv4 embedded in its final 32 bits. A public IPv4 behind the translation
	// prefix stays reachable; a private or special-use IPv4 is rejected. (The
	// local-use 64:ff9b:1::/48 prefix is rejected by the table below.)
	if pushNAT64WellKnownPrefix.Contains(addr) {
		bytes := addr.As16()
		return pushSafeDestinationIPv4(netip.AddrFrom4([4]byte{bytes[12], bytes[13], bytes[14], bytes[15]}))
	}
	return pushSafeDestinationAddr(addr)
}

// pushSafeDestinationIPv4 applies the public-internet policy to an IPv4
// address, including the embedded addresses of IPv4-mapped or NAT64 forms.
func pushSafeDestinationIPv4(addr netip.Addr) bool {
	if !addr.Is4() {
		return false
	}
	if addr.IsUnspecified() || addr.IsLoopback() || addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() || addr.IsMulticast() {
		return false
	}
	return !pushContainsNonPublic(addr)
}

// pushSafeDestinationAddr applies the public-internet policy to a bare IPv6
// address. Go's netip facility checks cover the loopback, private, link-local,
// multicast, and unspecified ranges, and pushNonPublicPrefixes covers every
// remaining special-purpose prefix so only true global unicast survives.
func pushSafeDestinationAddr(addr netip.Addr) bool {
	if addr.IsUnspecified() || addr.IsLoopback() || addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsInterfaceLocalMulticast() || addr.IsMulticast() {
		return false
	}
	return !pushContainsNonPublic(addr)
}

var (
	// pushNAT64WellKnownPrefix is the 64:ff9b::/96 well-known NAT64 prefix
	// (RFC 6052): a destination in it is the IPv4 in its final 32 bits.
	pushNAT64WellKnownPrefix = netip.MustParsePrefix("64:ff9b::/96")

	// pushNonPublicPrefixes lists every special-purpose or non-global-unicast
	// prefix that must never be a Web Push destination (RFC 6890, RFC 4291,
	// RFC 6052, RFC 7534, RFC 7535, RFC 7450, RFC 9602, RFC 9637, plus the
	// IANA special-purpose registries). Rejecting every prefix in the table
	// (rather than a partial deny list) makes the policy an explicit
	// public-internet allowlist.
	pushNonPublicPrefixes = buildPushNonPublicPrefixes()
)

func buildPushNonPublicPrefixes() []netip.Prefix {
	must := func(value string) netip.Prefix {
		prefix, err := netip.ParsePrefix(value)
		if err != nil {
			panic("invalid push non-public prefix " + value + ": " + err.Error())
		}
		return prefix
	}
	return []netip.Prefix{
		// IPv4 special-purpose and non-global ranges.
		must("0.0.0.0/8"),       // this network
		must("10.0.0.0/8"),      // private
		must("100.64.0.0/10"),   // shared address space (carrier-grade NAT)
		must("127.0.0.0/8"),     // loopback
		must("169.254.0.0/16"),  // link-local
		must("172.16.0.0/12"),   // private
		must("192.0.0.0/24"),    // IETF protocol assignments (anycast, NAT64 well-known, ...)
		must("192.0.2.0/24"),    // documentation (TEST-NET-1)
		must("192.31.196.0/24"), // AS112-v4 (RFC 7535)
		must("192.52.193.0/24"), // AMT (RFC 7450)
		must("192.88.99.0/24"),  // 6to4 relay anycast
		must("192.168.0.0/16"),  // private
		must("192.175.48.0/24"), // direct delegation AS112 (RFC 7534)
		must("198.18.0.0/15"),   // benchmarking
		must("198.51.100.0/24"), // documentation (TEST-NET-2)
		must("203.0.113.0/24"),  // documentation (TEST-NET-3)
		must("224.0.0.0/4"),     // multicast
		must("240.0.0.0/4"),     // reserved (including broadcast)
		// IPv6 special-purpose and non-global ranges.
		must("::/128"),         // unspecified
		must("::1/128"),        // loopback
		must("::/96"),          // IPv4-compatible (deprecated)
		must("64:ff9b:1::/48"), // NAT64 local-use
		must("100::/64"),       // discard-only
		must("2001::/23"),      // IETF protocol assignments (Teredo, benchmarking, AMT, ORCHID, DET, AS112, ...)
		must("2001:db8::/32"),  // documentation
		must("2002::/16"),      // 6to4
		must("3fff::/20"),      // documentation (RFC 9637)
		must("5f00::/16"),      // Segment Routing SIDs (RFC 9602)
		must("fc00::/7"),       // unique local
		must("fe80::/10"),      // link-local unicast
		must("fec0::/10"),      // deprecated site-local
		must("ff00::/8"),       // multicast
	}
}

// pushContainsNonPublic reports whether an address falls inside any
// special-purpose prefix in pushNonPublicPrefixes.
func pushContainsNonPublic(addr netip.Addr) bool {
	for _, prefix := range pushNonPublicPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// parsePushEndpoint strictly parses an HTTPS push endpoint, rejecting
// credentials, fragments, malformed ports, and literal IP destinations that
// are not public. Hostname destinations are revalidated at dial time by
// pushHTTPClient's Control hook, so DNS rebinding cannot reach a private
// address.
func parsePushEndpoint(value string) (*url.URL, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || len(trimmed) > pushMaxEndpointLength {
		return nil, errors.New("endpoint is required")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, errors.New("endpoint must be a valid url")
	}
	if parsed.Scheme != "https" {
		return nil, errors.New("endpoint must be an https url")
	}
	if parsed.User != nil {
		return nil, errors.New("endpoint must not contain credentials")
	}
	if parsed.Fragment != "" {
		return nil, errors.New("endpoint must not contain a fragment")
	}
	host := parsed.Hostname()
	if host == "" {
		return nil, errors.New("endpoint must include a host")
	}
	if strings.ContainsAny(host, "/\\@%") {
		return nil, errors.New("endpoint host is invalid")
	}
	if port := parsed.Port(); port != "" {
		number, err := strconv.Atoi(port)
		if err != nil || number < 1 || number > 65535 {
			return nil, errors.New("endpoint port is invalid")
		}
	}
	if ip := net.ParseIP(host); ip != nil && !pushSafeDestinationIP(ip) {
		return nil, errors.New("endpoint must not target a private or non-public destination")
	}
	return parsed, nil
}

func pushIsHTTPSEndpointStrict(value string) bool {
	_, err := parsePushEndpoint(value)
	return err == nil
}

type pushConfigResponse struct {
	Enabled              bool   `json:"enabled"`
	ApplicationServerKey string `json:"applicationServerKey,omitempty"`
}

type pushSubscriptionKeys struct {
	P256DH string `json:"p256dh"`
	Auth   string `json:"auth"`
}

type pushSubscriptionRequest struct {
	Endpoint       string               `json:"endpoint"`
	ExpirationTime *int64               `json:"expirationTime"`
	Keys           pushSubscriptionKeys `json:"keys"`
	// ClientID 标识注册这次订阅的浏览器客户端（ADR-0117）。它是推送判定
	// 把「最后活动的订阅」和「最后连接的客户端」对上的依据。
	ClientID string `json:"clientId"`
}

type pushSubscriptionDeleteRequest struct {
	Endpoint string `json:"endpoint"`
}

// pushSubscriptionActivityRequest names the subscription the visible,
// authenticated PWA currently has bound. It is the foreground activity
// acknowledgement (ADR-0102): only an authenticated session that owns the
// endpoint can record its last-activity timestamp.
type pushSubscriptionActivityRequest struct {
	Endpoint string `json:"endpoint"`
	// ClientID 标识上报活动的浏览器客户端（ADR-0117）。它刷新该客户端的
	// 最近活动时间，也用于兜底连接计数泄漏。
	ClientID string `json:"clientId"`
}

type pushSubscriptionResponse struct {
	OK bool `json:"ok"`
}

type pushSubscriptionDeleteResponse struct {
	Deleted bool `json:"deleted"`
}

func pushEndpointPrefix(endpoint string) string {
	if len(endpoint) <= pushEndpointPrefixLength {
		return endpoint
	}
	return endpoint[:pushEndpointPrefixLength] + "…"
}

func pushTopicFromSourceKey(sourceKey string) string {
	if sourceKey == "" {
		return "cm-idle"
	}
	hash := sha256.Sum256([]byte(sourceKey))
	encoded := base64.RawURLEncoding.EncodeToString(hash[:])
	if len(encoded) <= pushTopicMaxLength {
		return encoded
	}
	return encoded[:pushTopicMaxLength]
}

// isInteractionNotificationSourceKey reports whether a notification carries an
// interaction identity (OpenCode permission or question, Pi approval) instead
// of a Cloud completion key. Interaction notifications are the Web Push class
// added by ADR-0083.
func isInteractionNotificationSourceKey(sourceKey string) bool {
	return strings.HasPrefix(sourceKey, "pi:")
}

// enqueueInteractionOutboxTx snapshots an interaction notification into the Web
// Push outbox for every subscription of the user, independent of an initiating
// browser session (ADR-0083). Each row carries its subscription's own auth
// session token so delivery still revalidates that session. Every eligible
// subscription is targeted: ADR-0102 removed the unopened-push cutoff.
func enqueueInteractionOutboxTx(tx *sql.Tx, userID string, notification Notification) ([]string, error) {
	if tx == nil {
		return nil, errors.New("push outbox unavailable")
	}
	rows, err := tx.Query(`SELECT id, auth_session_token, endpoint_prefix FROM web_push_subscriptions WHERE user_id = ? ORDER BY created_at`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type subscriptionRow struct {
		ID            string
		AuthSessionID string
		EndpointPref  string
	}
	subscriptions := make([]subscriptionRow, 0)
	for rows.Next() {
		var row subscriptionRow
		if err := rows.Scan(&row.ID, &row.AuthSessionID, &row.EndpointPref); err != nil {
			return nil, err
		}
		subscriptions = append(subscriptions, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(subscriptions) == 0 {
		return nil, nil
	}
	payload := pushPayloadFromNotification(notification)
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	topic := pushTopicFromSourceKey(notification.SourceKey)
	ids := make([]string, 0, len(subscriptions))
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, subscription := range subscriptions {
		token, err := randomToken()
		if err != nil {
			return nil, err
		}
		outboxID := "pushout_" + token[:16]
		if _, err := tx.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, kind, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
			outboxID, notification.ID, userID, subscription.ID, subscription.AuthSessionID, subscription.EndpointPref, topic, pushOutboxKindInteraction, string(payloadJSON), pushOutboxTTLSeconds, now, string(pushOutboxPending), now, now); err != nil {
			return nil, err
		}
		ids = append(ids, outboxID)
	}
	return ids, nil
}

// enqueueLastDeviceOutboxTx 只给用户「最后使用的设备」入队一条 Web Push
// （ADR-0099）：最近有前台活动确认的订阅优先，其次取最新更新的订阅。
// 与 enqueueInteractionOutboxTx 一样是快照语义：入队后订阅被删，行也会随
// 订阅被清理。
func enqueueLastDeviceOutboxTx(tx *sql.Tx, userID string, notification Notification) ([]string, error) {
	if tx == nil {
		return nil, errors.New("push outbox unavailable")
	}
	var subscriptionID, authSessionID, endpointPrefix string
	err := tx.QueryRow(`SELECT id, auth_session_token, endpoint_prefix FROM web_push_subscriptions WHERE user_id = ? ORDER BY COALESCE(last_activity_at, updated_at) DESC, created_at DESC LIMIT 1`, userID).Scan(&subscriptionID, &authSessionID, &endpointPrefix)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	payload := pushPayloadFromNotification(notification)
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	token, err := randomToken()
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	outboxID := "pushout_" + token[:16]
	if _, err := tx.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, kind, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
		outboxID, notification.ID, userID, subscriptionID, authSessionID, endpointPrefix, pushTopicFromSourceKey(notification.SourceKey), pushOutboxKindInteraction, string(payloadJSON), pushOutboxTTLSeconds, now, string(pushOutboxPending), now, now); err != nil {
		return nil, err
	}
	return []string{outboxID}, nil
}

func validatePushSubscriptionRequest(request pushSubscriptionRequest) error {
	endpoint := strings.TrimSpace(request.Endpoint)
	if endpoint == "" {
		return errors.New("endpoint is required")
	}
	if _, err := parsePushEndpoint(endpoint); err != nil {
		return err
	}
	p256dh := strings.TrimSpace(request.Keys.P256DH)
	auth := strings.TrimSpace(request.Keys.Auth)
	// 客户端 id 是可选的：尚未升级的客户端不发送它，Cloud 仍按旧规则工作。
	if clientID := strings.TrimSpace(request.ClientID); clientID != "" && !validWebClientID(clientID) {
		return errors.New("clientId is invalid")
	}
	if p256dh == "" || auth == "" {
		return errors.New("p256dh and auth keys are required")
	}
	if _, err := base64.RawURLEncoding.DecodeString(p256dh); err != nil {
		if _, stdErr := base64.StdEncoding.DecodeString(p256dh); stdErr != nil {
			return errors.New("p256dh key must be base64 encoded")
		}
	}
	if _, err := base64.RawURLEncoding.DecodeString(auth); err != nil {
		if _, stdErr := base64.StdEncoding.DecodeString(auth); stdErr != nil {
			return errors.New("auth key must be base64 encoded")
		}
	}
	if len(p256dh) > pushMaxKeyLength || len(auth) > pushMaxKeyLength {
		return errors.New("subscription keys exceed the size limit")
	}
	if request.ExpirationTime != nil && *request.ExpirationTime < 0 {
		return errors.New("expirationTime must be non-negative")
	}
	return nil
}

func (s *Server) authSessionTokenForRequest(r *http.Request) (string, bool) {
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || cookie == nil {
		return "", false
	}
	if !s.auth.valid(cookie.Value) {
		return "", false
	}
	return cookie.Value, true
}

func (s *Server) handleGetPushConfig(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if user.Disabled {
		writeError(w, http.StatusForbidden, "user_disabled", "user is disabled")
		return
	}
	if !s.config.WebPushEnabled() {
		writeJSON(w, http.StatusOK, pushConfigResponse{Enabled: false})
		return
	}
	writeJSON(w, http.StatusOK, pushConfigResponse{Enabled: true, ApplicationServerKey: s.config.NormalizedVAPIDPublicKey()})
}

func (s *Server) handlePutPushSubscription(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if user.Disabled {
		writeError(w, http.StatusForbidden, "user_disabled", "user is disabled")
		return
	}
	if !s.config.WebPushEnabled() {
		writeError(w, http.StatusServiceUnavailable, "push_disabled", "web push is disabled by the server administrator")
		return
	}
	var request pushSubscriptionRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "invalid push subscription payload")
		return
	}
	if err := validatePushSubscriptionRequest(request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", err.Error())
		return
	}
	sessionToken, ok := s.authSessionTokenForRequest(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if err := s.upsertWebPushSubscription(user.ID, sessionToken, request); err != nil {
		zap.L().Error("could not store push subscription",
			zap.String("userID", user.ID),
			zap.String("username", user.Username),
			zap.Error(err))
		writeError(w, http.StatusServiceUnavailable, "push_subscription_unavailable", "could not store push subscription")
		return
	}
	// A new subscription changes which upstream streams Cloud observes
	// (ADR-0083).
	writeJSON(w, http.StatusOK, pushSubscriptionResponse{OK: true})
}

func (s *Server) handleDeletePushSubscription(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if user.Disabled {
		writeError(w, http.StatusForbidden, "user_disabled", "user is disabled")
		return
	}
	var request pushSubscriptionDeleteRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "invalid push subscription payload")
		return
	}
	endpoint := strings.TrimSpace(request.Endpoint)
	if endpoint == "" || len(endpoint) > pushMaxEndpointLength {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "endpoint is required")
		return
	}
	if !pushIsHTTPSEndpointStrict(endpoint) {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "endpoint must be an https url")
		return
	}
	sessionToken, ok := s.authSessionTokenForRequest(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if err := s.deleteWebPushSubscription(user.ID, sessionToken, endpoint); err != nil {
		zap.L().Error("could not delete push subscription",
			zap.String("userID", user.ID),
			zap.String("username", user.Username),
			zap.Error(err))
		writeError(w, http.StatusServiceUnavailable, "push_subscription_unavailable", "could not delete push subscription")
		return
	}
	writeJSON(w, http.StatusOK, pushSubscriptionDeleteResponse{Deleted: true})
}

// handlePushSubscriptionActivity acknowledges foreground activity for the
// subscription named by the request endpoint (ADR-0102). Only the exact
// authenticated user and auth session that own the endpoint can record its
// last-activity timestamp; stale, reassociated, or other-user endpoints match
// no owned row and are answered with the same idempotent 204. The endpoint is
// never logged.
func (s *Server) handlePushSubscriptionActivity(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if user.Disabled {
		writeError(w, http.StatusForbidden, "user_disabled", "user is disabled")
		return
	}
	var request pushSubscriptionActivityRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "invalid push subscription payload")
		return
	}
	endpoint := strings.TrimSpace(request.Endpoint)
	if endpoint == "" || len(endpoint) > pushMaxEndpointLength {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "endpoint is required")
		return
	}
	if !pushIsHTTPSEndpointStrict(endpoint) {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "endpoint must be an https url")
		return
	}
	sessionToken, ok := s.authSessionTokenForRequest(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// 客户端 id 可选：尚未升级的客户端不发送它。
	clientID := strings.TrimSpace(request.ClientID)
	if clientID != "" && !validWebClientID(clientID) {
		writeError(w, http.StatusBadRequest, "invalid_push_subscription", "clientId is invalid")
		return
	}
	if err := s.acknowledgeWebPushActivity(user.ID, sessionToken, endpoint); err != nil {
		zap.L().Error("could not acknowledge push activity",
			zap.String("userID", user.ID),
			zap.String("username", user.Username),
			zap.Error(err))
		writeError(w, http.StatusServiceUnavailable, "push_subscription_unavailable", "could not acknowledge push activity")
		return
	}
	// 活动同时刷新客户端的最近活动时间（ADR-0117）。连接计数无法覆盖的
	// 断开场景由这个时间兜底。
	if clientID != "" {
		s.recordWebClientActivity(user.ID, sessionToken, clientID)
	}
	w.WriteHeader(http.StatusNoContent)
}

// acknowledgeWebPushActivity records the foreground activity timestamp of the
// subscription owned by exactly userID + sessionToken + endpoint. The
// timestamp feeds last-used-device selection (ADR-0099). Unknown or
// reassociated endpoints match no owned row and are a no-op: the acknowledgement
// can never affect another user's, another session's, or another
// subscription's state. The matching subscription is locked so the write cannot
// race an in-flight send or an enqueue, and the initiating auth session is
// revalidated inside the transaction so a session invalidated between the
// request check and this point cannot acknowledge under a dead identity.
func (s *Server) acknowledgeWebPushActivity(userID string, sessionToken string, endpoint string) error {
	if s == nil || s.pushDB == nil {
		return errors.New("push store unavailable")
	}
	ids, err := s.subscriptionIDsForEndpointAndSession(endpoint, sessionToken)
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	unlock := s.deliveryLocks.lockMany(ids)
	defer unlock()
	tx, err := s.pushDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if !s.authSessionValidTx(tx, userID, sessionToken) {
		return errors.New("auth session is no longer valid")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, id := range ids {
		// The UPDATE is scoped to the exact identity, so a reassociation that
		// happened after lock discovery (and serialized on the same lock)
		// matches zero rows and cannot be overwritten by a stale acknowledgement.
		if _, err := tx.Exec(`UPDATE web_push_subscriptions SET last_activity_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND auth_session_token = ?`,
			now, now, id, userID, sessionToken); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Server) upsertWebPushSubscription(userID string, sessionToken string, request pushSubscriptionRequest) error {
	if s.pushDB == nil {
		return errors.New("push store unavailable")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	endpoint := strings.TrimSpace(request.Endpoint)
	endpointPrefix := pushEndpointPrefix(endpoint)
	p256dh := strings.TrimSpace(request.Keys.P256DH)
	auth := strings.TrimSpace(request.Keys.Auth)
	// 客户端 id 标识注册这次订阅的浏览器（ADR-0117）。空值表示客户端尚未
	// 升级，订阅不记录归属，推送判定沿用旧规则。
	clientID := strings.TrimSpace(request.ClientID)
	// Reassociation of an existing endpoint must be serialized against in-flight
	// delivery of that subscription, so the update and its outbox cancellation
	// cannot race a send that already claimed the subscription. A lock-discovery
	// failure fails closed: the upsert is refused rather than racing a send.
	endpointSubscriptionID, err := s.subscriptionIDForEndpoint(endpoint)
	if err != nil {
		return err
	}
	// The rows this registration replaces need the same treatment: their
	// pending payloads are encrypted to the retired endpoint, and their
	// delivery locks keep an in-flight send from racing the removal.
	supersededIDs, err := s.supersededSubscriptionIDs(userID, sessionToken, clientID, p256dh, auth)
	if err != nil {
		return err
	}
	lockIDs := append([]string{}, supersededIDs...)
	if endpointSubscriptionID != "" {
		lockIDs = append(lockIDs, endpointSubscriptionID)
	}
	unlock := s.deliveryLocks.lockMany(lockIDs)
	defer unlock()
	tx, err := s.pushDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Revalidate the initiating auth session inside the same transaction as the
	// subscription write, so a session invalidated between the request check and
	// this point cannot register an endpoint under a dead identity.
	if !s.authSessionValidTx(tx, userID, sessionToken) {
		return errors.New("auth session is no longer valid")
	}
	var existingID, existingUserID, existingSession, existingP256, existingAuth string
	err = tx.QueryRow("SELECT id, user_id, auth_session_token, p256dh_key, auth_key FROM web_push_subscriptions WHERE endpoint = ?", endpoint).Scan(&existingID, &existingUserID, &existingSession, &existingP256, &existingAuth)
	if errors.Is(err, sql.ErrNoRows) {
		token, err := randomToken()
		if err != nil {
			return err
		}
		subscriptionID := "pushsub_" + token[:16]
		var expiration sql.NullInt64
		if request.ExpirationTime != nil {
			expiration.Int64 = *request.ExpirationTime
			expiration.Valid = true
		}
		if _, err := tx.Exec(`INSERT INTO web_push_subscriptions (id, user_id, auth_session_token, endpoint, endpoint_prefix, p256dh_key, auth_key, client_id, expiration_time, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			subscriptionID, userID, sessionToken, endpoint, endpointPrefix,
			p256dh, auth, nullableText(clientID),
			expiration, now, now); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else {
		// Reassociation of an endpoint cancels the old outbox work even when the
		// user is unchanged but the session or keys changed: the pending payloads
		// were authorized for (and encrypted to) the previous identity only. It
		// also clears the activity timestamp, because the endpoint is bound to a
		// fresh identity. An ordinary same-identity PUT is not an activity
		// acknowledgement (ADR-0102) and must not touch the timestamp.
		if existingUserID != userID || existingSession != sessionToken || existingP256 != p256dh || existingAuth != auth {
			if _, err := tx.Exec("DELETE FROM push_outbox WHERE subscription_id = ?", existingID); err != nil {
				return err
			}
			if _, err := tx.Exec("UPDATE web_push_subscriptions SET last_activity_at = NULL WHERE id = ?", existingID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`UPDATE web_push_subscriptions SET user_id = ?, auth_session_token = ?, endpoint_prefix = ?, p256dh_key = ?, auth_key = ?, client_id = COALESCE(?, client_id), expiration_time = ?, updated_at = ? WHERE id = ?`,
			userID, sessionToken, endpointPrefix,
			p256dh, auth, nullableText(clientID),
			nullableInt64(request.ExpirationTime), now, existingID); err != nil {
			return err
		}
	}
	// A device keeps one push subscription. The rows this registration replaces
	// are retired, so they and their pending payloads are removed here instead
	// of waiting for a delivery attempt that will never come. The endpoint's own
	// row stays: it is the subscription the client just registered.
	retiredIDs := make([]string, 0, len(supersededIDs))
	for _, id := range supersededIDs {
		if id != "" && id != existingID {
			retiredIDs = append(retiredIDs, id)
		}
	}
	if err := deleteSupersededSubscriptionsTx(tx, retiredIDs); err != nil {
		return err
	}
	return tx.Commit()
}

// nullableText 把空字符串变成 SQL NULL。客户端 id 为空表示客户端尚未升级，
// 不应覆盖已有的归属。
func nullableText(value string) sql.NullString {
	if value == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: value, Valid: true}
}

func nullableInt64(value *int64) sql.NullInt64 {
	if value == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *value, Valid: true}
}

// deleteWebPushSubscription removes a subscription (and its pending outbox work)
// scoped to the user AND the current auth session AND the endpoint, so an old
// same-user session can never delete an endpoint that has since been
// reassociated to another session. The matching subscription is locked so the
// delete cannot race an in-flight send.
func (s *Server) deleteWebPushSubscription(userID string, sessionToken string, endpoint string) error {
	if s.pushDB == nil {
		return errors.New("push store unavailable")
	}
	ids, err := s.subscriptionIDsForEndpointAndSession(endpoint, sessionToken)
	if err != nil {
		return err
	}
	unlock := s.deliveryLocks.lockMany(ids)
	defer unlock()
	tx, err := s.pushDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("DELETE FROM push_outbox WHERE subscription_id IN (SELECT id FROM web_push_subscriptions WHERE user_id = ? AND auth_session_token = ? AND endpoint = ?)", userID, sessionToken, endpoint); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM web_push_subscriptions WHERE user_id = ? AND auth_session_token = ? AND endpoint = ?", userID, sessionToken, endpoint); err != nil {
		return err
	}
	return tx.Commit()
}

// invalidateSessionAndPush removes an auth session together with every push
// subscription, outbox row, and prompt watch bound to it. The session's
// subscriptions are locked against in-flight delivery before the single
// transaction runs, so a send either completes first or is blocked by the
// removal. It is registered as the auth store's session-deletion hook so
// expiry, logout, and revocation all take the same path.
func (s *Server) invalidateSessionAndPush(token string) bool {
	if s == nil || token == "" {
		return false
	}
	if s.pushDB == nil {
		if s.auth != nil {
			return s.auth.deleteSessionOnly(token)
		}
		return false
	}
	// Discover the session's subscriptions before touching any row. A failure
	// here must fail closed: invalidating the session without its delivery
	// locks would let an in-flight send race the removal.
	ids, err := s.subscriptionIDsForSession(token)
	if err != nil {
		zap.L().Warn("could not discover session push subscriptions for invalidation", zap.String("sessionTokenPrefix", tokenPrefix(token)), zap.Error(err))
		return false
	}
	unlock := s.deliveryLocks.lockMany(ids)
	defer unlock()
	tx, err := s.pushDB.Begin()
	if err != nil {
		zap.L().Warn("could not begin session invalidation", zap.String("sessionTokenPrefix", tokenPrefix(token)), zap.Error(err))
		return false
	}
	defer tx.Rollback()
	result, err := tx.Exec("DELETE FROM auth_sessions WHERE token = ?", token)
	if err != nil {
		zap.L().Warn("could not delete auth session", zap.String("sessionTokenPrefix", tokenPrefix(token)), zap.Error(err))
		return false
	}
	affected, _ := result.RowsAffected()
	if affected == 0 {
		return false
	}
	for _, statement := range []string{
		"DELETE FROM web_push_subscriptions WHERE auth_session_token = ?",
		"DELETE FROM push_outbox WHERE auth_session_token = ?",
	} {
		if _, err := tx.Exec(statement, token); err != nil {
			zap.L().Warn("could not clear push state for deleted session", zap.String("sessionTokenPrefix", tokenPrefix(token)), zap.Error(err))
			return false
		}
	}
	if err := tx.Commit(); err != nil {
		return false
	}
	return true
}

// invalidateUserPushStateTx removes every push subscription, outbox row, and
// prompt watch bound to a user's sessions within the caller's transaction. It is
// registered on the auth store so password changes and user disables invalidate
// all of the user's push state atomically with the account change.
func (s *Server) invalidateUserPushStateTx(tx *sql.Tx, userID string) error {
	if tx == nil {
		return errors.New("transaction unavailable")
	}
	for _, statement := range []string{
		"DELETE FROM web_push_subscriptions WHERE user_id = ?",
		"DELETE FROM push_outbox WHERE user_id = ?",
	} {
		if _, err := tx.Exec(statement, userID); err != nil {
			return err
		}
	}
	return nil
}

// subscriptionIDForEndpoint returns the ID of the subscription owning the
// endpoint, if any. A discovery error is propagated so the caller fails closed
// rather than proceeding without the subscription's delivery lock.
func (s *Server) subscriptionIDForEndpoint(endpoint string) (string, error) {
	if s == nil || s.pushDB == nil {
		return "", errors.New("push store unavailable")
	}
	if endpoint == "" {
		return "", nil
	}
	var id string
	if err := s.pushDB.QueryRow("SELECT id FROM web_push_subscriptions WHERE endpoint = ?", endpoint).Scan(&id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		return "", err
	}
	return id, nil
}

// subscriptionIDsForEndpointAndSession returns every subscription ID matching
// the endpoint and auth session. A discovery error is propagated so the caller
// fails closed rather than proceeding without the delivery locks.
func (s *Server) subscriptionIDsForEndpointAndSession(endpoint string, sessionToken string) ([]string, error) {
	if s == nil || s.pushDB == nil {
		return nil, errors.New("push store unavailable")
	}
	if endpoint == "" || sessionToken == "" {
		return nil, nil
	}
	rows, err := s.pushDB.Query("SELECT id FROM web_push_subscriptions WHERE endpoint = ? AND auth_session_token = ?", endpoint, sessionToken)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// subscriptionIDsForSession returns every subscription ID bound to the auth
// session. A discovery error is propagated so the caller fails closed rather
// than proceeding without the delivery locks.
func (s *Server) subscriptionIDsForSession(sessionToken string) ([]string, error) {
	if s == nil || s.pushDB == nil {
		return nil, errors.New("push store unavailable")
	}
	if sessionToken == "" {
		return nil, nil
	}
	rows, err := s.pushDB.Query("SELECT id FROM web_push_subscriptions WHERE auth_session_token = ?", sessionToken)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// supersededSubscriptionIDs returns the subscription rows that a new
// registration for the same device replaces.
//
// A device keeps one push subscription. The push service rotates the endpoint
// (and often the client key pair) when its token is replaced, and the browser
// only reports the new subscription. The Cloud learns about the new endpoint
// and never about the retired one, so the retired row stays forever: the
// dispatcher never picks it up because it only enqueues for one subscription
// per user, and the 404/410 invalidation only runs for a subscription the
// dispatcher tried to deliver to.
//
// Two identities identify the device: the auth session that registered the
// subscription, and the client key pair that identifies the browser's push
// registration. A row is superseded when it shares either identity with the
// row being written.
func (s *Server) supersededSubscriptionIDs(userID string, sessionToken string, clientID string, p256dh string, auth string) ([]string, error) {
	if s == nil || s.pushDB == nil {
		return nil, errors.New("push store unavailable")
	}
	if userID == "" {
		return nil, nil
	}
	query := `SELECT id FROM web_push_subscriptions
WHERE user_id = ? AND (auth_session_token = ? OR (p256dh_key = ? AND auth_key = ?))`
	args := []any{userID, sessionToken, p256dh, auth}
	if clientID != "" {
		// 客户端 id 是设备身份的一部分（ADR-0117）：同一浏览器的重新注册
		// 取代自己的旧订阅。
		query = `SELECT id FROM web_push_subscriptions
WHERE user_id = ? AND (auth_session_token = ? OR client_id = ? OR (p256dh_key = ? AND auth_key = ?))`
		args = []any{userID, sessionToken, clientID, p256dh, auth}
	}
	rows, err := s.pushDB.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// deleteSupersededSubscriptionsTx removes the rows that the subscription
// written for the same device replaces, together with their pending outbox
// work. The pending payloads were encrypted to the retired endpoint's keys,
// so they can never be delivered.
//
// The caller must hold the delivery locks of every id in the list, so a send
// that already claimed one of them finishes before the row disappears.
func deleteSupersededSubscriptionsTx(tx *sql.Tx, ids []string) error {
	if tx == nil {
		return errors.New("push outbox unavailable")
	}
	for _, id := range ids {
		if id == "" {
			continue
		}
		if _, err := tx.Exec("DELETE FROM push_outbox WHERE subscription_id = ?", id); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM web_push_subscriptions WHERE id = ?", id); err != nil {
			return err
		}
	}
	return nil
}

// lockUserSubscriptions acquires the per-subscription delivery locks for every
// subscription a user owns, so a password change, password reset, or user
// disable can invalidate all of the user's push state without racing an
// in-flight send on any of them. It returns a release func and an error: a
// discovery error is propagated so the caller fails closed rather than
// invalidating the user's push state without the delivery locks.
func (s *Server) lockUserSubscriptions(userID string) (func(), error) {
	if s == nil || s.pushDB == nil {
		return func() {}, errors.New("push store unavailable")
	}
	if userID == "" {
		return func() {}, nil
	}
	rows, err := s.pushDB.Query("SELECT id FROM web_push_subscriptions WHERE user_id = ?", userID)
	if err != nil {
		return func() {}, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return func() {}, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return func() {}, err
	}
	return s.deliveryLocks.lockMany(ids), nil
}

// authSessionValidTx reports whether the auth session still exists, belongs to
// the user, has not expired, and the user is not disabled, within a transaction.
func (s *Server) authSessionValidTx(tx *sql.Tx, userID string, token string) bool {
	if tx == nil || userID == "" || token == "" {
		return false
	}
	var exists int
	err := tx.QueryRow(`SELECT 1 FROM auth_sessions a JOIN users u ON u.id = a.user_id
WHERE a.token = ? AND a.user_id = ? AND u.disabled = 0 AND a.expires_at > ?`,
		token, userID, time.Now().UTC().Format(time.RFC3339Nano)).Scan(&exists)
	return err == nil
}

func (s *Server) countWebPushSubscriptions(userID string) (int, error) {
	if s.pushDB == nil {
		return 0, errors.New("push store unavailable")
	}
	var count int
	if err := s.pushDB.QueryRow("SELECT COUNT(*) FROM web_push_subscriptions WHERE user_id = ?", userID).Scan(&count); err != nil {
		return 0, err
	}
	return count, nil
}

func (s *Server) webPushSubscriptionsForUser(userID string) ([]pushSubscription, error) {
	if s.pushDB == nil {
		return nil, errors.New("push store unavailable")
	}
	rows, err := s.pushDB.Query(`SELECT id, user_id, auth_session_token, endpoint, endpoint_prefix, p256dh_key, auth_key, expiration_time, created_at, updated_at, accepted_since_last_activity, last_activity_at FROM web_push_subscriptions WHERE user_id = ? ORDER BY created_at`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var subscriptions []pushSubscription
	for rows.Next() {
		subscription, err := scanPushSubscription(rows)
		if err != nil {
			return nil, err
		}
		subscriptions = append(subscriptions, subscription)
	}
	return subscriptions, rows.Err()
}

func scanPushSubscription(scanner interface {
	Scan(dest ...any) error
}) (pushSubscription, error) {
	var subscription pushSubscription
	var expiration sql.NullInt64
	var createdAt, updatedAt string
	var acceptedSinceLastActivity int
	var lastActivityAt sql.NullString
	if err := scanner.Scan(&subscription.ID, &subscription.UserID, &subscription.AuthSessionID, &subscription.Endpoint, &subscription.EndpointPrefix, &subscription.P256DHKey, &subscription.AuthKey, &expiration, &createdAt, &updatedAt, &acceptedSinceLastActivity, &lastActivityAt); err != nil {
		return pushSubscription{}, err
	}
	if expiration.Valid {
		value := expiration.Int64
		subscription.ExpirationTime = &value
	}
	subscription.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt)
	subscription.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAt)
	subscription.AcceptedSinceLastActivity = acceptedSinceLastActivity
	if lastActivityAt.Valid && lastActivityAt.String != "" {
		if parsed, err := time.Parse(time.RFC3339Nano, lastActivityAt.String); err == nil {
			subscription.LastActivityAt = &parsed
		}
	}
	return subscription, nil
}

func (s *Server) removeSubscriptionByID(entry pushOutboxEntry) {
	if s == nil || s.pushDB == nil {
		return
	}
	// Cancel all pending work for the endpoint: the push service rejected it.
	if _, err := s.pushDB.Exec("DELETE FROM push_outbox WHERE subscription_id = ?", entry.SubscriptionID); err != nil {
		zap.L().Warn("could not clear push outbox for invalid subscription", zap.String("subscriptionID", entry.SubscriptionID), zap.Error(err))
	}
	// Only remove the subscription if it still belongs to this outbox identity,
	// so stale outbox work can never delete a reassigned endpoint's subscription.
	if _, err := s.pushDB.Exec("DELETE FROM web_push_subscriptions WHERE id = ? AND user_id = ? AND auth_session_token = ?", entry.SubscriptionID, entry.UserID, entry.AuthSessionID); err != nil {
		zap.L().Warn("could not remove invalid push subscription", zap.String("subscriptionID", entry.SubscriptionID), zap.Error(err))
	}
}

type pushPayload struct {
	V              int    `json:"v"`
	NotificationID string `json:"notificationId"`
	SourceKey      string `json:"sourceKey"`
	Title          string `json:"title"`
	Body           string `json:"body"`
	URL            string `json:"url"`
}

func pushPayloadFromNotification(notification Notification) pushPayload {
	return pushPayload{
		V:              pushPayloadVersion,
		NotificationID: notification.ID,
		SourceKey:      notification.SourceKey,
		Title:          notification.Title,
		Body:           notification.Message,
		URL:            "/notifications",
	}
}

func boolToInt(value bool) int {
	if value {
		return 1
	}
	return 0
}
