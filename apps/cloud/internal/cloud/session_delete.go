package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

const sessionDeleteTimeout = 60 * time.Second

// errSessionBusy maps an upstream 409 to the caller's "session busy" response
// (HTTP 409). Other upstream responses are mapped to errSessionBusy, tunnel
// transport errors, or 503 offline by the HTTP handler; this error is reserved
// for confirmed busy/retry states.
var errSessionBusy = errors.New("session is busy or in retry state")

// sessionDeletionTombstone is the durable authorization snapshot recorded
// when a deletion commits. It allows idempotent authorized retries without
// leaking the tombstone's existence to unauthorized callers.
type sessionDeletionTombstone struct {
	DeviceID            string
	ProjectID           string
	SessionOwnerUserID  string
	DeviceOwnerUserID   string
	DeletedByUserID     string
	ConfirmedSessionIDs []string
}

// tombstoneAuthSnapshot returns the durable authorization fields for an
// already-tombstoned root session. The caller uses these to decide whether a
// retry is authorized (and therefore whether to return a deterministic
// success) without revealing the tombstone's existence to unauthorized
// callers.
func (s *Server) tombstoneAuthSnapshot(rootID string) (*sessionDeletionTombstone, error) {
	if s.resources == nil || s.resources.db == nil {
		return nil, nil
	}
	var (
		deviceID, projectID, sessionOwner, deviceOwner, deletedBy, confirmedText string
	)
	err := s.resources.db.QueryRow(`
SELECT device_id, project_id, COALESCE(session_owner_user_id, ''), COALESCE(device_owner_user_id, ''), COALESCE(deleted_by_user_id, ''), confirmed_session_ids
FROM session_deletion_tombstones WHERE session_id = ?`, rootID).
		Scan(&deviceID, &projectID, &sessionOwner, &deviceOwner, &deletedBy, &confirmedText)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &sessionDeletionTombstone{
		DeviceID:            deviceID,
		ProjectID:           projectID,
		SessionOwnerUserID:  sessionOwner,
		DeviceOwnerUserID:   deviceOwner,
		DeletedByUserID:     deletedBy,
		ConfirmedSessionIDs: splitNonEmpty(confirmedText, ","),
	}, nil
}

// authorizeTombstoneRetry decides whether `user` may receive a deterministic
// success on a retry of an already-tombstoned session. Allowed:
//   - the original successful deleter (deletedBy)
//   - the device owner recorded at delete time (if still the device's owner)
//   - any current effective operator for the tombstone's device/project scope
//   - any current active admin
//
// All other callers see an indistinguishable 404 from the HTTP handler.
func (s *Server) authorizeTombstoneRetry(user User, tomb *sessionDeletionTombstone) bool {
	if tomb == nil || user.ID == "" {
		return false
	}
	if tomb.DeletedByUserID != "" && tomb.DeletedByUserID == user.ID {
		return true
	}
	if tomb.DeviceOwnerUserID != "" && tomb.DeviceOwnerUserID == user.ID {
		if s.devices.deviceOwnerMatches(tomb.DeviceID, user.ID) {
			return true
		}
	}
	if s.isActiveAdmin(user) {
		return true
	}
	if tomb.ProjectID != "" && s.canAccessProject(user, tomb.ProjectID, resourceRoleOperator) {
		return true
	}
	if tomb.DeviceID != "" && s.canAccessDevice(user, tomb.DeviceID, resourceRoleOperator) {
		return true
	}
	return false
}

// deleteSession performs the canonical Cloud-initiated session deletion:
//
//  1. Resolves the session to its device and acquires the Pi operation and
//     per-device locks.
//  2. Re-authorizes the freshly loaded session against the caller.
//  3. Issues DELETE /session/{id} upstream via the Agent tunnel WITHOUT
//     holding deviceLifecycleMu.
//  4. Acquires deviceLifecycleMu BEFORE the post-RPC session reload and
//     authorization check, then holds it through delivery locks, notification
//     locks, and the final cleanup transaction. This prevents grant
//     create/revoke/update (which also take lifecycleMu) from racing the
//     authorization-to-commit window.
//  5. Returns the deletion result so the caller can publish targeted events
//     only after commit.
//
// Lock ordering: Pi operation lock -> device lock -> deviceLifecycleMu ->
// delivery locks -> notifications.mu -> tx.
//
// Authorized upstream 404 is treated as local cleanup success; other
// transport / busy / retry responses are mapped by the HTTP handler.
func (s *Server) deleteSession(ctx context.Context, user User, rootID string) (sessionDeletionResult, error) {
	var result sessionDeletionResult
	if s == nil || s.resources == nil {
		return result, errors.New("session deletion requires resource store")
	}

	preDeviceID := ""
	preProjectID := ""

	pre, err := s.resources.sessionByID(rootID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			tomb, terr := s.tombstoneAuthSnapshot(rootID)
			if terr != nil {
				return result, terr
			}
			if tomb == nil {
				return result, sql.ErrNoRows
			}
			preDeviceID = tomb.DeviceID
			preProjectID = tomb.ProjectID
		} else {
			return result, err
		}
	} else {
		preDeviceID = pre.DeviceID
		preProjectID = pre.ProjectID
	}

	if preDeviceID == "" {
		return result, sql.ErrNoRows
	}

	releaseOperation, err := s.piOperationLocks.lockContext(ctx, preDeviceID)
	if err != nil {
		return result, err
	}
	defer releaseOperation()

	releaseDevice, err := s.deviceLocks.lockContext(ctx, preDeviceID)
	if err != nil {
		return result, err
	}
	defer releaseDevice()

	fresh, err := s.resources.sessionByID(rootID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			tomb, terr := s.tombstoneAuthSnapshot(rootID)
			if terr != nil {
				return result, terr
			}
			if tomb == nil {
				return result, sql.ErrNoRows
			}
			if !s.authorizeTombstoneRetry(user, tomb) {
				return result, sql.ErrNoRows
			}
			result.RootID = rootID
			result.DeviceID = tomb.DeviceID
			result.ProjectID = tomb.ProjectID
			if len(tomb.ConfirmedSessionIDs) > 0 {
				result.SessionIDs = tomb.ConfirmedSessionIDs
			} else {
				result.SessionIDs = []string{rootID}
			}
			return result, nil
		}
		return result, err
	}
	if fresh.DeviceID != preDeviceID {
		return result, sql.ErrNoRows
	}
	if !s.canAccessSession(user, fresh.ID, resourceRoleOperator) {
		return result, sql.ErrNoRows
	}

	upstreamOK, upstreamIDs, upstreamErr := s.upstreamDeleteSession(ctx, fresh)
	if upstreamErr != nil {
		return result, upstreamErr
	}
	if !upstreamOK {
		return result, errSessionBusy
	}

	s.deviceLifecycleMu.Lock()
	defer s.deviceLifecycleMu.Unlock()

	postFresh, postErr := s.resources.sessionByID(rootID)
	if postErr != nil {
		if errors.Is(postErr, sql.ErrNoRows) {
			return result, sql.ErrNoRows
		}
		return result, postErr
	}
	if postFresh.DeviceID != preDeviceID {
		return result, sql.ErrNoRows
	}
	if s.auth.db != nil {
		current, err := s.auth.getUser(user.ID)
		if err != nil || current.ID == "" || current.Disabled {
			return result, sql.ErrNoRows
		}
		user = current
	}
	if !s.canAccessSession(user, postFresh.ID, resourceRoleOperator) {
		return result, sql.ErrNoRows
	}

	preliminary, err := s.resources.beginPreliminaryDelete(ctx, rootID, preDeviceID)
	if err != nil {
		return result, err
	}
	if len(preliminary.recursiveIDs) == 0 {
		return result, sql.ErrNoRows
	}

	if !s.devices.active(preDeviceID) {
		return result, errors.New("device is no longer active")
	}

	cloudKnownSet := make(map[string]struct{}, len(preliminary.recursiveIDs)+1)
	for _, id := range preliminary.recursiveIDs {
		cloudKnownSet[id] = struct{}{}
	}
	if rootID != "" {
		cloudKnownSet[rootID] = struct{}{}
	}
	var validatedAgentIDs []string
	var unknownAgentIDs []string
	for _, id := range upstreamIDs {
		if _, ok := validCanonicalSessionID(id); !ok {
			continue
		}
		if _, known := cloudKnownSet[id]; known {
			validatedAgentIDs = append(validatedAgentIDs, id)
			continue
		}
		session, err := s.resources.sessionByID(id)
		if err == nil && session.DeviceID == preDeviceID {
			validatedAgentIDs = append(validatedAgentIDs, id)
		} else {
			unknownAgentIDs = append(unknownAgentIDs, id)
		}
	}

	sessionIDs := unionCanonicalIDs(nil, validatedAgentIDs, rootID)
	if len(validatedAgentIDs) == 0 {
		// Agent 未返回任何确认 ID（幂等 404 路径或旧版 Agent）时才回退到
		// Cloud 侧递归树。否则以 Agent 确认集合为准：Cloud 的 parent_id
		// 可能过期，直接取并集会误删仍存活会话的元数据，其 tombstone
		// 还会永久阻止它被重新登记。
		sessionIDs = unionCanonicalIDs(preliminary.recursiveIDs, nil, rootID)
	}

	lockedSubscriptionIDs := []string{}
	for attempts := 0; attempts < 8; attempts++ {
		if err := ctx.Err(); err != nil {
			return result, err
		}

		watchIDs, err := s.collectAffectedWatchIDs(ctx, sessionIDs, preDeviceID)
		if err != nil {
			return result, err
		}
		notificationIDs, err := s.collectAffectedNotificationIDs(ctx, sessionIDs, preDeviceID)
		if err != nil {
			return result, err
		}
		discoveredSubscriptionIDs, err := s.collectOutboxSubscriptionIDs(ctx, watchIDs, notificationIDs)
		if err != nil {
			return result, err
		}
		lockedSubscriptionIDs = unionStrings(lockedSubscriptionIDs, discoveredSubscriptionIDs)

		unlockDeliveries := s.deliveryLocks.lockMany(lockedSubscriptionIDs)
		s.notifications.mu.Lock()

		watchIDs, err = s.collectAffectedWatchIDs(ctx, sessionIDs, preDeviceID)
		if err != nil {
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		notificationIDs, err = s.collectAffectedNotificationIDs(ctx, sessionIDs, preDeviceID)
		if err != nil {
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		stableSubscriptionIDs, err := s.collectOutboxSubscriptionIDs(ctx, watchIDs, notificationIDs)
		if err != nil {
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		if !stringSliceSubset(stableSubscriptionIDs, lockedSubscriptionIDs) {
			lockedSubscriptionIDs = unionStrings(lockedSubscriptionIDs, stableSubscriptionIDs)
			s.notifications.mu.Unlock()
			unlockDeliveries()
			continue
		}

		tx, err := s.resources.db.BeginTx(ctx, nil)
		if err != nil {
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		deleted, err := s.resources.deleteSessionResourcesTx(ctx, tx, rootID, preDeviceID, postFresh, user.ID, sessionIDs, watchIDs, notificationIDs)
		if err != nil {
			_ = tx.Rollback()
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		deleted.LockedSubscriptionIDs = lockedSubscriptionIDs
		if err := tx.Commit(); err != nil {
			_ = tx.Rollback()
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		s.notifications.mu.Unlock()
		unlockDeliveries()
		result = deleted
		if len(unknownAgentIDs) > 0 {
			result.SessionIDs = unionStrings(sessionIDs, unknownAgentIDs)
		}
		_ = preProjectID
		return result, nil
	}
	return result, errors.New("session deletion push state did not stabilize")
}

func unionStrings(left, right []string) []string {
	seen := make(map[string]struct{}, len(left)+len(right))
	for _, id := range left {
		if id != "" {
			seen[id] = struct{}{}
		}
	}
	for _, id := range right {
		if id != "" {
			seen[id] = struct{}{}
		}
	}
	result := make([]string, 0, len(seen))
	for id := range seen {
		result = append(result, id)
	}
	sortStrings(result)
	return result
}

func stringSliceSubset(subset, superset []string) bool {
	available := make(map[string]struct{}, len(superset))
	for _, value := range superset {
		available[value] = struct{}{}
	}
	for _, value := range subset {
		if _, ok := available[value]; !ok {
			return false
		}
	}
	return true
}

// unionCanonicalIDs returns the deduplicated, canonical-ID-validated union of
// Cloud-known recursive IDs and Agent-confirmed IDs. Invalid IDs are dropped
// so the dependent cleanup, tombstone writes, and result payload never contain
// garbage. The rootID is always included so the tombstone write for the root
// is never lost.
func unionCanonicalIDs(cloudKnown []string, agentConfirmed []string, rootID string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(cloudKnown)+len(agentConfirmed))
	for _, id := range cloudKnown {
		if _, ok := validCanonicalSessionID(id); !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	for _, id := range agentConfirmed {
		if _, ok := validCanonicalSessionID(id); !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	if rootID != "" {
		if _, ok := validCanonicalSessionID(rootID); ok {
			if _, dup := seen[rootID]; !dup {
				out = append(out, rootID)
				seen[rootID] = struct{}{}
			}
		}
	}
	return out
}

// validCanonicalSessionID accepts OpenCode canonical deletion IDs and the
// separately namespaced Pi session IDs.
func validCanonicalSessionID(id string) (string, bool) {
	if id == "" {
		return "", false
	}
	if isPiSessionID(id) {
		return id, true
	}
	if _, ok := protocol.IsCanonicalSessionDeletePath("/session/" + id); !ok {
		return "", false
	}
	return id, true
}

// upstreamDeleteSession calls the canonical Agent DELETE /session/{id} and
// returns:
//   - ok: whether the deletion succeeded (or was already gone / 404)
//   - confirmedIDs: the Agent-returned deleted session IDs, if any
//   - err: a retryable failure (tunnel error, unexpected 5xx, etc.)
//
// An authorized upstream 404 is treated as local cleanup success: the Agent
// already deleted the session (or never knew about it), and Cloud still needs
// to clean up its own metadata and tombstone the ID so a stale upsert cannot
// recreate it.
func (s *Server) upstreamDeleteSession(ctx context.Context, session sessionResource) (bool, []string, error) {
	tunnel := s.tunnels.get(session.DeviceID)
	if tunnel == nil {
		return false, nil, errors.New("agent is offline")
	}
	piNativeID := ""
	request := protocol.Envelope{
		Method:      http.MethodDelete,
		Path:        "/session/" + session.ID,
		ProjectPath: session.Directory,
		CloudOrigin: true,
		Target:      protocol.RouteTargetOpencode,
	}
	if isPiSessionID(session.ID) {
		meta, err := s.piSessionByID(session.ID)
		if err != nil || meta.DeviceID != session.DeviceID || meta.Cwd != session.Directory {
			return false, nil, sql.ErrNoRows
		}
		piNativeID = meta.NativeID
		body, err := json.Marshal(protocol.PiAgentCommand{Operation: protocol.PiOpSessionDelete, Cwd: meta.Cwd, NativeID: meta.NativeID})
		if err != nil {
			return false, nil, err
		}
		request = protocol.Envelope{
			Type:        protocol.MessageTypeRequest,
			Method:      http.MethodPost,
			Path:        "/cm/coding-agent",
			ProjectPath: meta.Cwd,
			ProjectID:   meta.ProjectID,
			CloudOrigin: true,
			Target:      protocol.RouteTargetPi,
			Body:        body,
			TimeoutMS:   30000,
		}
	}
	response, err := tunnel.request(ctx, request)
	if err != nil {
		return false, nil, err
	}
	if response.OK {
		if isPiSessionID(session.ID) {
			var result protocol.PiSessionCloseResult
			if err := json.Unmarshal(response.Body, &result); err != nil || !result.Ok || result.SessionID != piNativeID {
				return false, nil, errors.New("invalid Pi session.delete response")
			}
			return true, []string{session.ID}, nil
		}
		confirmed := parseConfirmedDeletedIDs(response)
		return true, confirmed, nil
	}
	if response.Status == http.StatusNotFound {
		// Authorized 404 = session was already gone upstream. Cloud still
		// cleans up its own metadata and writes the durable tombstone.
		return true, nil, nil
	}
	if response.Status == http.StatusTooManyRequests {
		// 429 must be checked BEFORE 409 so it stays reachable. The HTTP
		// handler maps errSessionRetryTooMany to 429 distinctly.
		return false, nil, errSessionRetryTooMany
	}
	if response.Status == http.StatusConflict {
		// Confirmed busy: surface as 409 only.
		return false, nil, errSessionBusy
	}
	return false, nil, newUpstreamSessionDeleteError(response)
}

// errSessionRetryTooMany is mapped to 429 by the HTTP handler (req #11:
// "preserve 429").
var errSessionRetryTooMany = errors.New("session retry-after limit reached")

// upstreamSessionDeleteError 携带 Agent 返回的失败原因，HTTP 处理器据此
// 向调用方展示真实错误消息，而不是通用的 "session deletion failed"。
type upstreamSessionDeleteError struct {
	status  int
	message string
}

func (e *upstreamSessionDeleteError) Error() string {
	return fmt.Sprintf("upstream session deletion failed (status %d): %s", e.status, e.message)
}

// upstreamDeleteMessageMaxLen 限制透传给前端的上游错误消息长度。
const upstreamDeleteMessageMaxLen = 300

func newUpstreamSessionDeleteError(response protocol.Envelope) *upstreamSessionDeleteError {
	message := strings.TrimSpace(response.Error)
	if message == "" {
		message = fmt.Sprintf("agent returned status %d", response.Status)
	}
	if len(message) > upstreamDeleteMessageMaxLen {
		message = message[:upstreamDeleteMessageMaxLen] + "..."
	}
	return &upstreamSessionDeleteError{status: response.Status, message: message}
}

// parseConfirmedDeletedIDs extracts the Agent-confirmed deleted session IDs
// from a successful DELETE /session/{id} response body. The expected shape is
// {"ok":true,"deletedSessionIds":["ses_a","ses_b",...]}. When the body is
// empty or lacks the list, nil is returned and the Cloud's own recursive CTE
// result remains authoritative.
func parseConfirmedDeletedIDs(response protocol.Envelope) []string {
	if len(response.Body) == 0 {
		return nil
	}
	var payload struct {
		OK                bool     `json:"ok"`
		DeletedSessionIDs []string `json:"deletedSessionIds"`
	}
	if err := json.Unmarshal(response.Body, &payload); err != nil || !payload.OK || len(payload.DeletedSessionIDs) == 0 {
		return nil
	}
	out := make([]string, 0, len(payload.DeletedSessionIDs))
	for _, id := range payload.DeletedSessionIDs {
		if _, ok := validCanonicalSessionID(id); ok {
			out = append(out, id)
		}
	}
	return out
}

// publishSessionDeletionEvents fans out the deletion event to every audience
// member through the dedicated sessionDeletionEvents hub. Publishing happens
// only after the transaction commits so a subscriber never receives an event
// for a deletion that could still be rolled back. Every PreferenceRevisions
// entry and the captured NotificationRevisions are also published.
func (s *Server) publishSessionDeletionEvents(result sessionDeletionResult) {
	if s.sessionDeletionEvents == nil {
		return
	}
	if len(result.SessionIDs) == 0 {
		return
	}
	for _, entry := range result.Audience {
		if entry.UserID == "" {
			continue
		}
		s.sessionDeletionEvents.send(sessionDeletionEvent{
			TargetUserID:      entry.UserID,
			DeviceID:          entry.DeviceID,
			ProjectID:         entry.ProjectID,
			DeletedSessionIDs: result.SessionIDs,
		})
	}
	// Publish every PreferenceRevisions entry after commit, including the
	// committed revision so the browser can reconcile without an extra fetch.
	for key, revision := range result.PreferenceRevisions {
		parts := strings.SplitN(key, "|", 3)
		if len(parts) != 3 {
			continue
		}
		userID, devID, projectID := parts[0], parts[1], parts[2]
		if s.preferenceEvents == nil {
			continue
		}
		s.preferenceEvents.send(sessionPreferenceEvent{
			TargetUserID: userID,
			DeviceID:     devID,
			ProjectID:    projectID,
			Revision:     revision,
		})
	}
	// Bump each affected user's notification event so the notification list
	// reconcile picks up the deleted Session-targeted notifications on the
	// next pull.
	for userID := range result.NotificationRevisions {
		s.notificationEvents.publish(userID)
	}
}

// splitNonEmpty splits value by sep and returns only the non-empty pieces.
func splitNonEmpty(value string, sep string) []string {
	if value == "" {
		return nil
	}
	parts := strings.Split(value, sep)
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

// collectAffectedWatchIDs returns the prompt_watches.id values for watches
// whose canonical session_id matches the union, plus legacy OpenCode watches
// whose backend-native ID matches it. Pi native IDs are workspace-scoped and
// must never be matched without their cwd tuple. The watch's device_id must
// equal the supplied deviceID so a sibling
// device's watches are never collected. The caller MUST hold notifications.mu.
func (s *Server) collectAffectedWatchIDs(ctx context.Context, sessionIDs []string, deviceID string) ([]string, error) {
	if s.resources == nil || s.resources.db == nil || len(sessionIDs) == 0 {
		return nil, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(sessionIDs)), ",")
	args := make([]any, 0, len(sessionIDs)*2+1)
	args = append(args, deviceID)
	for _, id := range sessionIDs {
		args = append(args, id)
	}
	for _, id := range sessionIDs {
		args = append(args, id)
	}
	rows, err := s.resources.db.QueryContext(ctx, `
SELECT DISTINCT id FROM prompt_watches
WHERE device_id = ?
  AND (session_id IN (`+placeholders+`) OR (backend_kind = 'opencode' AND opencode_session_id IN (`+placeholders+`) AND opencode_session_id != ''))`,
		args...)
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

// collectAffectedNotificationIDs returns the notifications.id values for
// notifications targeting any of the deleted sessions on the given device
// that have not yet been soft-deleted. The caller MUST hold notifications.mu.
func (s *Server) collectAffectedNotificationIDs(ctx context.Context, sessionIDs []string, deviceID string) ([]string, error) {
	if s.resources == nil || s.resources.db == nil || len(sessionIDs) == 0 {
		return nil, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(sessionIDs)), ",")
	args := make([]any, 0, len(sessionIDs)+1)
	args = append(args, deviceID)
	for _, id := range sessionIDs {
		args = append(args, id)
	}
	rows, err := s.resources.db.QueryContext(ctx, `
SELECT id FROM notifications
WHERE deleted_at IS NULL AND device_id = ? AND session_id IN (`+placeholders+`)`,
		args...)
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

// collectOutboxSubscriptionIDs returns the distinct subscription IDs that
// own push_outbox rows tied to the given watch IDs OR notification IDs.
// Either argument may be nil/empty. Callers revalidate the result while
// holding notifications.mu and lock every returned subscription before a
// cleanup transaction starts. Notification-only outbox rows (no watch) MUST
// surface here so their deliveries are removed and their outbox entries
// deleted.
func (s *Server) collectOutboxSubscriptionIDs(ctx context.Context, watchIDs []string, notificationIDs []string) ([]string, error) {
	if s.resources == nil || s.resources.db == nil {
		return nil, nil
	}
	out := map[string]struct{}{}
	if len(watchIDs) > 0 {
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(watchIDs)), ",")
		args := make([]any, 0, len(watchIDs))
		for _, id := range watchIDs {
			args = append(args, id)
		}
		rows, err := s.resources.db.QueryContext(ctx, `
SELECT DISTINCT subscription_id FROM push_outbox
WHERE subscription_id != '' AND watch_id IN (`+placeholders+`)`,
			args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return nil, err
			}
			out[id] = struct{}{}
		}
		rows.Close()
	}
	if len(notificationIDs) > 0 {
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(notificationIDs)), ",")
		args := make([]any, 0, len(notificationIDs))
		for _, id := range notificationIDs {
			args = append(args, id)
		}
		rows, err := s.resources.db.QueryContext(ctx, `
SELECT DISTINCT subscription_id FROM push_outbox
WHERE subscription_id != '' AND notification_id IN (`+placeholders+`)`,
			args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return nil, err
			}
			out[id] = struct{}{}
		}
		rows.Close()
	}
	ids := make([]string, 0, len(out))
	for id := range out {
		ids = append(ids, id)
	}
	sortStrings(ids)
	return ids, nil
}

// sortStrings sorts a slice of strings in place using insertion sort. The
// slice is small (one per device) so insertion sort is cheaper than a sort
// package import here.
func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j-1] > s[j]; j-- {
			s[j-1], s[j] = s[j], s[j-1]
		}
	}
}

// appendUniqueStrings appends items to dst that are not already present.
func appendUniqueStrings(dst []string, items ...string) []string {
	seen := map[string]struct{}{}
	for _, id := range dst {
		seen[id] = struct{}{}
	}
	for _, id := range items {
		if _, ok := seen[id]; !ok {
			dst = append(dst, id)
			seen[id] = struct{}{}
		}
	}
	return dst
}
