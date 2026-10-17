package cloud

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func subscriptionAcceptedCount(t *testing.T, server *Server, subscriptionID string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT accepted_since_last_activity FROM web_push_subscriptions WHERE id = ?", subscriptionID).Scan(&count); err != nil {
		t.Fatalf("read subscription accepted count: %v", err)
	}
	return count
}

func setSubscriptionAcceptedCount(t *testing.T, server *Server, subscriptionID string, count int) {
	t.Helper()
	if _, err := server.pushDB.Exec("UPDATE web_push_subscriptions SET accepted_since_last_activity = ? WHERE id = ?", count, subscriptionID); err != nil {
		t.Fatalf("set subscription accepted count: %v", err)
	}
}

func subscriptionLastActivity(t *testing.T, server *Server, subscriptionID string) string {
	t.Helper()
	var value string
	if err := server.pushDB.QueryRow("SELECT COALESCE(last_activity_at, '') FROM web_push_subscriptions WHERE id = ?", subscriptionID).Scan(&value); err != nil {
		t.Fatalf("read subscription last activity: %v", err)
	}
	return value
}

func insertOutboxEntryForNotification(t *testing.T, server *Server, subscription pushSubscription, user User, notificationID string) string {
	t.Helper()
	token, err := randomToken()
	if err != nil {
		t.Fatal(err)
	}
	id := "pushout_" + token[:16]
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = server.pushDB.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'watch', ?, 'ep', 'topic', '{}', 300, 0, ?, 'pending', ?, ?)`,
		id, notificationID, user.ID, subscription.ID, subscription.AuthSessionID, now, now, now)
	if err != nil {
		t.Fatalf("insert outbox: %v", err)
	}
	return id
}

func deliveryHistoryCount(t *testing.T, server *Server, outboxID string) int {
	t.Helper()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox_deliveries WHERE outbox_id = ?", outboxID).Scan(&count); err != nil {
		t.Fatalf("count delivery history: %v", err)
	}
	return count
}

func postPushActivity(t *testing.T, server *Server, cookie *http.Cookie, endpoint string) *httptest.ResponseRecorder {
	t.Helper()
	body := strings.NewReader(fmt.Sprintf(`{"endpoint":%q}`, endpoint))
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/push/subscriptions/activity", body)
	if cookie != nil {
		request.AddCookie(cookie)
	}
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func TestPushActivityAPIAuthAndValidation(t *testing.T) {
	server, cookie := pushConfigServer(t, true)
	user := currentUser(t, server, cookie)
	endpoint := validPushSubscriptionRequest().Endpoint

	// Unauthenticated.
	if recorder := postPushActivity(t, server, nil, endpoint); recorder.Code != http.StatusUnauthorized {
		t.Fatalf("activity without auth = %d", recorder.Code)
	}
	// Invalid body.
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/push/subscriptions/activity", strings.NewReader("not json"))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("activity invalid body = %d", recorder.Code)
	}
	// Invalid endpoints.
	for _, bad := range []string{"", "http://push.example.com/x", "https://user@host/x"} {
		if recorder := postPushActivity(t, server, cookie, bad); recorder.Code != http.StatusBadRequest {
			t.Fatalf("activity endpoint %q = %d", bad, recorder.Code)
		}
	}
	// An unowned but valid endpoint is an idempotent no-op, not an error.
	if recorder := postPushActivity(t, server, cookie, "https://push.example.com/sub/unowned"); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity unowned endpoint = %d: %s", recorder.Code, recorder.Body.String())
	}
	// A disabled user is refused by requireAuth before the handler runs.
	if _, err := server.pushDB.Exec("UPDATE users SET disabled = 1 WHERE id = ?", user.ID); err != nil {
		t.Fatal(err)
	}
	if recorder := postPushActivity(t, server, cookie, endpoint); recorder.Code != http.StatusUnauthorized {
		t.Fatalf("activity disabled user = %d", recorder.Code)
	}
}

func TestPushActivityScopedToOwnedSubscription(t *testing.T) {
	server, cookieA := pushConfigServer(t, true)
	user := currentUser(t, server, cookieA)
	endpoint := "https://push.example.com/sub/owned"
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	if err := server.upsertWebPushSubscription(user.ID, cookieA.Value, request); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 {
		t.Fatalf("subscriptions = %#v err=%v", subscriptions, err)
	}
	setSubscriptionAcceptedCount(t, server, subscriptions[0].ID, 3)

	// A different session of the same user does not own the endpoint.
	cookieB := login(t, server)
	if recorder := postPushActivity(t, server, cookieB, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity from non-owning session = %d", recorder.Code)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last != "" {
		t.Fatalf("non-owning session recorded activity %q", last)
	}
	// A different user does not own the endpoint either.
	member := createUser(t, server, cookieA, `{"username":"member2","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member2", "password123", http.StatusOK)
	if recorder := postPushActivity(t, server, memberCookie, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity from other user = %d", recorder.Code)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last != "" {
		t.Fatalf("other user recorded activity %q", last)
	}
	if count, err := server.countWebPushSubscriptions(member.ID); err != nil || count != 0 {
		t.Fatalf("other user activity created subscriptions: count=%d err=%v", count, err)
	}
	// The owning session records its own subscription's activity timestamp and
	// leaves the legacy counter column untouched (ADR-0102).
	if recorder := postPushActivity(t, server, cookieA, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity from owning session = %d: %s", recorder.Code, recorder.Body.String())
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last == "" {
		t.Fatal("owning session did not record last_activity_at")
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 3 {
		t.Fatalf("activity changed the legacy counter to %d", count)
	}
}

func TestPushActivityRecordsTimestampAndKeepsPending(t *testing.T) {
	server, cookie := pushConfigServer(t, true)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/activity-reset")
	setSubscriptionAcceptedCount(t, server, subscription.ID, 3)
	id1 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_act_1")
	id2 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_act_2")

	if recorder := postPushActivity(t, server, cookie, subscription.Endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if last := subscriptionLastActivity(t, server, subscription.ID); last == "" {
		t.Fatal("activity did not record last_activity_at")
	}
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 3 {
		t.Fatalf("activity changed the legacy counter to %d", count)
	}
	// ADR-0102: queued pushes are never cancelled by activity.
	for _, id := range []string{id1, id2} {
		var count int
		if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&count); err != nil || count != 1 {
			t.Fatalf("activity removed pending outbox row %s, count=%d err=%v", id, count, err)
		}
	}
}

func TestPushActivityReassociationAndOldSessionCannotRecord(t *testing.T) {
	server, cookieA := pushConfigServer(t, true)
	user := currentUser(t, server, cookieA)
	endpoint := "https://push.example.com/sub/reassoc-activity"
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	if err := server.upsertWebPushSubscription(user.ID, cookieA.Value, request); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 {
		t.Fatalf("subscriptions = %#v err=%v", subscriptions, err)
	}
	id := insertOutboxEntry(t, server, subscriptions[0], user)
	if recorder := postPushActivity(t, server, cookieA, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("owning session activity = %d", recorder.Code)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last == "" {
		t.Fatal("owning session did not record activity")
	}

	// Session B reassociates the endpoint: the activity timestamp is cleared and
	// the pending work is cancelled.
	cookieB := login(t, server)
	if err := server.upsertWebPushSubscription(user.ID, cookieB.Value, request); err != nil {
		t.Fatal(err)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last != "" {
		t.Fatalf("reassociation left last_activity_at %q", last)
	}
	var pending int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&pending); err != nil || pending != 0 {
		t.Fatalf("reassociation left pending outbox, count=%d err=%v", pending, err)
	}

	// The old session's acknowledgement matches no owned row and records
	// nothing.
	if recorder := postPushActivity(t, server, cookieA, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("old session activity = %d", recorder.Code)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last != "" {
		t.Fatalf("old session recorded activity %q", last)
	}
	// The owning session records it.
	if recorder := postPushActivity(t, server, cookieB, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("owning session activity = %d", recorder.Code)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last == "" {
		t.Fatal("owning session did not record activity after reassociation")
	}
}

func TestSameOwnerPutDoesNotRecordActivity(t *testing.T) {
	server, cookie := pushConfigServer(t, true)
	user := currentUser(t, server, cookie)
	endpoint := "https://push.example.com/sub/plain-put"
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, request); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 {
		t.Fatalf("subscriptions = %#v err=%v", subscriptions, err)
	}
	id := insertOutboxEntry(t, server, subscriptions[0], user)

	// An ordinary same-identity PUT is an upsert, not an activity
	// acknowledgement (ADR-0102): it must neither record activity nor cancel
	// the pending work.
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, request); err != nil {
		t.Fatal(err)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last != "" {
		t.Fatalf("same-owner PUT recorded activity %q", last)
	}
	var pending int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&pending); err != nil || pending != 1 {
		t.Fatalf("same-owner PUT cancelled pending work, count=%d err=%v", pending, err)
	}

	// A keys change is a genuine reassociation and clears the timestamp.
	if recorder := postPushActivity(t, server, cookie, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity = %d", recorder.Code)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last == "" {
		t.Fatal("activity was not recorded")
	}
	changed := validPushSubscriptionRequest()
	changed.Endpoint = endpoint
	changed.Keys.P256DH = strings.Repeat("A", len(changed.Keys.P256DH))
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, changed); err != nil {
		t.Fatal(err)
	}
	if last := subscriptionLastActivity(t, server, subscriptions[0].ID); last != "" {
		t.Fatalf("keys reassociation left activity %q", last)
	}
}

// TestWebPushContinuesPastThirdDelivery pins ADR-0102: the ADR-0040 cutoff is
// gone, so the fourth and later completions still enqueue and deliver.
func TestWebPushContinuesPastThirdDelivery(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/count")

	var sends int
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sends++
		return http.StatusCreated, nil
	})

	for i := 1; i <= 5; i++ {
		watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, fmt.Sprintf("ses_cutoff_%d", i), true)
		if _, err := server.completeWatchAndNotify(watch, "test-cutoff"); err != nil {
			t.Fatalf("complete %d: %v", i, err)
		}
		if count := watchOutboxCount(t, server, user.ID, watch.ID); count != 1 {
			t.Fatalf("completion %d enqueued %d outbox rows", i, count)
		}
		server.pushDispatcher.dispatchOnce()
		if sends != i {
			t.Fatalf("sender calls after delivery %d = %d", i, sends)
		}
	}
	// The legacy counter column is no longer maintained by deliveries.
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 0 {
		t.Fatalf("legacy counter changed to %d", count)
	}
}

// TestPreSendDeliversWithLegacyCounterAtThreshold pins ADR-0102: pre-send
// revalidation no longer skips a subscription whose legacy counter is at the
// old threshold.
func TestPreSendDeliversWithLegacyCounterAtThreshold(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/presend")
	setSubscriptionAcceptedCount(t, server, subscription.ID, 3)
	id := insertOutboxEntry(t, server, subscription, user)

	var sends int
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sends++
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sends != 1 {
		t.Fatalf("presend sends = %d, want 1", sends)
	}
	if state := outboxState(t, server, id); state != string(pushOutboxDelivered) {
		t.Fatalf("presend row state = %s", state)
	}
}

// TestSuccessfulDeliveryKeepsOtherPendingRows pins ADR-0102: an accepted
// delivery no longer cancels the subscription's other pending rows.
func TestSuccessfulDeliveryKeepsOtherPendingRows(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/third")
	id1 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_third_1")
	id2 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_third_2")

	var sends int
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sends++
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()

	// Both due rows are delivered in one batch: a successful delivery must not
	// cancel or drop the other pending row.
	if sends != 2 {
		t.Fatalf("dispatch sent %d times, want 2", sends)
	}
	for _, id := range []string{id1, id2} {
		if state := outboxState(t, server, id); state != string(pushOutboxDelivered) {
			t.Fatalf("row %s state = %s", id, state)
		}
		if history := deliveryHistoryCount(t, server, id); history != 1 {
			t.Fatalf("row %s delivery history = %d", id, history)
		}
	}
}

func TestPushFailureDoesNotRecordDelivery(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)

	retrySub := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/retry-count")
	retryID := insertOutboxEntry(t, server, retrySub, user)
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		return http.StatusServiceUnavailable, nil
	})
	server.pushDispatcher.dispatchOnce()
	if state := outboxState(t, server, retryID); state != string(pushOutboxPending) {
		t.Fatalf("retryable failure state = %s", state)
	}

	permSub := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/perm-count")
	permID := insertOutboxEntry(t, server, permSub, user)
	server.pushDispatcher.maxAttempts = 1
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		return http.StatusBadRequest, nil
	})
	server.pushDispatcher.dispatchOnce()
	if state := outboxState(t, server, permID); state != string(pushOutboxPermanentFailure) {
		t.Fatalf("permanent failure state = %s", state)
	}
}

func TestNontraditionalTwoXXIsAccepted(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/226")
	id := insertOutboxEntry(t, server, subscription, user)

	// 226 IM Used is a 2xx that is not among the well-known success codes; it
	// must be classified as accepted and mark the row delivered.
	var sends int
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sends++
		return http.StatusIMUsed, nil
	})
	server.pushDispatcher.dispatchOnce()

	if sends != 1 {
		t.Fatalf("nontraditional 2xx sent %d times, want 1", sends)
	}
	if state := outboxState(t, server, id); state != string(pushOutboxDelivered) {
		t.Fatalf("nontraditional 2xx row state = %s", state)
	}
	if history := deliveryHistoryCount(t, server, id); history != 1 {
		t.Fatalf("nontraditional 2xx recorded %d delivery history rows", history)
	}
}

func TestDuplicateAcceptedDeliveryRecordsOnce(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/duplicate")
	id := insertOutboxEntry(t, server, subscription, user)

	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if state := outboxState(t, server, id); state != string(pushOutboxDelivered) {
		t.Fatalf("row state after acceptance = %s", state)
	}
	if history := deliveryHistoryCount(t, server, id); history != 1 {
		t.Fatalf("delivery history after first acceptance = %d", history)
	}

	// A retried or duplicated processing of the same accepted row (for example
	// a crash after the push service accepted but before the transition was
	// committed) must not record a second delivery: only the atomic
	// pending-to-delivered transition records history.
	entry := pushOutboxEntry{ID: id, SubscriptionID: subscription.ID, UserID: user.ID, AuthSessionID: subscription.AuthSessionID, AttemptCount: 1}
	server.pushDispatcher.recordOutcome(entry, http.StatusCreated, nil)
	if history := deliveryHistoryCount(t, server, id); history != 1 {
		t.Fatalf("duplicate acceptance recorded %d delivery history rows", history)
	}
}

func TestTwoSubscriptionsAreIndependent(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")

	first := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/independent-a")
	// A legacy counter value left at the old threshold by an older Cloud must
	// not gate the subscription (ADR-0102).
	setSubscriptionAcceptedCount(t, server, first.ID, 3)
	second := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/independent-b")

	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_independent", true)
	if _, err := server.completeWatchAndNotify(watch, "test-independent"); err != nil {
		t.Fatalf("complete watch: %v", err)
	}
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("completion created %d notifications", count)
	}
	// Every subscription enqueues its own row.
	for _, subscription := range []pushSubscription{first, second} {
		var outbox int
		if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE subscription_id = ?", subscription.ID).Scan(&outbox); err != nil || outbox != 1 {
			t.Fatalf("subscription %s enqueued %d rows err=%v", subscription.ID, outbox, err)
		}
	}

	var sends int
	sent := map[string]int{}
	server.pushDispatcher.sender = pushSenderFunc(func(ctx context.Context, sub pushSubscription, entry pushOutboxEntry) (int, error) {
		sends++
		sent[sub.ID]++
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sends != 2 || sent[first.ID] != 1 || sent[second.ID] != 1 {
		t.Fatalf("dispatcher sends = %d %v, want one per subscription", sends, sent)
	}
}

func TestPushActivitySerializedWithDeliveryLock(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/activity-lock")
	insertOutboxEntry(t, server, subscription, user)

	// Hold the per-subscription delivery lock to simulate an in-flight send; the
	// activity acknowledgement for the same subscription must block until
	// release (ADR-0102 serializes activity and send via the delivery lock).
	unlock := server.deliveryLocks.lock(subscription.ID)
	done := make(chan error)
	go func() {
		done <- server.acknowledgeWebPushActivity(user.ID, cookie.Value, subscription.Endpoint)
	}()
	select {
	case err := <-done:
		t.Fatalf("activity completed while the delivery lock was held: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	if err := <-done; err != nil {
		t.Fatalf("activity failed after lock release: %v", err)
	}
	if last := subscriptionLastActivity(t, server, subscription.ID); last == "" {
		t.Fatal("activity did not record last_activity_at after serialization")
	}
}

func TestPushActivityDoesNotAffectOtherSubscriptions(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscriptionA := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/other-a")
	subscriptionB := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/other-b")

	if recorder := postPushActivity(t, server, cookie, subscriptionA.Endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity status = %d", recorder.Code)
	}
	if last := subscriptionLastActivity(t, server, subscriptionA.ID); last == "" {
		t.Fatal("owning activity did not record A")
	}
	if last := subscriptionLastActivity(t, server, subscriptionB.ID); last != "" {
		t.Fatalf("activity for A recorded B %q", last)
	}
}
