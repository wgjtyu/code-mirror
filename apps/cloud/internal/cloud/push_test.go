package cloud

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

func vapidConfig(t *testing.T) Config {
	t.Helper()
	privateKey, publicKey, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatalf("generate vapid keys: %v", err)
	}
	return Config{
		Username:        "admin",
		Password:        "secret",
		VAPIDPublicKey:  publicKey,
		VAPIDPrivateKey: privateKey,
		VAPIDSubject:    "mailto:admin@example.com",
	}
}

func validPushSubscriptionRequest() pushSubscriptionRequest {
	return pushSubscriptionRequest{
		Endpoint: "https://push.example.com/sub/abc123",
		Keys:     pushSubscriptionKeys{P256DH: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", Auth: "btD38rrKIK2v3JXLnjGxvA"},
	}
}

func pushConfigServer(t *testing.T, withVAPID bool) (*Server, *http.Cookie) {
	t.Helper()
	config := Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")}
	if withVAPID {
		config = vapidConfig(t)
		config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	}
	server := NewServer(config)
	cookie := login(t, server)
	return server, cookie
}

func TestPushConfigAPI(t *testing.T) {
	server, cookie := pushConfigServer(t, false)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/push/config", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("config status = %d", recorder.Code)
	}
	var body pushConfigResponse
	if err := json.NewDecoder(recorder.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.Enabled {
		t.Fatal("expected disabled push config without VAPID keys")
	}

	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/push/config", nil)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("config without auth = %d", recorder.Code)
	}

	enabled, cookie := pushConfigServer(t, true)
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/push/config", nil)
	request.AddCookie(cookie)
	enabled.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("enabled config status = %d", recorder.Code)
	}
	if err := json.NewDecoder(recorder.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if !body.Enabled || body.ApplicationServerKey == "" {
		t.Fatalf("expected enabled config with application server key, got %#v", body)
	}
}

func TestPushSubscriptionAPIValidation(t *testing.T) {
	server, cookie := pushConfigServer(t, false)
	user := currentUser(t, server, cookie)
	putSubscription := func(body string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPut, "/api/push/subscriptions", strings.NewReader(body))
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		return recorder
	}
	// Web Push disabled server rejects subscription creation.
	if recorder := putSubscription(`{"endpoint":"https://push.example.com/sub/abc123","keys":{"p256dh":"` + validPushSubscriptionRequest().Keys.P256DH + `","auth":"` + validPushSubscriptionRequest().Keys.Auth + `"}}`); recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled subscription status = %d", recorder.Code)
	}
	// Invalid payloads are rejected by an enabled server.
	enabled, _ := pushConfigServer(t, true)
	enabledUser := currentUser(t, enabled, login(t, enabled))
	for name, body := range map[string]string{
		"missing endpoint":    `{"keys":{"p256dh":"aGVsbG8","auth":"aGVsbG8"}}`,
		"http endpoint":       `{"endpoint":"http://push.example.com/x","keys":{"p256dh":"aGVsbG8","auth":"aGVsbG8"}}`,
		"missing keys":        `{"endpoint":"https://push.example.com/x"}`,
		"invalid p256dh":      `{"endpoint":"https://push.example.com/x","keys":{"p256dh":"!!!","auth":"aGVsbG8"}}`,
		"non-negative expiry": `{"endpoint":"https://push.example.com/x","expirationTime":-1,"keys":{"p256dh":"aGVsbG8","auth":"aGVsbG8"}}`,
	} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPut, "/api/push/subscriptions", strings.NewReader(body))
		request.AddCookie(login(t, enabled))
		enabled.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("%s status = %d", name, recorder.Code)
		}
	}
	if count, err := enabled.countWebPushSubscriptions(enabledUser.ID); err != nil || count != 0 {
		t.Fatalf("no subscriptions should exist, count=%d err=%v", count, err)
	}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/api/push/subscriptions", strings.NewReader("{}"))
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("subscription without auth = %d", recorder.Code)
	}
	if count, err := server.countWebPushSubscriptions(user.ID); err != nil || count != 0 {
		t.Fatalf("no subscriptions should exist, count=%d err=%v", count, err)
	}
}

func TestPushSubscriptionAPICrudAndSessionCleanup(t *testing.T) {
	server, cookie := pushConfigServer(t, true)
	user := currentUser(t, server, cookie)
	body, _ := json.Marshal(validPushSubscriptionRequest())

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/api/push/subscriptions", strings.NewReader(string(body)))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("put status = %d: %s", recorder.Code, recorder.Body.String())
	}
	count, err := server.countWebPushSubscriptions(user.ID)
	if err != nil || count != 1 {
		t.Fatalf("expected one subscription, count=%d err=%v", count, err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 {
		t.Fatalf("list subscriptions = %d err=%v", len(subscriptions), err)
	}
	if subscriptions[0].AuthSessionID != cookie.Value || subscriptions[0].EndpointPrefix == "" || subscriptions[0].EndpointPrefix == subscriptions[0].Endpoint {
		t.Fatalf("unexpected subscription %#v", subscriptions[0])
	}

	// Re-put is an upsert keyed by endpoint, not a duplicate.
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodPut, "/api/push/subscriptions", strings.NewReader(string(body)))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("re-put status = %d", recorder.Code)
	}
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 1 {
		t.Fatalf("re-put created duplicate, count=%d", count)
	}

	// Deleting the auth session removes its subscriptions and pending outbox.
	outboxToken, _ := randomToken()
	if _, err := server.pushDB.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, 'notif_1', ?, ?, 'watch_1', ?, 'ep', 'topic', '{}', 300, 0, ?, 'pending', ?, ?)`,
		"pushout_"+outboxToken[:16], user.ID, subscriptions[0].ID, cookie.Value, time.Now().UTC().Format(time.RFC3339Nano), time.Now().UTC().Format(time.RFC3339Nano), time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed outbox: %v", err)
	}
	if !server.auth.deleteAuthSessionAndPush(cookie.Value) {
		t.Fatal("expected session to be deleted")
	}
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("session deletion left subscription, count=%d", count)
	}
	var outboxCount int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE auth_session_token = ?", cookie.Value).Scan(&outboxCount); err != nil || outboxCount != 0 {
		t.Fatalf("session deletion left outbox rows, count=%d err=%v", outboxCount, err)
	}

	// Delete endpoint removes the subscription (fresh session after logout).
	cookie = login(t, server)
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodPut, "/api/push/subscriptions", strings.NewReader(string(body)))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("re-create after logout status = %d", recorder.Code)
	}
	deleteBody, _ := json.Marshal(pushSubscriptionDeleteRequest{Endpoint: validPushSubscriptionRequest().Endpoint})
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodDelete, "/api/push/subscriptions", strings.NewReader(string(deleteBody)))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete status = %d", recorder.Code)
	}
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("delete left subscription, count=%d", count)
	}
}

func TestPushEndpointAndTopicHelpers(t *testing.T) {
	if !pushIsHTTPSEndpointStrict("https://push.example.com/sub/1") {
		t.Fatal("valid endpoint rejected")
	}
	for _, bad := range []string{"http://push.example.com/x", "https://", "https://user@host/x", "https://host with space/x", ""} {
		if pushIsHTTPSEndpointStrict(bad) {
			t.Fatalf("invalid endpoint accepted: %q", bad)
		}
	}
	topic := pushTopicFromSourceKey("task:watch_1")
	if len(topic) > pushTopicMaxLength || topic == "" {
		t.Fatalf("unexpected topic %q", topic)
	}
	if pushTopicFromSourceKey("task:watch_1") == pushTopicFromSourceKey("task:watch_2") {
		t.Fatal("topics should differ for different source keys")
	}
	if len(pushEndpointPrefix("https://push.example.com/sub/abc123")) != pushEndpointPrefixLength+len("…") {
		t.Fatalf("unexpected endpoint prefix %q", pushEndpointPrefix("https://push.example.com/sub/abc123"))
	}
}

func TestClassifyPushOutcome(t *testing.T) {
	tests := []struct {
		name   string
		status int
		want   pushOutcome
		retry  bool
	}{
		{"200 OK", http.StatusOK, pushOutcomeSuccess, false},
		{"201 Created", http.StatusCreated, pushOutcomeSuccess, false},
		{"202 Accepted", http.StatusAccepted, pushOutcomeSuccess, false},
		{"204 No Content", http.StatusNoContent, pushOutcomeSuccess, false},
		{"203 Non-Authoritative Information", http.StatusNonAuthoritativeInfo, pushOutcomeSuccess, false},
		{"205 Reset Content", http.StatusResetContent, pushOutcomeSuccess, false},
		{"206 Partial Content", http.StatusPartialContent, pushOutcomeSuccess, false},
		{"207 Multi-Status", http.StatusMultiStatus, pushOutcomeSuccess, false},
		{"208 Already Reported", http.StatusAlreadyReported, pushOutcomeSuccess, false},
		{"226 IM Used", http.StatusIMUsed, pushOutcomeSuccess, false},
		{"199 boundary below 2xx", 199, pushOutcomeRetry, true},
		{"300 boundary at 3xx", http.StatusMultipleChoices, pushOutcomeRetry, true},
		{"404 Not Found", http.StatusNotFound, pushOutcomeInvalidSubscription, false},
		{"410 Gone", http.StatusGone, pushOutcomeInvalidSubscription, false},
		{"408 Request Timeout", http.StatusRequestTimeout, pushOutcomeRetry, true},
		{"429 Too Many Requests", http.StatusTooManyRequests, pushOutcomeRetry, true},
		{"500 Internal Server Error", http.StatusInternalServerError, pushOutcomeRetry, true},
		{"502 Bad Gateway", http.StatusBadGateway, pushOutcomeRetry, true},
		{"400 Bad Request", http.StatusBadRequest, pushOutcomePermanent, false},
		{"403 Forbidden", http.StatusForbidden, pushOutcomePermanent, false},
		{"406 Not Acceptable", http.StatusNotAcceptable, pushOutcomePermanent, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			outcome, retry := classifyPushOutcome(tc.status, nil)
			if outcome != tc.want || retry != tc.retry {
				t.Fatalf("status %d = %s retry=%v, want %s retry=%v", tc.status, outcome, retry, tc.want, tc.retry)
			}
		})
	}
	if outcome, _ := classifyPushOutcome(http.StatusOK, errors.New("network error")); outcome != pushOutcomeRetry {
		t.Fatalf("send error should retry, got %s", outcome)
	}
	if computePushBackoff(1) != 500*time.Millisecond {
		t.Fatalf("backoff(1) = %v", computePushBackoff(1))
	}
	if computePushBackoff(2) != time.Second {
		t.Fatalf("backoff(2) = %v", computePushBackoff(2))
	}
	if computePushBackoff(0) != 500*time.Millisecond {
		t.Fatalf("backoff(0) = %v", computePushBackoff(0))
	}
}

func seedDispatchedSubscription(t *testing.T, server *Server, user User, sessionToken string, endpoint string) pushSubscription {
	t.Helper()
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	if err := server.upsertWebPushSubscription(user.ID, sessionToken, request); err != nil {
		t.Fatalf("upsert subscription: %v", err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) == 0 {
		t.Fatalf("seed subscription: %d err=%v", len(subscriptions), err)
	}
	return subscriptions[len(subscriptions)-1]
}

func insertOutboxEntry(t *testing.T, server *Server, subscription pushSubscription, user User) string {
	t.Helper()
	return insertKindOutboxEntry(t, server, subscription, user, pushOutboxKindIdle)
}

// insertKindOutboxEntry inserts a pending outbox row with an explicit kind so
// tests can exercise both push classes with one helper.
func insertKindOutboxEntry(t *testing.T, server *Server, subscription pushSubscription, user User, kind string) string {
	t.Helper()
	token, err := randomToken()
	if err != nil {
		t.Fatal(err)
	}
	id := "pushout_" + token[:16]
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = server.pushDB.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, kind, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, 'notif_1', ?, ?, 'watch_1', ?, 'ep', 'topic', ?, '{}', 300, 0, ?, 'pending', ?, ?)`,
		id, user.ID, subscription.ID, subscription.AuthSessionID, kind, now, now, now)
	if err != nil {
		t.Fatalf("insert outbox: %v", err)
	}
	return id
}

func outboxState(t *testing.T, server *Server, id string) string {
	t.Helper()
	state, _ := outboxAttempts(t, server, id)
	return state
}

func outboxAttempts(t *testing.T, server *Server, id string) (string, int) {
	t.Helper()
	var state string
	var attempts int
	if err := server.pushDB.QueryRow("SELECT state, attempt_count FROM push_outbox WHERE id = ?", id).Scan(&state, &attempts); err != nil {
		t.Fatalf("read outbox: %v", err)
	}
	return state, attempts
}

// stopDispatcherForTest stops the background dispatcher loop so tests that drive
// dispatchOnce manually are deterministic: the 2s background ticker would
// otherwise race the test's own deliveries and consume outbox rows with a
// sender from a different subtest.
func stopDispatcherForTest(t *testing.T, server *Server) {
	t.Helper()
	if server == nil || server.pushDispatcher == nil {
		return
	}
	server.pushDispatcher.stopDispatcher()
}

func TestPushDispatcherDeliveryOutcomes(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	if !server.pushDispatcher.enabled {
		t.Fatal("dispatcher should be enabled with VAPID keys")
	}

	t.Run("success marks delivered", func(t *testing.T) {
		subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/success")
		id := insertOutboxEntry(t, server, subscription, user)
		server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
			return http.StatusCreated, nil
		})
		server.pushDispatcher.dispatchOnce()
		state, attempts := outboxAttempts(t, server, id)
		if state != string(pushOutboxDelivered) || attempts != 1 {
			t.Fatalf("delivered state=%s attempts=%d", state, attempts)
		}
	})

	t.Run("transient failure schedules retry", func(t *testing.T) {
		subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/retry")
		id := insertOutboxEntry(t, server, subscription, user)
		server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
			return http.StatusServiceUnavailable, nil
		})
		server.pushDispatcher.dispatchOnce()
		var nextAttempt string
		if err := server.pushDB.QueryRow("SELECT next_attempt_at FROM push_outbox WHERE id = ?", id).Scan(&nextAttempt); err != nil {
			t.Fatal(err)
		}
		next, _ := time.Parse(time.RFC3339Nano, nextAttempt)
		if !next.After(time.Now().Add(200 * time.Millisecond)) {
			t.Fatalf("retry scheduled too soon: %v", next)
		}
		state, attempts := outboxAttempts(t, server, id)
		if state != string(pushOutboxPending) || attempts != 1 {
			t.Fatalf("retry state=%s attempts=%d", state, attempts)
		}
	})

	t.Run("permanent failure terminates", func(t *testing.T) {
		subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/permanent")
		id := insertOutboxEntry(t, server, subscription, user)
		server.pushDispatcher.maxAttempts = 1
		server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
			return http.StatusBadRequest, nil
		})
		server.pushDispatcher.dispatchOnce()
		state, attempts := outboxAttempts(t, server, id)
		if state != string(pushOutboxPermanentFailure) || attempts != 1 {
			t.Fatalf("permanent state=%s attempts=%d", state, attempts)
		}
	})

	t.Run("invalid subscription removes endpoint", func(t *testing.T) {
		subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/invalid")
		id := insertOutboxEntry(t, server, subscription, user)
		server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
			return http.StatusGone, nil
		})
		server.pushDispatcher.dispatchOnce()
		var count int
		if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM web_push_subscriptions WHERE id = ?", subscription.ID).Scan(&count); err != nil || count != 0 {
			t.Fatalf("invalid subscription not removed, count=%d err=%v", count, err)
		}
		var outbox int
		if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&outbox); err != nil || outbox != 0 {
			t.Fatalf("invalid subscription outbox not removed, count=%d err=%v", outbox, err)
		}
	})

	t.Run("retry exhaustion terminates", func(t *testing.T) {
		subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/exhaust")
		id := insertOutboxEntry(t, server, subscription, user)
		server.pushDispatcher.maxAttempts = 1
		server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
			return http.StatusInternalServerError, nil
		})
		server.pushDispatcher.dispatchOnce()
		state, attempts := outboxAttempts(t, server, id)
		if state != string(pushOutboxPermanentFailure) || attempts != 1 {
			t.Fatalf("exhausted state=%s attempts=%d", state, attempts)
		}
	})

	t.Run("expired or mismatched session is skipped", func(t *testing.T) {
		subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/stale")
		id := insertOutboxEntry(t, server, subscription, user)
		if _, err := server.pushDB.Exec("DELETE FROM auth_sessions WHERE token = ?", subscription.AuthSessionID); err != nil {
			t.Fatal(err)
		}
		var sent bool
		server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
			sent = true
			return http.StatusCreated, nil
		})
		server.pushDispatcher.dispatchOnce()
		if sent {
			t.Fatal("dispatcher delivered for an expired auth session")
		}
		state, _ := outboxAttempts(t, server, id)
		if state != string(pushOutboxPending) {
			t.Fatalf("stale outbox changed state to %s", state)
		}
	})
}

func TestPushVAPIDValidation(t *testing.T) {
	privateKey, publicKey, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	config := Config{Username: "admin", Password: "secret", VAPIDPublicKey: publicKey, VAPIDPrivateKey: privateKey, VAPIDSubject: "https://example.com"}
	if err := config.Validate(); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	config.VAPIDSubject = "bogus"
	if err := config.Validate(); err == nil {
		t.Fatal("invalid subject accepted")
	}
	config.VAPIDSubject = "mailto:admin@example.com"
	config.VAPIDPublicKey = base64.RawURLEncoding.EncodeToString([]byte("short"))
	if err := config.Validate(); err == nil {
		t.Fatal("invalid public key accepted")
	}
	config.VAPIDPublicKey = publicKey
	config.VAPIDPrivateKey = ""
	if err := config.Validate(); err == nil {
		t.Fatal("partially configured VAPID accepted")
	}
}

func TestVAPIDSubjectNormalization(t *testing.T) {
	privateKey, publicKey, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	for _, subject := range []string{"admin@example.com", "mailto:admin@example.com", "https://example.com"} {
		config := Config{Username: "admin", Password: "secret", VAPIDPublicKey: publicKey, VAPIDPrivateKey: privateKey, VAPIDSubject: subject}
		if err := config.Validate(); err != nil {
			t.Fatalf("subject %q rejected: %v", subject, err)
		}
	}
	for _, subject := range []string{
		"mailto:admin@example.com",
		"admin@example.com",
	} {
		normalized, err := normalizeVAPIDSubject(subject)
		if err != nil {
			t.Fatalf("normalize %q: %v", subject, err)
		}
		if normalized != "admin@example.com" {
			t.Fatalf("normalized %q = %q", subject, normalized)
		}
	}
	// The dependency would emit a doubled mailto:mailto: sub claim for these.
	for _, subject := range []string{
		"mailto:mailto:admin@example.com",
		"mailto:",
		"mailto:not-an-address",
		"not an email",
		"ftp://example.com",
		"https://",
		"",
	} {
		if _, err := normalizeVAPIDSubject(subject); err == nil {
			t.Fatalf("invalid subject accepted: %q", subject)
		}
	}
}

func TestVAPIDKeyPairValidation(t *testing.T) {
	privateKey, publicKey, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	otherPrivate, _, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	mismatched := Config{Username: "admin", Password: "secret", VAPIDPublicKey: publicKey, VAPIDPrivateKey: otherPrivate, VAPIDSubject: "mailto:admin@example.com"}
	if err := mismatched.Validate(); err == nil {
		t.Fatal("mismatched key pair accepted")
	}
	zeroScalar := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	badScalar := Config{Username: "admin", Password: "secret", VAPIDPublicKey: publicKey, VAPIDPrivateKey: zeroScalar, VAPIDSubject: "mailto:admin@example.com"}
	if err := badScalar.Validate(); err == nil {
		t.Fatal("zero private scalar accepted")
	}
	notOnCurve := base64.RawURLEncoding.EncodeToString(append([]byte{0x04}, make([]byte, 64)...))
	badPoint := Config{Username: "admin", Password: "secret", VAPIDPublicKey: notOnCurve, VAPIDPrivateKey: privateKey, VAPIDSubject: "mailto:admin@example.com"}
	if err := badPoint.Validate(); err == nil {
		t.Fatal("public point off the P-256 curve accepted")
	}
	// Standard base64 input is canonicalized to base64url.
	stdPublic := base64.StdEncoding.EncodeToString(mustDecodeVAPIDKey(t, publicKey))
	stdPrivate := base64.StdEncoding.EncodeToString(mustDecodeVAPIDKey(t, privateKey))
	canonical := Config{Username: "admin", Password: "secret", VAPIDPublicKey: stdPublic, VAPIDPrivateKey: stdPrivate, VAPIDSubject: "mailto:admin@example.com"}
	if err := canonical.Validate(); err != nil {
		t.Fatalf("standard base64 keys rejected: %v", err)
	}
	if got := canonical.NormalizedVAPIDPublicKey(); got != publicKey {
		t.Fatalf("canonical public key = %q, want %q", got, publicKey)
	}
}

func mustDecodeVAPIDKey(t *testing.T, value string) []byte {
	t.Helper()
	raw, err := decodeVAPIDKey(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

type capturePushClient struct {
	mu      sync.Mutex
	request *http.Request
}

func (c *capturePushClient) Do(req *http.Request) (*http.Response, error) {
	c.mu.Lock()
	c.request = req.Clone(req.Context())
	c.mu.Unlock()
	return &http.Response{StatusCode: http.StatusCreated, Status: "201 Created", Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}, nil
}

func (c *capturePushClient) captured() *http.Request {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.request
}

func decodeJWTClaims(t *testing.T, token string) map[string]any {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("malformed jwt: %q", token)
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("decode jwt payload: %v", err)
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil {
		t.Fatalf("unmarshal jwt payload: %v", err)
	}
	return claims
}

// TestWebPushRequestConstruction builds a real encrypted Web Push request
// through the webpush-go dependency and asserts the VAPID sub claim never
// becomes a doubled mailto:mailto: value, the VAPID key matches the config,
// and the request is encrypted and targeted at the subscription endpoint.
func TestWebPushRequestConstruction(t *testing.T) {
	privateKey, publicKey, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	config := Config{
		Username:        "admin",
		Password:        "secret",
		VAPIDPublicKey:  publicKey,
		VAPIDPrivateKey: privateKey,
		VAPIDSubject:    "mailto:admin@example.com",
	}
	if err := config.Validate(); err != nil {
		t.Fatalf("config validate: %v", err)
	}
	captured := &capturePushClient{}
	endpoint := "https://push.example.com/sub/abc123"
	response, err := webpush.SendNotificationWithContext(context.Background(),
		[]byte(`{"v":1,"title":"Session ses_1 is idle"}`),
		&webpush.Subscription{
			Endpoint: endpoint,
			Keys:     webpush.Keys{P256dh: validPushSubscriptionRequest().Keys.P256DH, Auth: validPushSubscriptionRequest().Keys.Auth},
		},
		&webpush.Options{
			Subscriber:      config.NormalizedVAPIDSubject(),
			TTL:             300,
			Topic:           "topic-abc",
			HTTPClient:      captured,
			VAPIDPublicKey:  config.NormalizedVAPIDPublicKey(),
			VAPIDPrivateKey: mustCanonicalVAPIDKey(t, privateKey),
		})
	if err != nil {
		t.Fatalf("send: %v", err)
	}
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("status = %d", response.StatusCode)
	}
	request := captured.captured()
	if request == nil {
		t.Fatal("no request captured")
	}
	if request.URL.String() != endpoint {
		t.Fatalf("request url = %s", request.URL.String())
	}
	if request.Header.Get("Content-Encoding") != "aes128gcm" {
		t.Fatalf("content-encoding = %q", request.Header.Get("Content-Encoding"))
	}
	if request.Header.Get("TTL") != "300" {
		t.Fatalf("ttl = %q", request.Header.Get("TTL"))
	}
	if request.Header.Get("Topic") != "topic-abc" {
		t.Fatalf("topic = %q", request.Header.Get("Topic"))
	}
	if request.Body == nil {
		t.Fatal("encrypted payload body missing")
	}
	authorization := request.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, "vapid t=") {
		t.Fatalf("authorization = %q", authorization)
	}
	parts := strings.Split(authorization, ", ")
	if len(parts) != 2 || !strings.HasPrefix(parts[1], "k=") {
		t.Fatalf("authorization parts = %#v", parts)
	}
	claims := decodeJWTClaims(t, strings.TrimPrefix(parts[0], "vapid t="))
	if claims["sub"] != "mailto:admin@example.com" {
		t.Fatalf("sub claim = %v (a mailto:mailto: double prefix would appear here)", claims["sub"])
	}
	if claims["aud"] != "https://push.example.com" {
		t.Fatalf("aud claim = %v", claims["aud"])
	}
	if got := strings.TrimPrefix(parts[1], "k="); got != config.NormalizedVAPIDPublicKey() {
		t.Fatalf("vapid key mismatch: %s != %s", got, config.NormalizedVAPIDPublicKey())
	}
}

func mustCanonicalVAPIDKey(t *testing.T, value string) string {
	t.Helper()
	canonical, err := canonicalVAPIDKey(value)
	if err != nil {
		t.Fatal(err)
	}
	return canonical
}

func TestParsePushEndpointRejectsNonPublicDestinations(t *testing.T) {
	for _, endpoint := range []string{
		"https://push.example.com/sub/1",
		"https://push.example.com:443/sub/1",
		"https://fcm.googleapis.com/fcm/send/abc",
		"https://updates.push.services.mozilla.com/wpush/v2/abc",
	} {
		if _, err := parsePushEndpoint(endpoint); err != nil {
			t.Fatalf("valid endpoint rejected %q: %v", endpoint, err)
		}
	}
	for _, endpoint := range []string{
		"http://push.example.com/x",
		"https://user@push.example.com/x",
		"https://push.example.com/x#frag",
		"https://push.example.com:99999/x",
		"https://push.example.com:abc/x",
		"https://push.example.com:0/x",
		"https://push.example.com:-1/x",
		"https:///no-host",
		"https://127.0.0.1/x",
		"https://10.0.0.1/x",
		"https://172.16.0.1/x",
		"https://192.168.1.1/x",
		"https://169.254.169.254/latest/meta-data",
		"https://100.64.0.1/x",
		"https://0.0.0.0/x",
		"https://240.0.0.1/x",
		"https://255.255.255.255/x",
		"https://192.0.2.1/x",
		"https://198.51.100.1/x",
		"https://203.0.113.1/x",
		"https://[::1]/x",
		"https://[fe80::1]/x",
		"https://[ff02::1]/x",
		"https://[::]/x",
		"https://[2001:db8::1]/x",
		"https://[2001::1]/x",
		"https://[fec0::1]/x",
		"https://[64:ff9b::7f00:1]/x",
	} {
		if _, err := parsePushEndpoint(endpoint); err == nil {
			t.Fatalf("unsafe endpoint accepted: %q", endpoint)
		}
	}
}

func TestPushSafeDestinationIP(t *testing.T) {
	for _, value := range []string{"8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860::8888"} {
		if ip := net.ParseIP(value); !pushSafeDestinationIP(ip) {
			t.Fatalf("public ip rejected: %s", value)
		}
	}
	for _, value := range []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
		"169.254.169.254", "100.64.0.1", "0.0.0.0", "255.255.255.255",
		"240.0.0.1", "224.0.0.1", "::1", "fe80::1", "fc00::1", "ff02::1", "::",
	} {
		if ip := net.ParseIP(value); pushSafeDestinationIP(ip) {
			t.Fatalf("unsafe ip accepted: %s", value)
		}
	}
}

func TestPushSafeDestinationSpecialUseRanges(t *testing.T) {
	// Additional non-global-unicast / reserved ranges that must never be Web
	// Push endpoints: this-network, documentation, benchmarking, 6to4 relay,
	// IETF protocol assignments, IPv4-mapped and NAT64 embeddings of private
	// addresses, discard-only, Teredo/6to4/ORCHID/documentation IPv6, and
	// deprecated site-local.
	for _, value := range []string{
		"0.1.2.3", "100.65.0.1", "100.127.255.255", "192.0.0.1", "192.0.2.1",
		"192.88.99.1", "198.18.0.1", "198.19.255.255", "198.51.100.1",
		"203.0.113.1",
		"::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:192.168.1.1",
		"64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b:1::1", "100::1",
		"2001::1", "2001:2::1", "2001:10::1", "2001:db8::1", "2002::1",
		"3fff::1", "fec0::1",
	} {
		if ip := net.ParseIP(value); pushSafeDestinationIP(ip) {
			t.Fatalf("special-use ip accepted: %s", value)
		}
	}
	// Legitimate public IPv6, including a NAT64 form of a public IPv4, must
	// still be accepted.
	for _, value := range []string{
		"8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111",
		"2001:4860:4860::8888", "2600:1f18:1:0:0:0:0:1", "64:ff9b::808:808",
	} {
		if ip := net.ParseIP(value); !pushSafeDestinationIP(ip) {
			t.Fatalf("public ip rejected: %s", value)
		}
	}
}

func TestPushHTTPClientRedirectPolicy(t *testing.T) {
	client := pushHTTPClient()
	if client == nil || client.CheckRedirect == nil {
		t.Fatal("push http client missing redirect policy")
	}
	if err := client.CheckRedirect(&http.Request{}, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("redirect policy = %v, want ErrUseLastResponse", err)
	}
}

func TestPushDispatcherSkipsStaleOutbox(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/stale")
	id := insertOutboxEntry(t, server, subscription, user)
	entry := pushOutboxEntry{ID: id, SubscriptionID: subscription.ID, UserID: user.ID, AuthSessionID: subscription.AuthSessionID}
	// The session is removed (expiry, logout) before delivery.
	if !server.auth.deleteSessionOnly(subscription.AuthSessionID) {
		t.Fatal("session not deleted")
	}
	// The immediate-before-delivery revalidation must refuse the stale outbox.
	if _, ok := server.loadOutboxSubscription(entry); ok {
		t.Fatal("loadOutboxSubscription accepted an outbox whose session was deleted")
	}
	var sent bool
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sent = true
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sent {
		t.Fatal("dispatcher delivered a stale outbox after session deletion")
	}
	// The bounded retention sweep removes undeliverable pending work.
	server.runPushRetention()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("stale outbox row not cleaned by retention, count=%d err=%v", count, err)
	}
}

func TestPushDispatcherSkipsMismatchedOutboxIdentity(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/mismatch")
	id := insertOutboxEntry(t, server, subscription, user)
	// A reassociation race leaves the outbox naming the previous session.
	if _, err := server.pushDB.Exec("UPDATE push_outbox SET auth_session_token = 'stale-session' WHERE id = ?", id); err != nil {
		t.Fatal(err)
	}
	var sent bool
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sent = true
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sent {
		t.Fatal("dispatcher delivered an outbox whose session no longer matches its subscription")
	}
}

func TestPushSubscriptionReassociationCancelsOutbox(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	endpoint := "https://push.example.com/sub/reassoc"
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, endpoint)
	id := insertOutboxEntry(t, server, subscription, user)
	// The same user re-subscribes the same endpoint from a new session.
	newCookie := login(t, server)
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	if err := server.upsertWebPushSubscription(user.ID, newCookie.Value, request); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("reassociation left pending outbox, count=%d err=%v", count, err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 || subscriptions[0].AuthSessionID != newCookie.Value {
		t.Fatalf("reassociated subscription = %#v err=%v", subscriptions, err)
	}
	var sent bool
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sent = true
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sent {
		t.Fatal("dispatcher delivered cancelled outbox work after reassociation")
	}
}

func TestPushDeliverySerializedWithSessionInvalidation(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/lock")
	insertOutboxEntry(t, server, subscription, user)
	// Hold the per-subscription delivery lock to simulate an in-flight send; the
	// session invalidation for the same subscription must block until release.
	unlock := server.deliveryLocks.lock(subscription.ID)
	done := make(chan bool)
	go func() {
		done <- server.invalidateSessionAndPush(subscription.AuthSessionID)
	}()
	select {
	case <-done:
		t.Fatal("session invalidation completed while the delivery lock was held")
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	if !<-done {
		t.Fatal("session invalidation returned false")
	}
	var sent bool
	server.pushDispatcher.sender = pushSenderFunc(func(context.Context, pushSubscription, pushOutboxEntry) (int, error) {
		sent = true
		return http.StatusCreated, nil
	})
	server.pushDispatcher.dispatchOnce()
	if sent {
		t.Fatal("dispatcher sent after session invalidation completed")
	}
}

func TestLogoutTerminatesWatchesAndPushState(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_logout", true)
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 {
		t.Fatalf("subscriptions = %#v err=%v", subscriptions, err)
	}
	outboxID := insertOutboxEntry(t, server, subscriptions[0], user)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("logout status = %d", recorder.Code)
	}
	if server.auth.valid(cookie.Value) {
		t.Fatal("session still valid after logout")
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); ok {
		t.Fatal("prompt watch survived logout")
	}
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("subscriptions survived logout, count=%d", count)
	}
	var outbox int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", outboxID).Scan(&outbox); err != nil || outbox != 0 {
		t.Fatalf("outbox survived logout, count=%d err=%v", outbox, err)
	}
}

func TestLogoutFailsClosedWhenSessionInvalidationStoreBroken(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	stopDispatcherForTest(t, server)
	server.promptWatchCoordinator.stopCoordinator()
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "macbook")
	watch := insertWatchForTest(t, server, user.ID, cookie.Value, created.Device.ID, "ses_logout_fail", true)
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}

	// Force lock discovery to fail inside the logout handler while the auth
	// store keeps validating the session on the underlying healthy database, so
	// the request passes requireAuth and fails exactly at invalidation.
	broken, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	broken.Close()
	server.pushDB = broken

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("logout status = %d, want 503: %s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "push_state_unavailable") {
		t.Fatalf("logout error body missing push_state_unavailable: %s", recorder.Body.String())
	}
	for _, responseCookie := range recorder.Result().Cookies() {
		if responseCookie.Name == sessionCookieName {
			t.Fatal("logout cleared the session cookie despite a failed invalidation")
		}
	}
	if !server.auth.valid(cookie.Value) {
		t.Fatal("session was invalidated despite a failed logout")
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); !ok {
		t.Fatal("prompt watch was removed despite a failed logout")
	}
}

func TestPasswordChangeInvalidatesAllSessionsAndPushState(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookieA := login(t, server)
	user := currentUser(t, server, cookieA)
	cookieB := login(t, server)
	created := createDeviceForTest(t, server, cookieA, "macbook")
	watch := insertWatchForTest(t, server, user.ID, cookieA.Value, created.Device.ID, "ses_pw", true)
	if err := server.upsertWebPushSubscription(user.ID, cookieA.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/change-password", strings.NewReader(`{"currentPassword":"secret","newPassword":"new-secret"}`))
	request.AddCookie(cookieA)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("change-password status = %d: %s", recorder.Code, recorder.Body.String())
	}
	for name, cookie := range map[string]*http.Cookie{"cookieA": cookieA, "cookieB": cookieB} {
		recorder = httptest.NewRecorder()
		request = httptest.NewRequest(http.MethodGet, "/api/me", nil)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusUnauthorized {
			t.Fatalf("%s after password change = %d, want 401", name, recorder.Code)
		}
	}
	loginWithCredentials(t, server, "admin", "new-secret", http.StatusOK)
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("subscriptions survived password change, count=%d", count)
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); ok {
		t.Fatal("prompt watch survived password change")
	}
}

func TestPushRetentionSweep(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	now := time.Now().UTC()

	// Expired subscription with a pending outbox row.
	expiredRequest := validPushSubscriptionRequest()
	expiredRequest.Endpoint = "https://push.example.com/sub/expired"
	expiredMS := now.Add(-time.Hour).UnixMilli()
	expiredRequest.ExpirationTime = &expiredMS
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, expiredRequest); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) == 0 {
		t.Fatalf("subscriptions = %#v err=%v", subscriptions, err)
	}
	var expiredSub pushSubscription
	for _, sub := range subscriptions {
		if sub.Endpoint == expiredRequest.Endpoint {
			expiredSub = sub
			break
		}
	}
	if expiredSub.ID == "" {
		t.Fatal("expired subscription not found")
	}
	expiredOutboxID := insertOutboxEntry(t, server, expiredSub, user)

	// Terminal outbox row past the retention window with delivery history.
	terminalSub := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/terminal")
	terminalID := insertOutboxEntry(t, server, terminalSub, user)
	if _, err := server.pushDB.Exec("UPDATE push_outbox SET state = ?, updated_at = ? WHERE id = ?", string(pushOutboxDelivered), now.Add(-8*24*time.Hour).Format(time.RFC3339Nano), terminalID); err != nil {
		t.Fatal(err)
	}
	if _, err := server.pushDB.Exec("INSERT INTO push_outbox_deliveries (id, outbox_id, attempt, status_code, success, terminal_kind, created_at) VALUES ('pushdlv_old', ?, 1, 201, 1, 'success', ?)", terminalID, now.Add(-8*24*time.Hour).Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	if _, err := server.pushDB.Exec("INSERT INTO push_outbox_deliveries (id, outbox_id, attempt, status_code, success, terminal_kind, created_at) VALUES ('pushdlv_fresh', ?, 1, 201, 1, 'success', ?)", terminalID, now.Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}

	// Fresh pending outbox must survive.
	freshSub := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/fresh")
	freshID := insertOutboxEntry(t, server, freshSub, user)

	// Expired prompt watch.
	expiredWatch := insertWatchForTest(t, server, user.ID, cookie.Value, "dev_ret", "ses_ret", true)
	if _, err := server.pushDB.Exec("UPDATE prompt_watches SET expires_at = ? WHERE id = ?", now.Add(-time.Hour).Format(time.RFC3339Nano), expiredWatch.ID); err != nil {
		t.Fatal(err)
	}

	// A subscription, watch, and outbox bound to an expired auth session.
	expiredCookie := login(t, server)
	expiredSessionSub := seedDispatchedSubscription(t, server, user, expiredCookie.Value, "https://push.example.com/sub/session-expired")
	expiredSessionOutbox := insertOutboxEntry(t, server, expiredSessionSub, user)
	expiredSessionWatch := insertWatchForTest(t, server, user.ID, expiredCookie.Value, "dev_ret2", "ses_ret2", true)
	if _, err := server.pushDB.Exec("UPDATE auth_sessions SET expires_at = ? WHERE token = ?", now.Add(-time.Hour).Format(time.RFC3339Nano), expiredCookie.Value); err != nil {
		t.Fatal(err)
	}

	server.runPushRetention()

	var expiredSubCount int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM web_push_subscriptions WHERE id = ?", expiredSub.ID).Scan(&expiredSubCount); err != nil || expiredSubCount != 0 {
		t.Fatalf("expired subscription survived retention, count=%d err=%v", expiredSubCount, err)
	}
	var expiredOutboxCount int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", expiredOutboxID).Scan(&expiredOutboxCount); err != nil || expiredOutboxCount != 0 {
		t.Fatalf("expired subscription outbox survived retention, count=%d err=%v", expiredOutboxCount, err)
	}
	var terminalOutbox int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", terminalID).Scan(&terminalOutbox); err != nil || terminalOutbox != 0 {
		t.Fatalf("terminal outbox survived retention, count=%d err=%v", terminalOutbox, err)
	}
	var oldDeliveries, freshDeliveries int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox_deliveries WHERE id = 'pushdlv_old'").Scan(&oldDeliveries); err != nil || oldDeliveries != 0 {
		t.Fatalf("old delivery history survived retention, count=%d err=%v", oldDeliveries, err)
	}
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox_deliveries WHERE id = 'pushdlv_fresh'").Scan(&freshDeliveries); err != nil || freshDeliveries != 1 {
		t.Fatalf("fresh delivery history removed, count=%d err=%v", freshDeliveries, err)
	}
	if state := outboxState(t, server, freshID); state != string(pushOutboxPending) {
		t.Fatalf("fresh pending outbox changed state to %s", state)
	}
	if _, ok, _ := server.promptWatchStore.findByID(expiredWatch.ID); ok {
		t.Fatal("expired prompt watch survived retention")
	}
	if server.auth.valid(expiredCookie.Value) {
		t.Fatal("expired auth session survived retention")
	}
	var expiredSessionSubCount, expiredSessionOutboxCount int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM web_push_subscriptions WHERE id = ?", expiredSessionSub.ID).Scan(&expiredSessionSubCount); err != nil || expiredSessionSubCount != 0 {
		t.Fatalf("expired-session subscription survived retention, count=%d err=%v", expiredSessionSubCount, err)
	}
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", expiredSessionOutbox).Scan(&expiredSessionOutboxCount); err != nil || expiredSessionOutboxCount != 0 {
		t.Fatalf("expired-session outbox survived retention, count=%d err=%v", expiredSessionOutboxCount, err)
	}
	if _, ok, _ := server.promptWatchStore.findByID(expiredSessionWatch.ID); ok {
		t.Fatal("expired-session watch survived retention")
	}
}

func TestPasswordChangeCleanupFailureRollsBack(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookieA := login(t, server)
	cookieB := login(t, server)
	// Force the push-state cleanup to fail: the whole transaction must roll
	// back, including the password update.
	server.auth.userPushInvalidatorTx = func(tx *sql.Tx, userID string) error {
		return errors.New("simulated cleanup failure")
	}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/change-password", strings.NewReader(`{"currentPassword":"secret","newPassword":"new-secret"}`))
	request.AddCookie(cookieA)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("change-password status = %d: %s", recorder.Code, recorder.Body.String())
	}
	// The old password still authenticates and both sessions remain valid
	// because the password change was rolled back.
	loginWithCredentials(t, server, "admin", "secret", http.StatusOK)
	for name, cookie := range map[string]*http.Cookie{"cookieA": cookieA, "cookieB": cookieB} {
		recorder = httptest.NewRecorder()
		request = httptest.NewRequest(http.MethodGet, "/api/me", nil)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("%s invalidated after rolled-back change: %d", name, recorder.Code)
		}
	}
}

func TestAdminResetPasswordInvalidatesPushStateAtomically(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	user := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	aliceCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	if err := server.upsertWebPushSubscription(user.ID, aliceCookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 {
		t.Fatalf("subscriptions = %#v err=%v", subscriptions, err)
	}
	outboxID := insertOutboxEntry(t, server, subscriptions[0], user)
	created := createDeviceForTest(t, server, adminCookie, "macbook")
	watch := insertWatchForTest(t, server, user.ID, aliceCookie.Value, created.Device.ID, "ses_reset", true)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/admin/users/"+user.ID+"/reset-password", strings.NewReader(`{"password":"new-password"}`))
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("reset status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("subscriptions survived reset, count=%d", count)
	}
	var outbox int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", outboxID).Scan(&outbox); err != nil || outbox != 0 {
		t.Fatalf("outbox survived reset, count=%d err=%v", outbox, err)
	}
	if _, ok, _ := server.promptWatchStore.findByID(watch.ID); ok {
		t.Fatal("prompt watch survived reset")
	}
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/me", nil)
	request.AddCookie(aliceCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("old session after reset = %d", recorder.Code)
	}
	loginWithCredentials(t, server, "alice", "new-password", http.StatusOK)
}

func TestPushSubscriptionUpsertRevalidatesSession(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	request := validPushSubscriptionRequest()
	// A stale session token cannot register an endpoint even though the request
	// passed the handler-level check earlier.
	if err := server.upsertWebPushSubscription(user.ID, "stale-token", request); err == nil {
		t.Fatal("stale session upsert succeeded")
	}
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("stale session created a subscription, count=%d", count)
	}
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, request); err != nil {
		t.Fatalf("valid session upsert failed: %v", err)
	}
}

func TestOldSameUserSessionCannotDeleteReassociatedEndpoint(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookieA := login(t, server)
	cookieB := login(t, server)
	user := currentUser(t, server, cookieA)
	endpoint := "https://push.example.com/sub/ownership"
	request := validPushSubscriptionRequest()
	request.Endpoint = endpoint
	if err := server.upsertWebPushSubscription(user.ID, cookieA.Value, request); err != nil {
		t.Fatal(err)
	}
	// Session B reassociates the endpoint.
	if err := server.upsertWebPushSubscription(user.ID, cookieB.Value, request); err != nil {
		t.Fatal(err)
	}
	// Session A attempts to delete the endpoint it used to own; the delete is
	// scoped to the current auth session so it must not remove B's row.
	if err := server.deleteWebPushSubscription(user.ID, cookieA.Value, endpoint); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 || subscriptions[0].AuthSessionID != cookieB.Value {
		t.Fatalf("old session deleted reassociated endpoint: %#v err=%v", subscriptions, err)
	}
	// Session B can delete it.
	if err := server.deleteWebPushSubscription(user.ID, cookieB.Value, endpoint); err != nil {
		t.Fatal(err)
	}
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("endpoint not deleted by owning session, count=%d", count)
	}
}

func TestPushSlowEndpointDoesNotBlockOtherSessionsRevocation(t *testing.T) {
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	cookieA := login(t, server)
	cookieB := login(t, server)
	user := currentUser(t, server, cookieA)
	subscriptionA := seedDispatchedSubscription(t, server, user, cookieA.Value, "https://push.example.com/sub/a")
	insertOutboxEntry(t, server, subscriptionA, user)
	subscriptionB := seedDispatchedSubscription(t, server, user, cookieB.Value, "https://push.example.com/sub/b")
	insertOutboxEntry(t, server, subscriptionB, user)
	// Hold A's per-subscription lock to simulate an in-flight slow send on A's
	// endpoint; B's session revocation must not wait on A's lock.
	unlockA := server.deliveryLocks.lock(subscriptionA.ID)
	done := make(chan bool)
	go func() {
		done <- server.invalidateSessionAndPush(cookieB.Value)
	}()
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("session B invalidation failed")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("B's revocation blocked behind A's in-flight delivery")
	}
	unlockA()
	var countB int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM web_push_subscriptions WHERE id = ?", subscriptionB.ID).Scan(&countB); err != nil || countB != 0 {
		t.Fatalf("B subscription survived revocation, count=%d err=%v", countB, err)
	}
}

func TestPushRetentionRunsWhenVAPIDDisabled(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	if server.pushDispatcher.enabled {
		t.Fatal("expected disabled dispatcher without VAPID keys")
	}
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	now := time.Now().UTC()
	request := validPushSubscriptionRequest()
	request.Endpoint = "https://push.example.com/sub/disabled-ret"
	expiredMS := now.Add(-time.Hour).UnixMilli()
	request.ExpirationTime = &expiredMS
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, request); err != nil {
		t.Fatal(err)
	}
	subscriptions, err := server.webPushSubscriptionsForUser(user.ID)
	if err != nil || len(subscriptions) != 1 {
		t.Fatalf("subscriptions = %#v err=%v", subscriptions, err)
	}
	outboxID := insertOutboxEntry(t, server, subscriptions[0], user)
	// The retention loop must be alive even though VAPID delivery is disabled.
	stopped := make(chan struct{})
	go func() {
		server.pushDispatcher.stopDispatcher()
		close(stopped)
	}()
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("disabled dispatcher did not run its loop")
	}
	server.runPushRetention()
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 0 {
		t.Fatalf("expired subscription survived disabled retention, count=%d", count)
	}
	var outbox int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", outboxID).Scan(&outbox); err != nil || outbox != 0 {
		t.Fatalf("expired outbox survived disabled retention, count=%d err=%v", outbox, err)
	}
}

func TestPushRetentionBounded(t *testing.T) {
	oldBatch := pushRetentionBatchSize
	oldMax := pushRetentionMaxBatches
	pushRetentionBatchSize = 5
	pushRetentionMaxBatches = 1000
	defer func() {
		pushRetentionBatchSize = oldBatch
		pushRetentionMaxBatches = oldMax
	}()
	config := vapidConfig(t)
	config.DBPath = filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(config)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/bounded")
	now := time.Now().UTC()
	for i := 0; i < 37; i++ {
		token, err := randomToken()
		if err != nil {
			t.Fatal(err)
		}
		id := "pushout_b_" + token[:16]
		if _, err := server.pushDB.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'watch', ?, 'ep', 'topic', '{}', 300, 1, ?, 'delivered', ?, ?)`,
			id, "notif_"+token[:16], user.ID, subscription.ID, subscription.AuthSessionID, now.Format(time.RFC3339Nano), now.Add(-8*24*time.Hour).Format(time.RFC3339Nano), now.Add(-8*24*time.Hour).Format(time.RFC3339Nano)); err != nil {
			t.Fatalf("seed terminal outbox: %v", err)
		}
	}
	server.runPushRetention()
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE subscription_id = ?", subscription.ID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("bounded retention left %d terminal rows err=%v", count, err)
	}
}

func TestPushRetentionRemovesStalePendingForNullExpiry(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	stopDispatcherForTest(t, server)
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	// A live subscription with NULL expiration: the expiry sweep never removes
	// it, so stale pending rows bound to it are reclaimed only by the age
	// policy derived from the payload TTL and retry budget.
	subscription := seedDispatchedSubscription(t, server, user, cookie.Value, "https://push.example.com/sub/stale-null")
	now := time.Now().UTC()
	staleID := insertOutboxEntry(t, server, subscription, user)
	if _, err := server.pushDB.Exec("UPDATE push_outbox SET created_at = ?, updated_at = ? WHERE id = ?", now.Add(-pushPendingRetention-time.Hour).Format(time.RFC3339Nano), now.Add(-pushPendingRetention-time.Hour).Format(time.RFC3339Nano), staleID); err != nil {
		t.Fatal(err)
	}
	// A fresh pending row for the same live subscription must survive; use a
	// distinct notification id because of the UNIQUE(notification_id,
	// subscription_id) constraint.
	freshToken, _ := randomToken()
	freshID := "pushout_" + freshToken[:16]
	if _, err := server.pushDB.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'watch', ?, 'ep', 'topic', '{}', 300, 0, ?, 'pending', ?, ?)`,
		freshID, "notif_fresh_"+freshToken[:8], user.ID, subscription.ID, subscription.AuthSessionID, now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("insert fresh outbox: %v", err)
	}

	server.runPushRetention()

	var stale int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM push_outbox WHERE id = ?", staleID).Scan(&stale); err != nil || stale != 0 {
		t.Fatalf("stale pending row survived retention, count=%d err=%v", stale, err)
	}
	if state := outboxState(t, server, freshID); state != string(pushOutboxPending) {
		t.Fatalf("fresh pending row changed state to %s", state)
	}
	// The live NULL-expiration subscription itself survives (it is not stale).
	if count, _ := server.countWebPushSubscriptions(user.ID); count != 1 {
		t.Fatalf("live NULL-expiration subscription removed, count=%d", count)
	}
}

func TestPushSafeDestinationPolicyTable(t *testing.T) {
	tests := []struct {
		addr string
		want bool
	}{
		// Ordinary public unicast v4 and v6.
		{"8.8.8.8", true},
		{"1.1.1.1", true},
		{"93.184.216.34", true},
		{"2606:4700:4700::1111", true},
		{"2001:4860:4860::8888", true},
		{"2600:1f18:1:0:0:0:0:1", true},
		// IPv4 special-purpose / non-global.
		{"0.0.0.0", false},
		{"0.1.2.3", false},
		{"10.0.0.1", false},
		{"100.64.0.1", false},
		{"100.65.0.1", false},
		{"100.127.255.255", false},
		{"127.0.0.1", false},
		{"169.254.169.254", false},
		{"172.16.0.1", false},
		{"172.31.255.255", false},
		{"192.0.0.1", false},
		{"192.0.2.1", false},
		{"192.31.196.1", false},
		{"192.52.193.1", false},
		{"192.88.99.1", false},
		{"192.168.1.1", false},
		{"192.175.48.1", false},
		{"198.18.0.1", false},
		{"198.19.255.255", false},
		{"198.51.100.1", false},
		{"203.0.113.1", false},
		{"224.0.0.1", false},
		{"240.0.0.1", false},
		{"255.255.255.255", false},
		// IPv6 special-purpose / non-global.
		{"::", false},
		{"::1", false},
		{"::127.0.0.1", false},
		{"100::1", false},
		{"2001::1", false},
		{"2001:2::1", false},
		{"2001:10::1", false},
		{"2001:db8::1", false},
		{"2002::1", false},
		{"3fff::1", false},
		{"5f00::1", false},
		{"5f00:1::1", false},
		{"fc00::1", false},
		{"fe80::1", false},
		{"fec0::1", false},
		{"ff02::1", false},
		{"64:ff9b:1::1", false},
		// IPv4-mapped and NAT64 translations of private IPv4 are rejected.
		{"::ffff:127.0.0.1", false},
		{"::ffff:10.0.0.1", false},
		{"::ffff:192.168.1.1", false},
		{"64:ff9b::7f00:1", false},
		{"64:ff9b::a00:1", false},
		// IPv4-compatible (deprecated) and IPv4-mapped / NAT64 translations of
		// public IPv4: the deprecated ::/96 form is rejected as special-purpose,
		// while mapped and NAT64 forms of a public IPv4 stay reachable.
		{"::8.8.8.8", false},
		{"::ffff:8.8.8.8", true},
		{"64:ff9b::808:808", true},
		{"64:ff9b::1.2.3.4", true},
	}
	for _, tt := range tests {
		ip := net.ParseIP(tt.addr)
		if ip == nil {
			t.Fatalf("failed to parse test address %q", tt.addr)
		}
		if got := pushSafeDestinationIP(ip); got != tt.want {
			t.Errorf("pushSafeDestinationIP(%s) = %v, want %v", tt.addr, got, tt.want)
		}
	}
}

func TestPushDeliveryRegistryReclaimsEntries(t *testing.T) {
	registry := newPushDeliveryRegistry()
	unlock := registry.lock("sub_a")
	registry.mu.Lock()
	_, present := registry.locks["sub_a"]
	registry.mu.Unlock()
	if !present {
		t.Fatal("entry not present while held")
	}
	unlock()
	registry.mu.Lock()
	_, present = registry.locks["sub_a"]
	registry.mu.Unlock()
	if present {
		t.Fatal("entry leaked after release")
	}
}

func TestPushDeliveryRegistrySerializesSameKey(t *testing.T) {
	registry := newPushDeliveryRegistry()
	unlock := registry.lock("sub_a")
	done := make(chan struct{})
	go func() {
		defer close(done)
		second := registry.lock("sub_a")
		second()
	}()
	select {
	case <-done:
		t.Fatal("second acquirer did not block on the same mutex")
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	<-done
}

func TestPushDeliveryRegistryChurnReturnsToBaseline(t *testing.T) {
	registry := newPushDeliveryRegistry()
	const workers = 16
	const keys = 64
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(seed int) {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				ids := make([]string, 0, 3)
				for k := 0; k < 3; k++ {
					ids = append(ids, fmt.Sprintf("sub_%02d", (seed+i+k)%keys))
				}
				unlock := registry.lockMany(ids)
				unlock()
			}
		}(w)
	}
	wg.Wait()
	registry.mu.Lock()
	remaining := len(registry.locks)
	registry.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("registry leaked %d entries after churn", remaining)
	}
}

func TestPushLockDiscoveryFailsClosedOnStoreError(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	stopDispatcherForTest(t, server)
	server.promptWatchCoordinator.stopCoordinator()
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest()); err != nil {
		t.Fatal(err)
	}
	// Force every push store query to fail so lock discovery cannot silently
	// return an empty set and let invalidation proceed without the delivery
	// locks.
	server.pushDB.Close()

	if _, err := server.subscriptionIDForEndpoint(validPushSubscriptionRequest().Endpoint); err == nil {
		t.Fatal("subscriptionIDForEndpoint did not fail on a broken store")
	}
	if _, err := server.subscriptionIDsForEndpointAndSession(validPushSubscriptionRequest().Endpoint, cookie.Value); err == nil {
		t.Fatal("subscriptionIDsForEndpointAndSession did not fail on a broken store")
	}
	if _, err := server.subscriptionIDsForSession(cookie.Value); err == nil {
		t.Fatal("subscriptionIDsForSession did not fail on a broken store")
	}
	if _, err := server.lockUserSubscriptions(user.ID); err == nil {
		t.Fatal("lockUserSubscriptions did not fail on a broken store")
	}
	if err := server.upsertWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest()); err == nil {
		t.Fatal("subscription upsert proceeded unlocked after lock discovery failed")
	}
	if err := server.deleteWebPushSubscription(user.ID, cookie.Value, validPushSubscriptionRequest().Endpoint); err == nil {
		t.Fatal("subscription delete proceeded unlocked after lock discovery failed")
	}
	if server.invalidateSessionAndPush(cookie.Value) {
		t.Fatal("session invalidation proceeded unlocked after lock discovery failed")
	}
}
