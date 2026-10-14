package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testServerChanSendKey = "sctp12345tAbCdEf123456"

func newServerChanTestServer(t *testing.T) *Server {
	t.Helper()
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	stopServerChanDispatcherForTest(t, server)
	return server
}

// stopServerChanDispatcherForTest stops the background dispatcher loop so tests
// that drive dispatchOnce manually are deterministic. It also stops the
// interaction observer so tests drive envelope handling directly.
func stopServerChanDispatcherForTest(t *testing.T, server *Server) {
	t.Helper()
	if server == nil {
		return
	}
	if server.serverChanInteractions != nil {
		server.serverChanInteractions.stopCoordinator()
	}
	if server.serverChanDispatcher == nil {
		return
	}
	server.serverChanDispatcher.stopDispatcher()
}

func putServerChanConfig(t *testing.T, server *Server, cookie *http.Cookie, body string) serverChanConfigResponse {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/api/notifications/serverchan", bytes.NewBufferString(body))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("put serverchan status = %d, want 200: %s", recorder.Code, recorder.Body.String())
	}
	var response serverChanConfigResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode serverchan response: %v", err)
	}
	return response
}

func enableServerChan(t *testing.T, server *Server, cookie *http.Cookie) {
	t.Helper()
	response := putServerChanConfig(t, server, cookie, `{"sendkey":"`+testServerChanSendKey+`","enabled":true}`)
	if !response.Configured || !response.Enabled {
		t.Fatalf("serverchan not enabled: %+v", response)
	}
}

func createTestNotification(t *testing.T, server *Server, cookie *http.Cookie, sourceKey string) Notification {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"sourceKey": sourceKey, "kind": "success", "title": "Build is idle", "message": "project / session"})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/notifications", bytes.NewReader(body))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create notification status = %d, want 201: %s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		Created      bool         `json:"created"`
		Notification Notification `json:"notification"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode notification response: %v", err)
	}
	return response.Notification
}

func serverChanOutboxRow(t *testing.T, server *Server, notificationID string) (state string, attempts int, nextAttemptAt string) {
	t.Helper()
	err := server.pushDB.QueryRow("SELECT state, attempt_count, next_attempt_at FROM serverchan_push_outbox WHERE notification_id = ?", notificationID).Scan(&state, &attempts, &nextAttemptAt)
	if err != nil {
		t.Fatalf("read serverchan outbox: %v", err)
	}
	return state, attempts, nextAttemptAt
}

func TestServerChanSendKeyValidationAndURL(t *testing.T) {
	valid := []string{
		"sctp12345tAbCdEf123456",
		"sctp1t_abcDEF-123",
		"sctp99999999999999999999t" + strings.Repeat("a", 200),
	}
	for _, sendKey := range valid {
		if !validServerChanSendKey(sendKey) {
			t.Fatalf("expected %q to be valid", sendKey)
		}
	}
	invalid := []string{
		"",
		"sctp12345tabc",
		"sctp12345",
		"sctp12345t",
		"sctp12345t短",
		"sctp12345t abc123",
		"SCTP12345tAbCdEf123456",
		"sctp12345tAbCdEf 123456",
		"sctp123456789012345678901tAbCdEf123456",
		"sctp12345t" + strings.Repeat("a", 201),
	}
	for _, sendKey := range invalid {
		if validServerChanSendKey(sendKey) {
			t.Fatalf("expected %q to be invalid", sendKey)
		}
	}
	endpoint, err := serverChanSendURL("sctp12345tAbCdEf123456")
	if err != nil {
		t.Fatalf("serverChanSendURL: %v", err)
	}
	if endpoint != "https://12345.push.ft07.com/send/sctp12345tAbCdEf123456.send" {
		t.Fatalf("endpoint = %q", endpoint)
	}
	if _, err := serverChanSendURL("invalid"); err == nil {
		t.Fatal("expected invalid key to have no endpoint")
	}
}

func TestServerChanConfigLifecycle(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/notifications/serverchan", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("initial GET status = %d", recorder.Code)
	}
	var initial serverChanConfigResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &initial); err != nil {
		t.Fatalf("decode initial config: %v", err)
	}
	if initial.Configured || initial.Enabled {
		t.Fatalf("initial config = %+v, want unconfigured", initial)
	}

	if response := putServerChanConfig(t, server, cookie, `{"sendkey":"`+testServerChanSendKey+`"}`); !response.Configured || response.Enabled {
		t.Fatalf("after save: %+v", response)
	}

	// The full key must never leave the server through the API.
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/notifications/serverchan", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if strings.Contains(recorder.Body.String(), testServerChanSendKey) {
		t.Fatalf("GET leaked the sendkey: %s", recorder.Body.String())
	}
	var saved serverChanConfigResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &saved); err != nil {
		t.Fatalf("decode saved config: %v", err)
	}
	if !saved.Configured || saved.Enabled || saved.SendKeyHint == "" || saved.SendKeyHint == testServerChanSendKey {
		t.Fatalf("saved config = %+v", saved)
	}

	enabled := putServerChanConfig(t, server, cookie, `{"enabled":true}`)
	if !enabled.Enabled {
		t.Fatalf("enable did not stick: %+v", enabled)
	}
	disabled := putServerChanConfig(t, server, cookie, `{"enabled":false}`)
	if disabled.Enabled {
		t.Fatalf("disable did not stick: %+v", disabled)
	}

	// Replacing the key keeps the disabled state and still never echoes it.
	replaced := putServerChanConfig(t, server, cookie, `{"sendkey":"sctp12345tZZZZZZZZ"}`)
	if !replaced.Configured || replaced.Enabled || replaced.SendKeyHint == testServerChanSendKey {
		t.Fatalf("replaced config = %+v", replaced)
	}

	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodDelete, "/api/notifications/serverchan", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete status = %d", recorder.Code)
	}
	var deleted serverChanConfigResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &deleted); err != nil {
		t.Fatalf("decode delete response: %v", err)
	}
	if deleted.Configured || deleted.Enabled {
		t.Fatalf("after delete = %+v", deleted)
	}
	var rows int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM serverchan_push_configs").Scan(&rows); err != nil {
		t.Fatalf("count configs: %v", err)
	}
	if rows != 0 {
		t.Fatalf("config rows = %d, want 0", rows)
	}
}

func TestServerChanConfigValidation(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)

	cases := []struct {
		name   string
		body   string
		status int
	}{
		{name: "enable without sendkey", body: `{"enabled":true}`, status: http.StatusBadRequest},
		{name: "invalid sendkey", body: `{"sendkey":"nope"}`, status: http.StatusBadRequest},
		{name: "empty body", body: `{}`, status: http.StatusBadRequest},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPut, "/api/notifications/serverchan", bytes.NewBufferString(tt.body))
			request.AddCookie(cookie)
			server.Handler().ServeHTTP(recorder, request)
			if recorder.Code != tt.status {
				t.Fatalf("status = %d, want %d: %s", recorder.Code, tt.status, recorder.Body.String())
			}
		})
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/notifications/serverchan", nil)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET status = %d, want 401", recorder.Code)
	}
}

func TestServerChanEnqueueFollowsEnabledState(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)

	// Disabled (unconfigured) notifications enqueue nothing.
	unconfigured := createTestNotification(t, server, cookie, "test:unconfigured")
	var count int
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM serverchan_push_outbox WHERE notification_id = ?", unconfigured.ID).Scan(&count); err != nil {
		t.Fatalf("count outbox: %v", err)
	}
	if count != 0 {
		t.Fatalf("outbox rows without config = %d, want 0", count)
	}

	// A configured but disabled channel still enqueues nothing.
	putServerChanConfig(t, server, cookie, `{"sendkey":"`+testServerChanSendKey+`"}`)
	disabled := createTestNotification(t, server, cookie, "test:disabled")
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM serverchan_push_outbox WHERE notification_id = ?", disabled.ID).Scan(&count); err != nil {
		t.Fatalf("count outbox: %v", err)
	}
	if count != 0 {
		t.Fatalf("outbox rows while disabled = %d, want 0", count)
	}

	// Enabling snapshots every newly created notification exactly once.
	enableServerChan(t, server, cookie)
	notification := createTestNotification(t, server, cookie, "test:enabled")
	state, attempts, _ := serverChanOutboxRow(t, server, notification.ID)
	if state != string(serverChanOutboxPending) || attempts != 0 {
		t.Fatalf("outbox state = %s attempts = %d, want pending/0", state, attempts)
	}
	var title, message string
	if err := server.pushDB.QueryRow("SELECT title, message FROM serverchan_push_outbox WHERE notification_id = ?", notification.ID).Scan(&title, &message); err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	if title != notification.Title || message != notification.Message {
		t.Fatalf("snapshot = %q/%q, want %q/%q", title, message, notification.Title, notification.Message)
	}
	// A duplicate source key never enqueues a second row.
	recorder := httptest.NewRecorder()
	duplicateRequest := httptest.NewRequest(http.MethodPost, "/api/notifications", bytes.NewBufferString(`{"sourceKey":"test:enabled","kind":"success","title":"Build is idle","message":"project / session"}`))
	duplicateRequest.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, duplicateRequest)
	if recorder.Code != http.StatusOK {
		t.Fatalf("duplicate notification status = %d, want 200", recorder.Code)
	}
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM serverchan_push_outbox").Scan(&count); err != nil {
		t.Fatalf("count outbox: %v", err)
	}
	if count != 1 {
		t.Fatalf("outbox rows = %d, want 1", count)
	}

	// Disabling deletes pending rows so a later enable is never retroactive.
	putServerChanConfig(t, server, cookie, `{"enabled":false}`)
	if err := server.pushDB.QueryRow("SELECT COUNT(*) FROM serverchan_push_outbox").Scan(&count); err != nil {
		t.Fatalf("count outbox: %v", err)
	}
	if count != 0 {
		t.Fatalf("outbox rows after disable = %d, want 0", count)
	}
}

func TestServerChanDispatcherOutcomes(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)
	enableServerChan(t, server, cookie)

	t.Run("success marks delivered", func(t *testing.T) {
		notification := createTestNotification(t, server, cookie, "test:success")
		server.serverChanDispatcher.sender = serverChanSenderFunc(func(context.Context, string, serverChanOutboxEntry) (int, error) {
			return http.StatusCreated, nil
		})
		server.serverChanDispatcher.dispatchOnce()
		state, attempts, _ := serverChanOutboxRow(t, server, notification.ID)
		if state != string(serverChanOutboxDelivered) || attempts != 1 {
			t.Fatalf("state = %s attempts = %d, want delivered/1", state, attempts)
		}
	})

	t.Run("transient failure schedules retry", func(t *testing.T) {
		notification := createTestNotification(t, server, cookie, "test:retry")
		server.serverChanDispatcher.sender = serverChanSenderFunc(func(context.Context, string, serverChanOutboxEntry) (int, error) {
			return http.StatusServiceUnavailable, nil
		})
		server.serverChanDispatcher.dispatchOnce()
		state, attempts, nextAttemptAt := serverChanOutboxRow(t, server, notification.ID)
		if state != string(serverChanOutboxPending) || attempts != 1 {
			t.Fatalf("state = %s attempts = %d, want pending/1", state, attempts)
		}
		next, err := time.Parse(time.RFC3339Nano, nextAttemptAt)
		if err != nil || !next.After(time.Now().UTC()) {
			t.Fatalf("next attempt = %q (%v), want a future time", nextAttemptAt, err)
		}
	})

	t.Run("client error is permanent", func(t *testing.T) {
		notification := createTestNotification(t, server, cookie, "test:client-error")
		server.serverChanDispatcher.sender = serverChanSenderFunc(func(context.Context, string, serverChanOutboxEntry) (int, error) {
			return http.StatusBadRequest, nil
		})
		server.serverChanDispatcher.dispatchOnce()
		state, _, _ := serverChanOutboxRow(t, server, notification.ID)
		if state != string(serverChanOutboxPermanentFailure) {
			t.Fatalf("state = %s, want permanent_failure", state)
		}
	})

	t.Run("attempt budget exhaustion is permanent", func(t *testing.T) {
		notification := createTestNotification(t, server, cookie, "test:exhausted")
		current := server.serverChanDispatcher.maxAttempts
		server.serverChanDispatcher.maxAttempts = 1
		defer func() { server.serverChanDispatcher.maxAttempts = current }()
		server.serverChanDispatcher.sender = serverChanSenderFunc(func(context.Context, string, serverChanOutboxEntry) (int, error) {
			return http.StatusServiceUnavailable, nil
		})
		server.serverChanDispatcher.dispatchOnce()
		state, attempts, _ := serverChanOutboxRow(t, server, notification.ID)
		if state != string(serverChanOutboxPermanentFailure) || attempts != 1 {
			t.Fatalf("state = %s attempts = %d, want permanent_failure/1", state, attempts)
		}
	})

	t.Run("transport errors are retried and never stored raw", func(t *testing.T) {
		notification := createTestNotification(t, server, cookie, "test:transport")
		server.serverChanDispatcher.sender = serverChanSenderFunc(func(context.Context, string, serverChanOutboxEntry) (int, error) {
			return 0, context.DeadlineExceeded
		})
		server.serverChanDispatcher.dispatchOnce()
		state, attempts, _ := serverChanOutboxRow(t, server, notification.ID)
		if state != string(serverChanOutboxPending) || attempts != 1 {
			t.Fatalf("state = %s attempts = %d, want pending/1", state, attempts)
		}
		var lastError string
		if err := server.pushDB.QueryRow("SELECT COALESCE(last_error, '') FROM serverchan_push_outbox WHERE notification_id = ?", notification.ID).Scan(&lastError); err != nil {
			t.Fatalf("read last_error: %v", err)
		}
		if strings.Contains(lastError, testServerChanSendKey) {
			t.Fatalf("last_error leaked the sendkey: %q", lastError)
		}
	})

	t.Run("disabled channel skips a row that raced the join", func(t *testing.T) {
		notification := createTestNotification(t, server, cookie, "test:disabled-race")
		var entry serverChanOutboxEntry
		var nextAttemptAt, createdAt, updatedAt string
		if err := server.pushDB.QueryRow("SELECT id, notification_id, user_id, title, message, attempt_count, next_attempt_at, created_at, updated_at FROM serverchan_push_outbox WHERE notification_id = ?", notification.ID).Scan(&entry.ID, &entry.NotificationID, &entry.UserID, &entry.Title, &entry.Message, &entry.AttemptCount, &nextAttemptAt, &createdAt, &updatedAt); err != nil {
			t.Fatalf("load outbox entry: %v", err)
		}
		// Disable without deleting the row to simulate a toggle that lands
		// between the dispatcher's join and its send.
		if _, err := server.pushDB.Exec("UPDATE serverchan_push_configs SET enabled = 0 WHERE user_id = ?", entry.UserID); err != nil {
			t.Fatalf("disable config: %v", err)
		}
		sent := false
		server.serverChanDispatcher.sender = serverChanSenderFunc(func(context.Context, string, serverChanOutboxEntry) (int, error) {
			sent = true
			return http.StatusOK, nil
		})
		server.serverChanDispatcher.deliver(entry)
		if sent {
			t.Fatal("dispatcher sent through a disabled channel")
		}
		state, _, _ := serverChanOutboxRow(t, server, notification.ID)
		if state != string(serverChanOutboxPermanentFailure) {
			t.Fatalf("state = %s, want permanent_failure", state)
		}
		putServerChanConfig(t, server, cookie, `{"enabled":true}`)
	})
}

func TestServerChanTestPushHandler(t *testing.T) {
	server := newServerChanTestServer(t)
	cookie := login(t, server)

	// No config yet.
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/notifications/serverchan/test", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("test push without config status = %d, want 400", recorder.Code)
	}

	enableServerChan(t, server, cookie)
	server.serverChanDispatcher.sender = serverChanSenderFunc(func(_ context.Context, sendKey string, entry serverChanOutboxEntry) (int, error) {
		if sendKey != testServerChanSendKey {
			t.Fatalf("sender key = %q", sendKey)
		}
		if entry.Title == "" {
			t.Fatal("test push has no title")
		}
		return http.StatusOK, nil
	})
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodPost, "/api/notifications/serverchan/test", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("test push status = %d, want 200: %s", recorder.Code, recorder.Body.String())
	}

	server.serverChanDispatcher.sender = serverChanSenderFunc(func(context.Context, string, serverChanOutboxEntry) (int, error) {
		return http.StatusInternalServerError, nil
	})
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodPost, "/api/notifications/serverchan/test", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("failed test push status = %d, want 502", recorder.Code)
	}
	if strings.Contains(recorder.Body.String(), testServerChanSendKey) {
		t.Fatalf("test push error leaked the sendkey: %s", recorder.Body.String())
	}
}

func TestServerChanBackoffStaysBounded(t *testing.T) {
	if delay := serverChanBackoff(1); delay != serverChanOutboxBaseBackoff {
		t.Fatalf("backoff(1) = %v", delay)
	}
	if delay := serverChanBackoff(2); delay != 2*serverChanOutboxBaseBackoff {
		t.Fatalf("backoff(2) = %v", delay)
	}
	if delay := serverChanBackoff(20); delay != serverChanOutboxMaxBackoff {
		t.Fatalf("backoff(20) = %v", delay)
	}
}
