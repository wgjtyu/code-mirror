package cloud

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

const notificationHistoryLimit = 200
const notificationTombstoneRetention = 30 * 24 * time.Hour

var notificationKeyPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

type notificationStore struct {
	db *sql.DB
	mu sync.Mutex
}

type notificationHub struct {
	mu          sync.Mutex
	subscribers map[string]map[chan struct{}]struct{}
}

type notificationTarget struct {
	DeviceID    string `json:"deviceId,omitempty"`
	ProjectPath string `json:"projectPath,omitempty"`
	SessionID   string `json:"sessionID,omitempty"`
	MessageID   string `json:"messageID,omitempty"`
}

type Notification struct {
	ID              string              `json:"id"`
	SourceKey       string              `json:"sourceKey"`
	Kind            string              `json:"kind"`
	Title           string              `json:"title"`
	Message         string              `json:"message"`
	Color           string              `json:"color,omitempty"`
	Target          *notificationTarget `json:"target,omitempty"`
	ReadAt          *time.Time          `json:"readAt,omitempty"`
	DeletedAt       *time.Time          `json:"deletedAt,omitempty"`
	CreatedRevision int64               `json:"createdRevision"`
	CreatedAt       time.Time           `json:"createdAt"`
}

type createNotificationRequest struct {
	SourceKey string              `json:"sourceKey"`
	Kind      string              `json:"kind"`
	Title     string              `json:"title"`
	Message   string              `json:"message"`
	Color     string              `json:"color"`
	Target    *notificationTarget `json:"target"`
}

// createNotificationOptions carries delivery decisions that never come from a
// request body, so clients cannot widen their own delivery scope.
type createNotificationOptions struct {
	// interactionWebPush enqueues browser Web Push delivery for interaction
	// notifications inside the same transaction (ADR-0083).
	interactionWebPush bool
	// suppressPush 只建行不入队任何推送（浏览器在线时自行建行，ADR-0099）。
	suppressPush bool
	// lastDeviceWebPush 只给用户最后使用的订阅入队 Web Push（ADR-0099）。
	lastDeviceWebPush bool
}

type notificationRevisionRequest struct {
	ThroughRevision *int64 `json:"throughRevision"`
}

// browserCreateNotificationOptions 计算浏览器建行时的推送选项（ADR-0099、
// ADR-0109）：交互通知（审批、提问）与 Pi 完成通知只建行不推送，推送由 Agent
// 上报路径在用户不在场时补发；其他类型（分享等）保持原有行为。
func browserCreateNotificationOptions(request createNotificationRequest, webPushEnabled bool) createNotificationOptions {
	if isInteractionNotificationSourceKey(request.SourceKey) || isPiNotifyTaskSourceKey(request.SourceKey) {
		return createNotificationOptions{suppressPush: true}
	}
	return createNotificationOptions{interactionWebPush: webPushEnabled}
}

// isPiNotifyTaskSourceKey 识别 Web 直连路径写入的 Pi 完成通知行。
func isPiNotifyTaskSourceKey(sourceKey string) bool {
	return strings.HasPrefix(sourceKey, "task:pi-notify:")
}

var errNotificationNotFound = errors.New("notification not found")

func newNotificationStore(db *sql.DB) *notificationStore {
	return &notificationStore{db: db}
}

func newNotificationHub() *notificationHub {
	return &notificationHub{subscribers: make(map[string]map[chan struct{}]struct{})}
}

func (h *notificationHub) subscribe(userID string) (chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	h.mu.Lock()
	if h.subscribers[userID] == nil {
		h.subscribers[userID] = make(map[chan struct{}]struct{})
	}
	h.subscribers[userID][ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		if subscribers := h.subscribers[userID]; subscribers != nil {
			delete(subscribers, ch)
			if len(subscribers) == 0 {
				delete(h.subscribers, userID)
			}
		}
		h.mu.Unlock()
	}
}

func (h *notificationHub) publish(userID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subscribers[userID] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (s *notificationStore) snapshot(userID string) ([]Notification, int, int64, error) {
	if s.db == nil {
		return nil, 0, 0, errors.New("notifications unavailable")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return nil, 0, 0, err
	}
	defer tx.Rollback()
	rows, err := tx.Query(`SELECT id, source_key, kind, title, message, COALESCE(color, ''), device_id, project_path, session_id, message_id, read_at, deleted_at, created_revision, created_at
FROM notifications WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_revision DESC LIMIT ?`, userID, notificationHistoryLimit)
	if err != nil {
		return nil, 0, 0, err
	}
	defer rows.Close()
	notifications := make([]Notification, 0)
	for rows.Next() {
		notification, err := scanNotification(rows)
		if err != nil {
			return nil, 0, 0, err
		}
		notifications = append(notifications, notification)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, 0, err
	}
	var unreadCount int
	if err := tx.QueryRow("SELECT COUNT(*) FROM notifications WHERE user_id = ? AND deleted_at IS NULL AND read_at IS NULL", userID).Scan(&unreadCount); err != nil {
		return nil, 0, 0, err
	}
	revision, err := revisionTx(tx, userID)
	if err != nil {
		return nil, 0, 0, err
	}
	if err := tx.Commit(); err != nil {
		return nil, 0, 0, err
	}
	return notifications, unreadCount, revision, nil
}

func (s *notificationStore) revision(userID string) (int64, error) {
	var revision int64
	err := s.db.QueryRow("SELECT revision FROM notification_revisions WHERE user_id = ?", userID).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return revision, err
}

func (s *notificationStore) create(userID string, request createNotificationRequest, options createNotificationOptions) (Notification, bool, int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return Notification{}, false, 0, err
	}
	defer tx.Rollback()
	notification, created, revision, err := s.createTx(tx, userID, request, options)
	if err != nil {
		return Notification{}, false, 0, err
	}
	if !created {
		if err := tx.Rollback(); err != nil {
			return Notification{}, false, 0, err
		}
		current, err := s.revision(userID)
		return notification, false, current, err
	}
	if err := tx.Commit(); err != nil {
		return Notification{}, false, 0, err
	}
	return notification, true, revision, nil
}

// createTx inserts (or matches an existing) notification using the caller-owned
// transaction. Callers that need to bundle the notification with additional
// state (for example the idle Web Push outbox) pass an open transaction here so
// the notification, revision bump, collapse, and outbox row commit together.
func (s *notificationStore) createTx(tx *sql.Tx, userID string, request createNotificationRequest, options createNotificationOptions) (Notification, bool, int64, error) {
	if s.db == nil {
		return Notification{}, false, 0, errors.New("notifications unavailable")
	}
	// Acquire the write snapshot before testing the unique key. A deferred read
	// transaction can otherwise fail with SQLITE_BUSY_SNAPSHOT under contention.
	revision, err := nextNotificationRevision(tx, userID)
	if err != nil {
		return Notification{}, false, 0, err
	}
	token, err := randomToken()
	if err != nil {
		return Notification{}, false, 0, err
	}
	now := time.Now().UTC()
	notification := Notification{ID: "notification_" + token[:16], SourceKey: request.SourceKey, Kind: request.Kind, Title: request.Title, Message: request.Message, Color: request.Color, Target: request.Target, CreatedRevision: revision, CreatedAt: now}
	result, err := tx.Exec(`INSERT INTO notifications (id, user_id, source_key, kind, title, message, color, device_id, project_path, session_id, message_id, created_revision, created_at)
	VALUES (?, ?, ?, ?, ?, ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), ?, ?) ON CONFLICT(user_id, source_key) DO NOTHING`, notification.ID, userID, notification.SourceKey, notification.Kind, notification.Title, notification.Message, notification.Color, targetField(request.Target, func(t *notificationTarget) string { return t.DeviceID }), targetField(request.Target, func(t *notificationTarget) string { return t.ProjectPath }), targetField(request.Target, func(t *notificationTarget) string { return t.SessionID }), targetField(request.Target, func(t *notificationTarget) string { return t.MessageID }), revision, now.Format(time.RFC3339Nano))
	if err != nil {
		return Notification{}, false, 0, err
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return Notification{}, false, 0, err
	}
	if inserted == 0 {
		// The caller is responsible for committing/rolling back this transaction.
		// We must look up the existing notification in a separate transaction.
		existing, found, lookupErr := notificationBySourceKeyDB(s.db, userID, request.SourceKey)
		if lookupErr != nil || !found {
			return Notification{}, false, 0, lookupErr
		}
		return existing, false, existing.CreatedRevision, nil
	}
	if _, err := tx.Exec("DELETE FROM notifications WHERE user_id = ? AND deleted_at IS NOT NULL AND deleted_at < ?", userID, now.Add(-notificationTombstoneRetention).Format(time.RFC3339Nano)); err != nil {
		return Notification{}, false, 0, err
	}
	if err := collapseTaskNotificationsTx(tx, userID, notification); err != nil {
		return Notification{}, false, 0, err
	}
	if _, err := tx.Exec(`UPDATE notifications SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL AND id IN (
SELECT id FROM notifications WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_revision DESC LIMIT -1 OFFSET ?
)`, now.Format(time.RFC3339Nano), userID, userID, notificationHistoryLimit); err != nil {
		return Notification{}, false, 0, err
	}
	// Snapshot the new notification into the ServerChan³ phone push outbox in
	// the same transaction, but only while the user's channel is enabled
	// (ADR-0082). Duplicate notifications never reach this point.
	// suppressPush 的行（浏览器在线时自行创建）不附带任何推送（ADR-0099）。
	if !options.suppressPush {
		if _, err := enqueueServerChanTx(tx, userID, notification); err != nil {
			return Notification{}, false, 0, err
		}
		if options.lastDeviceWebPush {
			if _, err := enqueueLastDeviceOutboxTx(tx, userID, notification); err != nil {
				return Notification{}, false, 0, err
			}
		} else if options.interactionWebPush && isInteractionNotificationSourceKey(notification.SourceKey) {
			// Interaction notifications also reach browser Web Push subscriptions,
			// independent of any initiating session (ADR-0083).
			if _, err := enqueueInteractionOutboxTx(tx, userID, notification); err != nil {
				return Notification{}, false, 0, err
			}
		}
	}
	return notification, true, revision, nil
}

func collapseTaskNotificationsTx(tx *sql.Tx, userID string, inserted Notification) error {
	if inserted.Target == nil {
		return nil
	}
	deviceID := inserted.Target.DeviceID
	sessionID := inserted.Target.SessionID
	if deviceID == "" || sessionID == "" {
		return nil
	}
	if !strings.HasPrefix(inserted.SourceKey, "task:") {
		return nil
	}
	_, err := tx.Exec(`UPDATE notifications SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL AND id != ? AND source_key GLOB 'task:*' AND device_id = ? AND session_id = ?`,
		inserted.CreatedAt.Format(time.RFC3339Nano), userID, inserted.ID, deviceID, sessionID)
	return err
}

func (s *notificationStore) markRead(userID string, throughRevision int64) (int64, bool, error) {
	return s.write(userID, func(tx *sql.Tx) (bool, error) {
		result, err := tx.Exec("UPDATE notifications SET read_at = ? WHERE user_id = ? AND deleted_at IS NULL AND read_at IS NULL AND created_revision <= ?", time.Now().UTC().Format(time.RFC3339Nano), userID, throughRevision)
		if err != nil {
			return false, err
		}
		count, err := result.RowsAffected()
		return count > 0, err
	})
}

func (s *notificationStore) delete(userID string, id string) (int64, error) {
	revision, changed, err := s.write(userID, func(tx *sql.Tx) (bool, error) {
		result, err := tx.Exec("UPDATE notifications SET deleted_at = ? WHERE user_id = ? AND id = ? AND deleted_at IS NULL", time.Now().UTC().Format(time.RFC3339Nano), userID, id)
		if err != nil {
			return false, err
		}
		count, err := result.RowsAffected()
		return count > 0, err
	})
	if err != nil {
		return 0, err
	}
	if !changed {
		return 0, errNotificationNotFound
	}
	return revision, nil
}

func (s *notificationStore) clear(userID string, throughRevision int64) (int64, bool, error) {
	return s.write(userID, func(tx *sql.Tx) (bool, error) {
		result, err := tx.Exec("UPDATE notifications SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL AND created_revision <= ?", time.Now().UTC().Format(time.RFC3339Nano), userID, throughRevision)
		if err != nil {
			return false, err
		}
		count, err := result.RowsAffected()
		return count > 0, err
	})
}

func (s *notificationStore) write(userID string, operation func(*sql.Tx) (bool, error)) (int64, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return 0, false, err
	}
	defer tx.Rollback()
	changed, err := operation(tx)
	if err != nil || !changed {
		return 0, changed, err
	}
	revision, err := nextNotificationRevision(tx, userID)
	if err != nil {
		return 0, false, err
	}
	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	return revision, true, nil
}

func notificationBySourceKey(tx *sql.Tx, userID string, sourceKey string) (Notification, bool, error) {
	row := tx.QueryRow(`SELECT id, source_key, kind, title, message, COALESCE(color, ''), device_id, project_path, session_id, message_id, read_at, deleted_at, created_revision, created_at FROM notifications WHERE user_id = ? AND source_key = ?`, userID, sourceKey)
	notification, err := scanNotification(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Notification{}, false, nil
	}
	return notification, err == nil, err
}

func notificationBySourceKeyDB(db *sql.DB, userID string, sourceKey string) (Notification, bool, error) {
	row := db.QueryRow(`SELECT id, source_key, kind, title, message, COALESCE(color, ''), device_id, project_path, session_id, message_id, read_at, deleted_at, created_revision, created_at FROM notifications WHERE user_id = ? AND source_key = ?`, userID, sourceKey)
	notification, err := scanNotification(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Notification{}, false, nil
	}
	return notification, err == nil, err
}

type notificationScanner interface{ Scan(...any) error }

func scanNotification(scanner notificationScanner) (Notification, error) {
	var notification Notification
	var deviceID, projectPath, sessionID, messageID sql.NullString
	var readAt, deletedAt sql.NullString
	var createdAt string
	if err := scanner.Scan(&notification.ID, &notification.SourceKey, &notification.Kind, &notification.Title, &notification.Message, &notification.Color, &deviceID, &projectPath, &sessionID, &messageID, &readAt, &deletedAt, &notification.CreatedRevision, &createdAt); err != nil {
		return Notification{}, err
	}
	notification.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt)
	if readAt.Valid {
		value, _ := time.Parse(time.RFC3339Nano, readAt.String)
		notification.ReadAt = &value
	}
	if deletedAt.Valid {
		value, _ := time.Parse(time.RFC3339Nano, deletedAt.String)
		notification.DeletedAt = &value
	}
	if deviceID.Valid || projectPath.Valid || sessionID.Valid || messageID.Valid {
		notification.Target = &notificationTarget{DeviceID: deviceID.String, ProjectPath: projectPath.String, SessionID: sessionID.String, MessageID: messageID.String}
	}
	return notification, nil
}

func revisionTx(tx *sql.Tx, userID string) (int64, error) {
	var revision int64
	err := tx.QueryRow("SELECT revision FROM notification_revisions WHERE user_id = ?", userID).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return revision, err
}

func nextNotificationRevision(tx *sql.Tx, userID string) (int64, error) {
	if _, err := tx.Exec("INSERT INTO notification_revisions (user_id, revision) VALUES (?, 0) ON CONFLICT(user_id) DO NOTHING", userID); err != nil {
		return 0, err
	}
	if _, err := tx.Exec("UPDATE notification_revisions SET revision = revision + 1 WHERE user_id = ?", userID); err != nil {
		return 0, err
	}
	return revisionTx(tx, userID)
}

func targetField(target *notificationTarget, get func(*notificationTarget) string) string {
	if target == nil {
		return ""
	}
	return get(target)
}

func (s *Server) handleListNotifications(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok || user.ID == "" || s.notifications == nil || s.notifications.db == nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications require persistent account storage")
		return
	}
	notifications, unreadCount, revision, err := s.notifications.snapshot(user.ID)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications are temporarily unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"notifications": notifications, "unreadCount": unreadCount, "revision": revision})
}

func (s *Server) handleCreateNotification(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok || user.ID == "" || s.notifications == nil || s.notifications.db == nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications require persistent account storage")
		return
	}
	var request createNotificationRequest
	if err := readJSON(r, &request); err != nil || !validNotificationRequest(&request) {
		writeError(w, http.StatusBadRequest, "invalid_notification", "invalid notification request")
		return
	}
	notification, created, revision, err := s.notifications.create(user.ID, request, browserCreateNotificationOptions(request, s.config.WebPushEnabled()))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications are temporarily unavailable")
		return
	}
	if created {
		s.notificationEvents.publish(user.ID)
		s.wakeServerChanDispatcher()
		s.wakeDispatcher()
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, map[string]any{"created": created, "notification": notification, "revision": revision})
}

func (s *Server) handleReadNotifications(w http.ResponseWriter, r *http.Request) {
	user, request, ok := s.notificationRevisionRequest(w, r)
	if !ok {
		return
	}
	revision, changed, err := s.notifications.markRead(user.ID, *request.ThroughRevision)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications are temporarily unavailable")
		return
	}
	if changed {
		s.notificationEvents.publish(user.ID)
	} else if revision, err = s.notifications.revision(user.ID); err != nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications are temporarily unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revision": revision, "changed": changed})
}

func (s *Server) handleDeleteNotification(w http.ResponseWriter, r *http.Request) {
	user, ok := s.notificationUserForRequest(w, r)
	if !ok {
		return
	}
	revision, err := s.notifications.delete(user.ID, r.PathValue("id"))
	if errors.Is(err, errNotificationNotFound) {
		writeError(w, http.StatusNotFound, "notification_not_found", "notification not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications are temporarily unavailable")
		return
	}
	s.notificationEvents.publish(user.ID)
	writeJSON(w, http.StatusOK, map[string]any{"revision": revision})
}

func (s *Server) handleClearNotifications(w http.ResponseWriter, r *http.Request) {
	user, ok := s.notificationUserForRequest(w, r)
	if !ok {
		return
	}
	throughRevision, err := parseNotificationRevision(r.URL.Query().Get("throughRevision"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_notification", "invalid throughRevision")
		return
	}
	revision, changed, err := s.notifications.clear(user.ID, throughRevision)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications are temporarily unavailable")
		return
	}
	if changed {
		s.notificationEvents.publish(user.ID)
	} else if revision, err = s.notifications.revision(user.ID); err != nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications are temporarily unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revision": revision, "changed": changed})
}

func (s *Server) notificationRevisionRequest(w http.ResponseWriter, r *http.Request) (User, notificationRevisionRequest, bool) {
	user, ok := s.notificationUserForRequest(w, r)
	if !ok {
		return User{}, notificationRevisionRequest{}, false
	}
	var request notificationRevisionRequest
	if err := readJSON(r, &request); err != nil || request.ThroughRevision == nil || *request.ThroughRevision < 0 {
		writeError(w, http.StatusBadRequest, "invalid_notification", "invalid throughRevision")
		return User{}, notificationRevisionRequest{}, false
	}
	return user, request, true
}

func (s *Server) notificationUserForRequest(w http.ResponseWriter, r *http.Request) (User, bool) {
	user, ok := s.currentUser(r)
	if !ok || user.ID == "" || s.notifications == nil || s.notifications.db == nil {
		writeError(w, http.StatusServiceUnavailable, "notifications_unavailable", "notifications require persistent account storage")
		return User{}, false
	}
	return user, true
}

func validNotificationRequest(request *createNotificationRequest) bool {
	request.SourceKey = strings.TrimSpace(request.SourceKey)
	request.Kind = strings.TrimSpace(request.Kind)
	request.Title = strings.TrimSpace(request.Title)
	request.Message = strings.TrimSpace(request.Message)
	request.Color = strings.TrimSpace(request.Color)
	if !notificationKeyPattern.MatchString(request.SourceKey) || !validNotificationKind(request.Kind) || request.Title == "" || len(request.Title) > 200 || len(request.Message) > 4000 || !validNotificationColor(request.Color) {
		return false
	}
	return validNotificationTarget(request.Target)
}

func validNotificationKind(kind string) bool {
	return kind == "info" || kind == "success" || kind == "warning" || kind == "error"
}

func validNotificationColor(color string) bool {
	if color == "" {
		return true
	}
	for _, value := range []string{"gray", "red", "pink", "grape", "violet", "indigo", "blue", "cyan", "teal", "green", "lime", "yellow", "orange"} {
		if color == value {
			return true
		}
	}
	return false
}

func validNotificationTarget(target *notificationTarget) bool {
	if target == nil {
		return true
	}
	if target.DeviceID == "" && target.ProjectPath == "" && target.SessionID == "" && target.MessageID == "" {
		return false
	}
	return validTargetValue(target.DeviceID, 256) && validTargetValue(target.ProjectPath, 1024) && validTargetValue(target.SessionID, 256) && validTargetValue(target.MessageID, 256)
}

func validTargetValue(value string, limit int) bool {
	return len(value) <= limit && !strings.ContainsAny(value, "\x00\r\n")
}

func parseNotificationRevision(value string) (int64, error) {
	var revision int64
	if value == "" {
		return 0, errors.New("missing revision")
	}
	if _, err := fmt.Sscan(value, &revision); err != nil || revision < 0 || fmt.Sprint(revision) != value {
		return 0, errors.New("invalid revision")
	}
	return revision, nil
}

func (s *Server) handleNotificationEvents(w http.ResponseWriter, r *http.Request) {
	user, ok := s.notificationUserForRequest(w, r)
	if !ok {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming_unavailable", "streaming is not supported")
		return
	}
	events, release := s.notificationEvents.subscribe(user.ID)
	defer release()
	writeNotificationSSEHeaders(w)
	if !s.writeNotificationRevision(w, flusher, user.ID) {
		return
	}
	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-events:
			if !s.writeNotificationRevision(w, flusher, user.ID) {
				return
			}
		case <-keepalive.C:
			_, _ = fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
		}
	}
}

func writeNotificationSSEHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
}

func (s *Server) writeNotificationRevision(w http.ResponseWriter, flusher http.Flusher, userID string) bool {
	revision, err := s.notifications.revision(userID)
	if err != nil {
		return false
	}
	body, _ := json.Marshal(map[string]int64{"revision": revision})
	_, _ = fmt.Fprintf(w, "event: revision\ndata: %s\n\n", body)
	flusher.Flush()
	return true
}
