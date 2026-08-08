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
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 3 {
		t.Fatalf("non-owning session reset the count to %d", count)
	}
	// A different user does not own the endpoint either.
	member := createUser(t, server, cookieA, `{"username":"member2","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member2", "password123", http.StatusOK)
	if recorder := postPushActivity(t, server, memberCookie, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity from other user = %d", recorder.Code)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 3 {
		t.Fatalf("other user reset the count to %d", count)
	}
	if count, err := server.countWebPushSubscriptions(member.ID); err != nil || count != 0 {
		t.Fatalf("other user activity created subscriptions: count=%d err=%v", count, err)
	}
	// The owning session resets its own subscription.
	if recorder := postPushActivity(t, server, cookieA, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity from owning session = %d: %s", recorder.Code, recorder.Body.String())
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 0 {
		t.Fatalf("owning session did not reset the count, count=%d", count)
	}
}

func TestPushActivityResetsCountAndDeletesPending(t *testing.T) {
	server, cookie := pushConfigServer(t, true)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/activity-reset")
	setSubscriptionAcceptedCount(t, server, subscription.ID, 3)
	id1 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_act_1")
	id2 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_act_2")

	if recorder := postPushActivity(t, server, cookie, subscription.Endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 0 {
		t.Fatalf("activity did not reset the count, count=%d", count)
	}
	var lastActivity string
	if err := server.pushDB.QueryRow("SELECT last_activity_at FROM web_push_subscriptions WHERE id = ?", subscription.ID).Scan(&lastActivity); err != nil || lastActivity == "" {
		t.Fatalf("activity did not record last_activity_at: %q err=%v", lastActivity, err)
	}
	for _, id := range []string{id1, id2} {
		var count int
		if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&count); err != nil || count != 0 {
			t.Fatalf("activity left pending outbox row %s, count=%d err=%v", id, count, err)
		}
	}
}

func TestPushActivityReassociationResetsAndOldSessionCannotReset(t *testing.T) {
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
	setSubscriptionAcceptedCount(t, server, subscriptions[0].ID, 3)
	id := insertOutboxEntry(t, server, subscriptions[0], user)

	// Session B reassociates the endpoint: the count restarts and the pending
	// work is cancelled.
	cookieB := login(t, server)
	if err := server.upsertWebPushSubscription(user.ID, cookieB.Value, request); err != nil {
		t.Fatal(err)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 0 {
		t.Fatalf("reassociation did not reset the count, count=%d", count)
	}
	var pending int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&pending); err != nil || pending != 0 {
		t.Fatalf("reassociation left pending outbox, count=%d err=%v", pending, err)
	}

	// The old session's acknowledgement matches no owned row and cannot reset
	// (the count is already zero; it must also not be able to re-trigger
	// anything once the count advances again).
	setSubscriptionAcceptedCount(t, server, subscriptions[0].ID, 2)
	if recorder := postPushActivity(t, server, cookieA, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("old session activity = %d", recorder.Code)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 2 {
		t.Fatalf("old session reset the reassociated count to %d", count)
	}
	// The owning session can reset.
	if recorder := postPushActivity(t, server, cookieB, endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("owning session activity = %d", recorder.Code)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 0 {
		t.Fatalf("owning session did not reset the count, count=%d", count)
	}
}

func TestSameOwnerPutDoesNotResetCount(t *testing.T) {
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
	setSubscriptionAcceptedCount(t, server, subscriptions[0].ID, 2)
	id := insertOutboxEntry(t, server, subscriptions[0], user)

	// An ordinary same-identity PUT is an upsert, not an activity
	// acknowledgement (ADR-0040): it must neither reset the count nor cancel
	// the pending work.
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, request); err != nil {
		t.Fatal(err)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 2 {
		t.Fatalf("same-owner PUT reset the count to %d", count)
	}
	var pending int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&pending); err != nil || pending != 1 {
		t.Fatalf("same-owner PUT cancelled pending work, count=%d err=%v", pending, err)
	}
	// A keys change is a genuine reassociation and resets the counter.
	changed := validPushSubscriptionRequest()
	changed.Endpoint = endpoint
	changed.Keys.P256DH = strings.Repeat("A", len(changed.Keys.P256DH))
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, changed); err != nil {
		t.Fatal(err)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptions[0].ID); count != 0 {
		t.Fatalf("keys reassociation did not reset the count, count=%d", count)
	}
}

func TestPushUnopenedCutoffCounting(t *testing.T) {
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

	// The first three accepted deliveries each advance the count once.
	for i := 1; i <= 3; i++ {
		watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, fmt.Sprintf("ses_cutoff_%d", i), true)
		if _, err := server.completeWatchAndNotify(watch, "test-cutoff"); err != nil {
			t.Fatalf("complete %d: %v", i, err)
		}
		server.pushDispatcher.dispatchOnce()
		if count := subscriptionAcceptedCount(t, server, subscription.ID); count != i {
			t.Fatalf("count after %d accepted deliveries = %d", i, count)
		}
	}
	if sends != 3 {
		t.Fatalf("sender called %d times, want 3", sends)
	}

	// The fourth completion is still recorded in the durable Cloud notification
	// history but creates no pending outbox row for the suppressed
	// subscription, so the sender is never invoked again.
	watch4 := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_cutoff_4", true)
	if _, err := server.completeWatchAndNotify(watch4, "test-cutoff"); err != nil {
		t.Fatalf("complete 4: %v", err)
	}
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch4.ID); count != 1 {
		t.Fatalf("suppressed completion created %d notifications", count)
	}
	if count := watchOutboxCount(t, server, user.ID, watch4.ID); count != 0 {
		t.Fatalf("suppressed completion enqueued %d outbox rows", count)
	}
	server.pushDispatcher.dispatchOnce()
	if sends != 3 {
		t.Fatalf("suppressed completion reached the sender: %d sends", sends)
	}
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 3 {
		t.Fatalf("count after suppressed completion = %d", count)
	}
}

func TestPreSendRevalidationSkipsSuppressedSubscription(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/presend")
	setSubscriptionAcceptedCount(t, server, subscription.ID, 3)
	// A pending row enqueued while the subscription was still under the
	// threshold (or that survived a race) must be skipped at pre-send
	// revalidation and removed without invoking the sender.
	id := insertOutboxEntry(t, server, subscription, user)

	var sent bool
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sent = true
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sent {
		t.Fatal("dispatcher delivered for a suppressed subscription")
	}
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("suppressed pending row survived pre-send revalidation, count=%d err=%v", count, err)
	}
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 3 {
		t.Fatalf("pre-send skip changed the count to %d", count)
	}
}

func TestThirdSuccessDeletesOtherPendingRows(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/third")
	setSubscriptionAcceptedCount(t, server, subscription.ID, 2)
	id1 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_third_1")
	id2 := insertOutboxEntryForNotification(t, server, subscription, user, "notif_third_2")

	var sends int
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sends++
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()

	if sends != 1 {
		t.Fatalf("third success sent %d times, want 1", sends)
	}
	if state := outboxState(t, server, id1); state != string(pushOutboxDelivered) {
		t.Fatalf("third success row state = %s", state)
	}
	var remaining int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id2).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("other pending row survived the third success, count=%d err=%v", remaining, err)
	}
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 3 {
		t.Fatalf("count after third success = %d", count)
	}
}

func TestPushFailureDoesNotIncrementCount(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)

	retrySub := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/retry-count")
	insertOutboxEntry(t, server, retrySub, user)
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		return http.StatusServiceUnavailable, nil
	})
	server.pushDispatcher.dispatchOnce()
	if count := subscriptionAcceptedCount(t, server, retrySub.ID); count != 0 {
		t.Fatalf("retry incremented the count to %d", count)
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
	if count := subscriptionAcceptedCount(t, server, permSub.ID); count != 0 {
		t.Fatalf("permanent failure incremented the count to %d", count)
	}
}

func TestNontraditionalTwoXXCountsAcceptedOnce(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/226")
	id := insertOutboxEntry(t, server, subscription, user)

	// 226 IM Used is a 2xx that is not among the well-known success codes; it
	// must be classified as accepted (ADR-0040) and advance the
	// accepted-since-activity count exactly once through delivery.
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
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 1 {
		t.Fatalf("nontraditional 2xx did not increment the count, count=%d", count)
	}
	if history := deliveryHistoryCount(t, server, id); history != 1 {
		t.Fatalf("nontraditional 2xx recorded %d delivery history rows", history)
	}
}

func TestDuplicateAcceptedDeliveryCountsOnce(t *testing.T) {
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
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 1 {
		t.Fatalf("count after first acceptance = %d", count)
	}
	if history := deliveryHistoryCount(t, server, id); history != 1 {
		t.Fatalf("delivery history after first acceptance = %d", history)
	}

	// A retried or duplicated processing of the same accepted row (for example
	// a crash after the push service accepted but before the transition was
	// committed) must not count again: only the atomic pending-to-delivered
	// transition advances the count.
	entry := pushOutboxEntry{ID: id, SubscriptionID: subscription.ID, UserID: user.ID, AuthSessionID: subscription.AuthSessionID, AttemptCount: 1}
	server.pushDispatcher.recordOutcome(entry, http.StatusCreated, nil)
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 1 {
		t.Fatalf("duplicate acceptance incremented the count to %d", count)
	}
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

	suppressed := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/independent-a")
	setSubscriptionAcceptedCount(t, server, suppressed.ID, 3)
	active := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/independent-b")

	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_independent", true)
	if _, err := server.completeWatchAndNotify(watch, "test-independent"); err != nil {
		t.Fatalf("complete watch: %v", err)
	}
	if count := watchNotificationCount(t, server, user.ID, "task:"+watch.ID); count != 1 {
		t.Fatalf("completion created %d notifications", count)
	}
	// Only the under-threshold subscription enqueues a row.
	var outboxForSuppressed, outboxForActive int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE subscription_id = ?", suppressed.ID).Scan(&outboxForSuppressed); err != nil || outboxForSuppressed != 0 {
		t.Fatalf("suppressed subscription enqueued %d rows err=%v", outboxForSuppressed, err)
	}
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE subscription_id = ?", active.ID).Scan(&outboxForActive); err != nil || outboxForActive != 1 {
		t.Fatalf("active subscription enqueued %d rows err=%v", outboxForActive, err)
	}

	var sends int
	var sentSub string
	server.pushDispatcher.sender = pushSenderFunc(func(ctx context.Context, sub pushSubscription, entry pushOutboxEntry) (int, error) {
		sends++
		sentSub = sub.ID
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sends != 1 || sentSub != active.ID {
		t.Fatalf("dispatcher sent %d times for %s, want 1 for %s", sends, sentSub, active.ID)
	}
	if count := subscriptionAcceptedCount(t, server, active.ID); count != 1 {
		t.Fatalf("active subscription count = %d", count)
	}
	if count := subscriptionAcceptedCount(t, server, suppressed.ID); count != 3 {
		t.Fatalf("suppressed subscription count changed to %d", count)
	}
}

func TestPushActivityResumesOnlyFuturePushes(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/resume")

	setSubscriptionAcceptedCount(t, server, subscription.ID, 3)
	staleID := insertOutboxEntry(t, server, subscription, user)
	var sends int
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sends++
		return http.StatusCreated, nil
	})
	// While suppressed, the surviving pending row is skipped and removed.
	server.pushDispatcher.dispatchOnce()
	if sends != 0 {
		t.Fatalf("suppressed dispatch sent %d times", sends)
	}
	var stale int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", staleID).Scan(&stale); err != nil || stale != 0 {
		t.Fatalf("suppressed pending row survived, count=%d err=%v", stale, err)
	}

	// Foreground activity resets the count.
	if recorder := postPushActivity(t, server, cookie, subscription.Endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 0 {
		t.Fatalf("activity did not reset the count, count=%d", count)
	}

	// A future completion enqueues and delivers normally.
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_resume", true)
	if _, err := server.completeWatchAndNotify(watch, "test-resume"); err != nil {
		t.Fatalf("complete watch: %v", err)
	}
	if count := watchOutboxCount(t, server, user.ID, watch.ID); count != 1 {
		t.Fatalf("post-activity completion enqueued %d rows", count)
	}
	server.pushDispatcher.dispatchOnce()
	if sends != 1 {
		t.Fatalf("post-activity dispatch sent %d times", sends)
	}
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 1 {
		t.Fatalf("post-activity count = %d", count)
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
	setSubscriptionAcceptedCount(t, server, subscription.ID, 3)
	insertOutboxEntry(t, server, subscription, user)

	// Hold the per-subscription delivery lock to simulate an in-flight send; the
	// activity acknowledgement for the same subscription must block until
	// release (ADR-0040 serializes activity and send via the delivery lock).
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
	if count := subscriptionAcceptedCount(t, server, subscription.ID); count != 0 {
		t.Fatalf("activity did not reset the count after serialization, count=%d", count)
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
	setSubscriptionAcceptedCount(t, server, subscriptionA.ID, 3)
	setSubscriptionAcceptedCount(t, server, subscriptionB.ID, 1)

	if recorder := postPushActivity(t, server, cookie, subscriptionA.Endpoint); recorder.Code != http.StatusNoContent {
		t.Fatalf("activity status = %d", recorder.Code)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptionA.ID); count != 0 {
		t.Fatalf("owning activity did not reset A, count=%d", count)
	}
	if count := subscriptionAcceptedCount(t, server, subscriptionB.ID); count != 1 {
		t.Fatalf("activity for A affected B, count=%d", count)
	}
}
