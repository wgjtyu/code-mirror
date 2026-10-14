package cloud

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
)

const (
	serverChanOutboxMaxAttempts = 3
	serverChanOutboxBaseBackoff = 5 * time.Second
	serverChanOutboxMaxBackoff  = 5 * time.Minute
	serverChanOutboxRetention   = 7 * 24 * time.Hour
	serverChanOutboxBatchLimit  = 32
	serverChanSendKeyMaxLength  = 256
	serverChanRequestTimeout    = 10 * time.Second
	serverChanTestTitle         = "Code Mirror test push"
	serverChanTestMessage       = "Phone push is configured. You can enable or disable it in Settings."
)

// ServerChan³ SendKeys have the form sctp<uid>t<secret>. The uid is the first
// DNS label of the delivery endpoint, so Cloud always builds the endpoint from
// the validated key and never fetches a user-supplied URL (ADR-0082).
var serverChanSendKeyPattern = regexp.MustCompile(`^sctp([0-9]{1,20})t([A-Za-z0-9_-]{6,200})$`)

var errServerChanNotConfigured = errors.New("serverchan sendkey is not configured")

type serverChanOutboxState string

const (
	serverChanOutboxPending          serverChanOutboxState = "pending"
	serverChanOutboxDelivered        serverChanOutboxState = "delivered"
	serverChanOutboxPermanentFailure serverChanOutboxState = "permanent_failure"
)

type serverChanConfig struct {
	UserID    string
	SendKey   string
	Enabled   bool
	UpdatedAt time.Time
}

type serverChanOutboxEntry struct {
	ID             string
	NotificationID string
	UserID         string
	Title          string
	Message        string
	AttemptCount   int
	NextAttemptAt  time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
	// SendKey is the key observed when the row was loaded. The dispatcher
	// re-reads the config before sending so a replaced or disabled key never
	// delivers a stale push.
	SendKey string
}

type serverChanStore struct {
	db *sql.DB
	mu sync.Mutex
}

func newServerChanStore(db *sql.DB) *serverChanStore {
	return &serverChanStore{db: db}
}

func validServerChanSendKey(sendKey string) bool {
	if len(sendKey) == 0 || len(sendKey) > serverChanSendKeyMaxLength {
		return false
	}
	return serverChanSendKeyPattern.MatchString(sendKey)
}

// serverChanSendURL derives the delivery endpoint from the validated SendKey.
func serverChanSendURL(sendKey string) (string, error) {
	matches := serverChanSendKeyPattern.FindStringSubmatch(sendKey)
	if matches == nil {
		return "", errors.New("invalid sendkey")
	}
	return "https://" + matches[1] + ".push.ft07.com/send/" + url.PathEscape(sendKey) + ".send", nil
}

// serverChanSendKeyHint is the masked value returned by the API. It is short,
// cannot be used for delivery, and stays stable while the key is unchanged.
func serverChanSendKeyHint(sendKey string) string {
	if len(sendKey) <= 8 {
		return "configured"
	}
	return sendKey[:5] + "..." + sendKey[len(sendKey)-4:]
}

func (s *serverChanStore) config(userID string) (serverChanConfig, bool, error) {
	if s == nil || s.db == nil {
		return serverChanConfig{}, false, errors.New("serverchan store unavailable")
	}
	return serverChanConfigRow(s.db.QueryRow("SELECT user_id, sendkey, enabled, updated_at FROM serverchan_push_configs WHERE user_id = ?", userID))
}

func (s *serverChanStore) configTx(tx *sql.Tx, userID string) (serverChanConfig, bool, error) {
	if tx == nil {
		return serverChanConfig{}, false, errors.New("serverchan store unavailable")
	}
	return serverChanConfigRow(tx.QueryRow("SELECT user_id, sendkey, enabled, updated_at FROM serverchan_push_configs WHERE user_id = ?", userID))
}

type serverChanConfigScanner interface{ Scan(...any) error }

func serverChanConfigRow(scanner serverChanConfigScanner) (serverChanConfig, bool, error) {
	var config serverChanConfig
	var enabled int
	var updatedAt string
	if err := scanner.Scan(&config.UserID, &config.SendKey, &enabled, &updatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return serverChanConfig{}, false, nil
		}
		return serverChanConfig{}, false, err
	}
	config.Enabled = enabled != 0
	config.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAt)
	return config, true, nil
}

// update applies a partial configuration change. A new SendKey keeps the
// existing enabled flag; enabling requires a stored key. Disabling deletes
// pending outbox rows so a later re-enable never delivers stale notifications
// (ADR-0082).
func (s *serverChanStore) update(userID string, sendKey *string, enabled *bool) (serverChanConfig, error) {
	if s == nil || s.db == nil {
		return serverChanConfig{}, errors.New("serverchan store unavailable")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return serverChanConfig{}, err
	}
	defer tx.Rollback()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if sendKey != nil {
		if _, err := tx.Exec(`INSERT INTO serverchan_push_configs (user_id, sendkey, enabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)
ON CONFLICT(user_id) DO UPDATE SET sendkey = excluded.sendkey, updated_at = excluded.updated_at`, userID, *sendKey, now, now); err != nil {
			return serverChanConfig{}, err
		}
	}
	if enabled != nil {
		result, err := tx.Exec("UPDATE serverchan_push_configs SET enabled = ?, updated_at = ? WHERE user_id = ?", boolToInt(*enabled), now, userID)
		if err != nil {
			return serverChanConfig{}, err
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return serverChanConfig{}, err
		}
		if affected == 0 {
			return serverChanConfig{}, errServerChanNotConfigured
		}
		if !*enabled {
			if _, err := tx.Exec("DELETE FROM serverchan_push_outbox WHERE user_id = ? AND state = 'pending'", userID); err != nil {
				return serverChanConfig{}, err
			}
		}
	}
	config, found, err := s.configTx(tx, userID)
	if err != nil {
		return serverChanConfig{}, err
	}
	if !found {
		return serverChanConfig{}, errServerChanNotConfigured
	}
	if err := tx.Commit(); err != nil {
		return serverChanConfig{}, err
	}
	return config, nil
}

// enabledUserIDs lists every user whose phone push channel is enabled. The
// interaction observer only subscribes upstream streams for these users
// (ADR-0082).
func (s *serverChanStore) enabledUserIDs() ([]string, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("serverchan store unavailable")
	}
	rows, err := s.db.Query("SELECT user_id FROM serverchan_push_configs WHERE enabled = 1 ORDER BY user_id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	userIDs := make([]string, 0)
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			return nil, err
		}
		userIDs = append(userIDs, userID)
	}
	return userIDs, rows.Err()
}

func (s *serverChanStore) delete(userID string) error {
	if s == nil || s.db == nil {
		return errors.New("serverchan store unavailable")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("DELETE FROM serverchan_push_outbox WHERE user_id = ?", userID); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM serverchan_push_configs WHERE user_id = ?", userID); err != nil {
		return err
	}
	return tx.Commit()
}

// enqueueServerChanTx snapshots a newly created notification into the outbox
// while the channel is enabled. It shares the caller's transaction, so the
// notification and its delivery row commit together (ADR-0082).
func enqueueServerChanTx(tx *sql.Tx, userID string, notification Notification) (bool, error) {
	if tx == nil {
		return false, errors.New("serverchan outbox unavailable")
	}
	var configured int
	if err := tx.QueryRow("SELECT 1 FROM serverchan_push_configs WHERE user_id = ? AND enabled = 1", userID).Scan(&configured); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return false, err
	}
	token, err := randomToken()
	if err != nil {
		return false, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := tx.Exec(`INSERT INTO serverchan_push_outbox (id, notification_id, user_id, title, message, state, attempt_count, next_attempt_at, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?) ON CONFLICT(notification_id) DO NOTHING`, "scout_"+token[:16], notification.ID, userID, notification.Title, notification.Message, now, now, now); err != nil {
		return false, err
	}
	return true, nil
}

type serverChanSender interface {
	Send(ctx context.Context, sendKey string, entry serverChanOutboxEntry) (int, error)
}

type serverChanSenderFunc func(ctx context.Context, sendKey string, entry serverChanOutboxEntry) (int, error)

func (f serverChanSenderFunc) Send(ctx context.Context, sendKey string, entry serverChanOutboxEntry) (int, error) {
	return f(ctx, sendKey, entry)
}

// serverChanHTTPSender delivers one push with the documented form-encoded
// ServerChan³ API. The request context and client timeout bound the attempt.
type serverChanHTTPSender struct {
	client *http.Client
}

func (s *serverChanHTTPSender) Send(ctx context.Context, sendKey string, entry serverChanOutboxEntry) (int, error) {
	endpoint, err := serverChanSendURL(sendKey)
	if err != nil {
		return 0, err
	}
	values := url.Values{}
	values.Set("title", entry.Title)
	if message := strings.TrimSpace(entry.Message); message != "" {
		values.Set("desp", message)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(values.Encode()))
	if err != nil {
		return 0, err
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response, err := s.client.Do(request)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	return response.StatusCode, nil
}

type serverChanDispatcher struct {
	server      *Server
	sender      serverChanSender
	wake        chan struct{}
	stop        chan struct{}
	stopped     chan struct{}
	maxAttempts int
}

func newServerChanDispatcher(server *Server) *serverChanDispatcher {
	dispatcher := &serverChanDispatcher{
		server: server,
		sender: &serverChanHTTPSender{
			client: &http.Client{Timeout: serverChanRequestTimeout},
		},
		wake:        make(chan struct{}, 1),
		stop:        make(chan struct{}),
		stopped:     make(chan struct{}),
		maxAttempts: serverChanOutboxMaxAttempts,
	}
	return dispatcher
}

func (s *Server) wakeServerChanDispatcher() {
	if s == nil || s.serverChanDispatcher == nil {
		return
	}
	select {
	case s.serverChanDispatcher.wake <- struct{}{}:
	default:
	}
}

// wakeServerChanInteractions asks the interaction observer to rebuild its
// upstream subscriptions after a phone push configuration change.
func (s *Server) wakeServerChanInteractions() {
	if s == nil || s.serverChanInteractions == nil {
		return
	}
	s.serverChanInteractions.wakeCoordinator()
}

func (d *serverChanDispatcher) start() {
	if d == nil {
		return
	}
	go d.run()
}

func (d *serverChanDispatcher) stopDispatcher() {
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

func (d *serverChanDispatcher) run() {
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
			d.server.runServerChanRetention()
			continue
		}
		d.dispatchOnce()
	}
}

func (d *serverChanDispatcher) dispatchOnce() {
	if d.server == nil || d.server.pushDB == nil {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	rows, err := d.server.pushDB.Query(`SELECT o.id, o.notification_id, o.user_id, o.title, o.message, o.attempt_count, o.next_attempt_at, o.created_at, o.updated_at, c.sendkey
FROM serverchan_push_outbox o
JOIN serverchan_push_configs c ON c.user_id = o.user_id AND c.enabled = 1
JOIN users u ON u.id = o.user_id AND u.disabled = 0
WHERE o.state = 'pending' AND o.next_attempt_at <= ?
ORDER BY o.next_attempt_at LIMIT ?`, now, serverChanOutboxBatchLimit)
	if err != nil {
		zap.L().Warn("serverchan dispatcher could not load outbox", zap.Error(err))
		return
	}
	defer rows.Close()
	var batch []serverChanOutboxEntry
	for rows.Next() {
		var entry serverChanOutboxEntry
		var attemptCount int
		var nextAttemptAt, createdAt, updatedAt string
		if err := rows.Scan(&entry.ID, &entry.NotificationID, &entry.UserID, &entry.Title, &entry.Message, &attemptCount, &nextAttemptAt, &createdAt, &updatedAt, &entry.SendKey); err != nil {
			zap.L().Warn("serverchan dispatcher could not scan outbox row", zap.Error(err))
			continue
		}
		entry.AttemptCount = attemptCount
		entry.NextAttemptAt, _ = time.Parse(time.RFC3339Nano, nextAttemptAt)
		entry.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt)
		entry.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAt)
		batch = append(batch, entry)
	}
	if err := rows.Err(); err != nil {
		zap.L().Warn("serverchan dispatcher outbox iteration error", zap.Error(err))
	}
	for _, entry := range batch {
		d.deliver(entry)
	}
}

// deliver revalidates the current config before sending. The enabled check
// happens again in the SQL join, but a disable or a SendKey replacement between
// the join and this call must not deliver through a stale key (ADR-0082). A
// disable that races the HTTP request itself can still deliver that one push.
func (d *serverChanDispatcher) deliver(entry serverChanOutboxEntry) {
	if d.server == nil || d.server.serverChan == nil || d.sender == nil {
		return
	}
	config, found, err := d.server.serverChan.config(entry.UserID)
	if err != nil {
		zap.L().Warn("serverchan dispatcher could not revalidate config", zap.String("userID", entry.UserID), zap.Error(err))
		return
	}
	if !found || !config.Enabled {
		d.recordOutcome(entry, 0, nil, errServerChanNotConfigured, true)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), serverChanRequestTimeout)
	defer cancel()
	status, sendErr := d.sender.Send(ctx, config.SendKey, entry)
	d.recordOutcome(entry, status, sendErr, nil, false)
}

// recordOutcome persists the delivery result. Transient failures schedule the
// next attempt with exponential backoff; permanent failures and an exhausted
// attempt budget become terminal. Raw transport errors are never stored or
// logged because they can embed the SendKey-bearing endpoint.
func (d *serverChanDispatcher) recordOutcome(entry serverChanOutboxEntry, status int, sendErr error, terminalErr error, terminal bool) {
	if d.server == nil || d.server.pushDB == nil {
		return
	}
	attempt := entry.AttemptCount + 1
	now := time.Now().UTC()
	state := serverChanOutboxDelivered
	nextAttemptAt := now
	var lastError string
	switch {
	case terminal:
		state = serverChanOutboxPermanentFailure
		lastError = terminalErrText(terminalErr)
	case sendErr != nil:
		lastError = serverChanErrorText(sendErr)
		if attempt >= d.maxAttempts {
			state = serverChanOutboxPermanentFailure
		} else {
			state = serverChanOutboxPending
			nextAttemptAt = now.Add(serverChanBackoff(attempt))
		}
	case status < 200 || status >= 300:
		lastError = fmt.Sprintf("serverchan responded with status %d", status)
		if attempt >= d.maxAttempts || !serverChanRetryableStatus(status) {
			state = serverChanOutboxPermanentFailure
		} else {
			state = serverChanOutboxPending
			nextAttemptAt = now.Add(serverChanBackoff(attempt))
		}
	}
	var lastStatus any
	if status > 0 {
		lastStatus = status
	}
	if _, err := d.server.pushDB.Exec("UPDATE serverchan_push_outbox SET state = ?, attempt_count = ?, next_attempt_at = ?, last_status = ?, last_error = NULLIF(?, ''), updated_at = ? WHERE id = ?",
		string(state), attempt, nextAttemptAt.Format(time.RFC3339Nano), lastStatus, lastError, now.Format(time.RFC3339Nano), entry.ID); err != nil {
		zap.L().Warn("serverchan dispatcher could not record outcome", zap.String("outboxID", entry.ID), zap.Error(err))
		return
	}
	zap.L().Info("serverchan push delivery recorded",
		zap.String("outboxID", entry.ID),
		zap.String("userID", entry.UserID),
		zap.String("state", string(state)),
		zap.Int("attempt", attempt),
		zap.Int("status", status),
	)
}

func serverChanBackoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	delay := serverChanOutboxBaseBackoff
	for i := 1; i < attempt; i++ {
		delay *= 2
		if delay >= serverChanOutboxMaxBackoff {
			return serverChanOutboxMaxBackoff
		}
	}
	return delay
}

func serverChanRetryableStatus(status int) bool {
	switch status {
	case http.StatusRequestTimeout, http.StatusTooEarly, http.StatusTooManyRequests:
		return true
	}
	return status >= 500
}

// serverChanErrorText classifies a transport error without persisting it: the
// error string of a net/http request embeds the full URL, which contains the
// SendKey.
func serverChanErrorText(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, context.DeadlineExceeded):
		return "delivery timed out"
	case errors.Is(err, context.Canceled):
		return "delivery canceled"
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return "delivery network error"
	}
	return "delivery request failed"
}

func terminalErrText(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, errServerChanNotConfigured) {
		return "serverchan is not configured"
	}
	return "delivery skipped"
}

func (s *Server) runServerChanRetention() {
	if s == nil || s.pushDB == nil {
		return
	}
	cutoff := time.Now().UTC().Add(-serverChanOutboxRetention).Format(time.RFC3339Nano)
	if _, err := s.pushDB.Exec("DELETE FROM serverchan_push_outbox WHERE (state != 'pending' AND updated_at < ?) OR (state = 'pending' AND created_at < ?)", cutoff, cutoff); err != nil {
		zap.L().Warn("serverchan retention sweep failed", zap.Error(err))
	}
}

type serverChanConfigRequest struct {
	SendKey *string `json:"sendkey,omitempty"`
	Enabled *bool   `json:"enabled,omitempty"`
}

type serverChanConfigResponse struct {
	Configured  bool   `json:"configured"`
	Enabled     bool   `json:"enabled"`
	SendKeyHint string `json:"sendkeyHint,omitempty"`
}

func serverChanConfigPayload(config serverChanConfig, found bool) serverChanConfigResponse {
	if !found {
		return serverChanConfigResponse{}
	}
	return serverChanConfigResponse{
		Configured:  true,
		Enabled:     config.Enabled,
		SendKeyHint: serverChanSendKeyHint(config.SendKey),
	}
}

func (s *Server) handleGetServerChanConfig(w http.ResponseWriter, r *http.Request) {
	user, ok := s.serverChanUser(w, r)
	if !ok {
		return
	}
	config, found, err := s.serverChan.config(user.ID)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "serverchan_unavailable", "phone push is temporarily unavailable")
		return
	}
	writeJSON(w, http.StatusOK, serverChanConfigPayload(config, found))
}

func (s *Server) handleUpdateServerChanConfig(w http.ResponseWriter, r *http.Request) {
	user, ok := s.serverChanUser(w, r)
	if !ok {
		return
	}
	var request serverChanConfigRequest
	if err := readJSON(r, &request); err != nil || (request.SendKey == nil && request.Enabled == nil) {
		writeError(w, http.StatusBadRequest, "invalid_serverchan_config", "invalid phone push configuration")
		return
	}
	if request.SendKey != nil {
		sendKey := strings.TrimSpace(*request.SendKey)
		if !validServerChanSendKey(sendKey) {
			writeError(w, http.StatusBadRequest, "invalid_serverchan_sendkey", "the ServerChan³ SendKey is not valid")
			return
		}
		request.SendKey = &sendKey
	}
	config, err := s.serverChan.update(user.ID, request.SendKey, request.Enabled)
	if errors.Is(err, errServerChanNotConfigured) {
		writeError(w, http.StatusBadRequest, "serverchan_sendkey_required", "a SendKey is required before phone push can be enabled")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "serverchan_unavailable", "phone push is temporarily unavailable")
		return
	}
	// Enabling or disabling changes which upstream streams Cloud observes
	// (ADR-0082).
	s.wakeServerChanInteractions()
	writeJSON(w, http.StatusOK, serverChanConfigPayload(config, true))
}

func (s *Server) handleDeleteServerChanConfig(w http.ResponseWriter, r *http.Request) {
	user, ok := s.serverChanUser(w, r)
	if !ok {
		return
	}
	if err := s.serverChan.delete(user.ID); err != nil {
		writeError(w, http.StatusServiceUnavailable, "serverchan_unavailable", "phone push is temporarily unavailable")
		return
	}
	s.wakeServerChanInteractions()
	writeJSON(w, http.StatusOK, serverChanConfigPayload(serverChanConfig{}, false))
}

func (s *Server) handleTestServerChanPush(w http.ResponseWriter, r *http.Request) {
	user, ok := s.serverChanUser(w, r)
	if !ok {
		return
	}
	config, found, err := s.serverChan.config(user.ID)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "serverchan_unavailable", "phone push is temporarily unavailable")
		return
	}
	if !found {
		writeError(w, http.StatusBadRequest, "serverchan_sendkey_required", "configure a SendKey before sending a test push")
		return
	}
	if s.serverChanDispatcher == nil || s.serverChanDispatcher.sender == nil {
		writeError(w, http.StatusServiceUnavailable, "serverchan_unavailable", "phone push is temporarily unavailable")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), serverChanRequestTimeout)
	defer cancel()
	status, sendErr := s.serverChanDispatcher.sender.Send(ctx, config.SendKey, serverChanOutboxEntry{Title: serverChanTestTitle, Message: serverChanTestMessage})
	if sendErr != nil || status < 200 || status >= 300 {
		zap.L().Warn("serverchan test push failed", zap.String("userID", user.ID), zap.Int("status", status), zap.String("reason", serverChanErrorText(sendErr)))
		writeError(w, http.StatusBadGateway, "serverchan_delivery_failed", "the test push could not be delivered; check the SendKey and try again")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// serverChanUser resolves the authenticated, enabled user for every
// ServerChan³ endpoint.
func (s *Server) serverChanUser(w http.ResponseWriter, r *http.Request) (User, bool) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return User{}, false
	}
	if user.Disabled {
		writeError(w, http.StatusForbidden, "user_disabled", "user is disabled")
		return User{}, false
	}
	if s.serverChan == nil || s.serverChan.db == nil {
		writeError(w, http.StatusServiceUnavailable, "serverchan_unavailable", "phone push requires persistent account storage")
		return User{}, false
	}
	return user, true
}
