package cloud

import (
	"context"
	"database/sql"
	"errors"
	"sort"
	"time"

	"code-mirror/packages/protocol"
)

const projectDeleteTimeout = 2 * time.Minute

// projectSessionDeleteRecord 是删除项目时需要的会话最小字段集。
// ParentID 用于只对根会话发起一次 Agent 递归删除，避免对子会话重复 RPC。
type projectSessionDeleteRecord struct {
	ID       string
	ParentID *string
}

type projectDeletionResult struct {
	ProjectID             string
	ProjectOwnerUserID    string
	DeviceID              string
	Directory             string
	SessionIDs            []string
	Audience              []sessionDeletionAudience
	PreferenceRevisions   map[string]int64
	NotificationRevisions map[string]int64
	LockedSubscriptionIDs []string
	Grants                []ResourceGrant
}

// sessionsForProjectDelete 返回项目下的全部 Cloud 会话行。删除事务必须清掉
// 这些行，即使其中某个 ID 不符合当前 Agent 的规范格式。
func (s *resourceStore) sessionsForProjectDelete(ctx context.Context, projectID string, deviceID string) ([]projectSessionDeleteRecord, error) {
	if s == nil || s.db == nil || projectID == "" || deviceID == "" {
		return nil, nil
	}
	rows, err := s.db.QueryContext(ctx, `
SELECT id, parent_id FROM opencode_sessions
WHERE device_id = ? AND project_id = ?
ORDER BY id`, deviceID, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var records []projectSessionDeleteRecord
	for rows.Next() {
		var record projectSessionDeleteRecord
		var parent sql.NullString
		if err := rows.Scan(&record.ID, &parent); err != nil {
			return nil, err
		}
		if parent.Valid {
			value := parent.String
			record.ParentID = &value
		}
		records = append(records, record)
	}
	return records, rows.Err()
}

// projectSessionRootIDs 返回父节点不在本项目记录内的会话 ID。Agent 的
// DELETE /session/{id} 会递归删除子孙，因此只需对根发起删除。存在环形
// parent_id 时没有根，退化为删除全部记录，保证项目清理不会留孤儿。
func projectSessionRootIDs(records []projectSessionDeleteRecord) []string {
	known := make(map[string]struct{}, len(records))
	for _, record := range records {
		known[record.ID] = struct{}{}
	}
	roots := make([]string, 0, len(records))
	for _, record := range records {
		if record.ParentID == nil || *record.ParentID == "" {
			roots = append(roots, record.ID)
			continue
		}
		if _, ok := known[*record.ParentID]; !ok {
			roots = append(roots, record.ID)
		}
	}
	if len(roots) == 0 {
		for _, record := range records {
			roots = append(roots, record.ID)
		}
	}
	sort.Strings(roots)
	return roots
}

func projectDeletionTombstoned(ctx context.Context, tx *sql.Tx, deviceID string, backendKind string, directory string) (bool, error) {
	if tx == nil || deviceID == "" || backendKind == "" || directory == "" {
		return false, nil
	}
	var count int
	if err := tx.QueryRowContext(ctx, `
SELECT COUNT(1) FROM project_deletion_tombstones
WHERE device_id = ? AND backend_kind = ? AND directory = ?`,
		deviceID, backendKind, directory).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func (s *resourceStore) projectDeletionTombstonedDirectoriesTx(ctx context.Context, tx *sql.Tx, deviceID string, backendKind string) (map[string]struct{}, error) {
	deleted := map[string]struct{}{}
	if tx == nil || deviceID == "" || backendKind == "" {
		return deleted, nil
	}
	rows, err := tx.QueryContext(ctx, `
SELECT directory FROM project_deletion_tombstones
WHERE device_id = ? AND backend_kind = ?`, deviceID, backendKind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var directory string
		if err := rows.Scan(&directory); err != nil {
			return nil, err
		}
		deleted[directory] = struct{}{}
	}
	return deleted, rows.Err()
}

// deletedProjectDirectories 返回设备上已删除的 OpenCode 项目目录。
// /project 响应过滤器使用它隐藏 Agent 仍会返回的项目记录。
func (s *resourceStore) deletedProjectDirectories(deviceID string) (map[string]struct{}, error) {
	deleted := map[string]struct{}{}
	if s == nil || s.db == nil || deviceID == "" {
		return deleted, nil
	}
	rows, err := s.db.Query(`
SELECT directory FROM project_deletion_tombstones
WHERE device_id = ? AND backend_kind = ?`, deviceID, string(protocol.BackendKindOpencode))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var directory string
		if err := rows.Scan(&directory); err != nil {
			return nil, err
		}
		deleted[directory] = struct{}{}
	}
	return deleted, rows.Err()
}

// deleteProjectResourcesTx 删除项目授权、写入删除墓碑，最后删除项目行。
// 调用方必须已经删除项目下的会话行，并在同一事务内提交，避免项目先消失
// 而会话元数据残留。
func (s *resourceStore) deleteProjectResourcesTx(ctx context.Context, tx *sql.Tx, project projectResource, deletedBy string) ([]ResourceGrant, error) {
	if tx == nil {
		return nil, errors.New("project deletion requires a transaction")
	}
	rows, err := tx.QueryContext(ctx, `
SELECT id, resource_type, resource_id, user_id, role, created_at
FROM resource_grants
WHERE resource_type = ? AND resource_id = ?`, resourceTypeProject, project.ID)
	if err != nil {
		return nil, err
	}
	var grants []ResourceGrant
	for rows.Next() {
		var grant ResourceGrant
		var createdAt string
		if err := rows.Scan(&grant.ID, &grant.ResourceType, &grant.ResourceID, &grant.UserID, &grant.Role, &createdAt); err != nil {
			rows.Close()
			return nil, err
		}
		grant.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt)
		grants = append(grants, grant)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}

	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := tx.ExecContext(ctx, `
INSERT OR REPLACE INTO project_deletion_tombstones
  (project_id, device_id, backend_kind, directory, deleted_by_user_id, deleted_at)
VALUES (?, ?, ?, ?, ?, ?)`,
		project.ID, project.DeviceID, project.BackendKind, project.Directory, deletedBy, now); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
DELETE FROM resource_grants WHERE resource_type = ? AND resource_id = ?`,
		resourceTypeProject, project.ID); err != nil {
		return nil, err
	}
	deleted, err := tx.ExecContext(ctx, `
DELETE FROM opencode_projects WHERE id = ? AND device_id = ? AND backend_kind = ?`,
		project.ID, project.DeviceID, string(protocol.BackendKindOpencode))
	if err != nil {
		return nil, err
	}
	affected, err := deleted.RowsAffected()
	if err != nil {
		return nil, err
	}
	if affected != 1 {
		return nil, sql.ErrNoRows
	}
	return grants, nil
}

// deleteProject 删除一个 OpenCode 项目及其全部 Cloud 关联数据。
//
// 顺序与单会话删除保持一致：先锁设备并完成 Agent 侧会话删除，再进入
// deviceLifecycleMu 做授权复核和单事务清理。Agent 离线或任一会话处于
// busy/retry 时整体失败，Cloud 不删除任何本地行，客户端可以安全重试。
func (s *Server) deleteProject(ctx context.Context, user User, projectID string) (projectDeletionResult, error) {
	var result projectDeletionResult
	if s == nil || s.resources == nil {
		return result, errors.New("project deletion requires resource store")
	}

	pre, err := s.resources.projectByID(projectID)
	if err != nil {
		return result, err
	}
	if pre.BackendKind != string(protocol.BackendKindOpencode) {
		return result, sql.ErrNoRows
	}
	if s.projectAccessRole(user, pre) != "owner" {
		return result, sql.ErrNoRows
	}

	deviceID := pre.DeviceID
	releaseOperation, err := s.piOperationLocks.lockContext(ctx, deviceID)
	if err != nil {
		return result, err
	}
	defer releaseOperation()
	releaseDevice, err := s.deviceLocks.lockContext(ctx, deviceID)
	if err != nil {
		return result, err
	}
	defer releaseDevice()

	fresh, err := s.resources.projectByID(projectID)
	if err != nil {
		return result, err
	}
	if fresh.DeviceID != deviceID || fresh.BackendKind != string(protocol.BackendKindOpencode) {
		return result, sql.ErrNoRows
	}
	if s.projectAccessRole(user, fresh) != "owner" {
		return result, sql.ErrNoRows
	}

	records, err := s.resources.sessionsForProjectDelete(ctx, projectID, deviceID)
	if err != nil {
		return result, err
	}
	cleanupIDs := make([]string, 0, len(records))
	for _, record := range records {
		if record.ID != "" {
			cleanupIDs = append(cleanupIDs, record.ID)
		}
	}
	roots := projectSessionRootIDs(records)
	confirmed := map[string]struct{}{}
	if len(roots) > 0 {
		tunnel := s.tunnels.get(deviceID)
		if tunnel == nil {
			return result, errors.New("agent is offline")
		}
		for _, rootID := range roots {
			if _, ok := validCanonicalSessionID(rootID); !ok || isPiSessionID(rootID) {
				continue
			}
			rootSession := sessionResource{
				ID:          rootID,
				DeviceID:    deviceID,
				ProjectID:   projectID,
				Directory:   fresh.Directory,
				OwnerUserID: fresh.OwnerUserID,
			}
			ok, ids, err := s.upstreamDeleteSession(ctx, rootSession)
			if err != nil {
				return result, err
			}
			if !ok {
				return result, errSessionBusy
			}
			for _, id := range ids {
				if _, valid := validCanonicalSessionID(id); valid {
					confirmed[id] = struct{}{}
				}
			}
		}
	}

	s.deviceLifecycleMu.Lock()
	defer s.deviceLifecycleMu.Unlock()

	post, err := s.resources.projectByID(projectID)
	if err != nil {
		return result, err
	}
	if post.DeviceID != deviceID || post.BackendKind != string(protocol.BackendKindOpencode) {
		return result, sql.ErrNoRows
	}
	if s.auth.db != nil {
		current, err := s.auth.getUser(user.ID)
		if err != nil || current.ID == "" || current.Disabled {
			return result, sql.ErrNoRows
		}
		user = current
	}
	if s.projectAccessRole(user, post) != "owner" {
		return result, sql.ErrNoRows
	}
	if !s.devices.active(deviceID) {
		return result, errors.New("device is no longer active")
	}

	lockedSubscriptionIDs := []string{}
	for attempts := 0; attempts < 8; attempts++ {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		watchIDs, err := s.collectAffectedWatchIDs(ctx, cleanupIDs, deviceID)
		if err != nil {
			return result, err
		}
		notificationIDs, err := s.collectAffectedNotificationIDs(ctx, cleanupIDs, deviceID)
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

		watchIDs, err = s.collectAffectedWatchIDs(ctx, cleanupIDs, deviceID)
		if err != nil {
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		notificationIDs, err = s.collectAffectedNotificationIDs(ctx, cleanupIDs, deviceID)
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
		result = projectDeletionResult{
			ProjectID:             projectID,
			ProjectOwnerUserID:    post.OwnerUserID,
			DeviceID:              deviceID,
			Directory:             post.Directory,
			SessionIDs:            cleanupIDs,
			PreferenceRevisions:   map[string]int64{},
			NotificationRevisions: map[string]int64{},
		}
		if len(cleanupIDs) > 0 {
			sessionResult, err := s.resources.deleteSessionResourcesTx(
				ctx,
				tx,
				projectID,
				deviceID,
				sessionResource{ProjectID: projectID, OwnerUserID: post.OwnerUserID},
				user.ID,
				cleanupIDs,
				watchIDs,
				notificationIDs,
			)
			if err != nil {
				_ = tx.Rollback()
				s.notifications.mu.Unlock()
				unlockDeliveries()
				return result, err
			}
			result.Audience = sessionResult.Audience
			result.PreferenceRevisions = sessionResult.PreferenceRevisions
			result.NotificationRevisions = sessionResult.NotificationRevisions
		}
		grants, err := s.resources.deleteProjectResourcesTx(ctx, tx, post, user.ID)
		if err != nil {
			_ = tx.Rollback()
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		result.Grants = grants
		result.LockedSubscriptionIDs = lockedSubscriptionIDs
		if err := tx.Commit(); err != nil {
			_ = tx.Rollback()
			s.notifications.mu.Unlock()
			unlockDeliveries()
			return result, err
		}
		s.notifications.mu.Unlock()
		unlockDeliveries()

		confirmedIDs := make([]string, 0, len(confirmed))
		for id := range confirmed {
			confirmedIDs = append(confirmedIDs, id)
		}
		result.SessionIDs = unionStrings(cleanupIDs, confirmedIDs)
		return result, nil
	}
	return result, errors.New("project deletion push state did not stabilize")
}

func (s *Server) publishProjectDeletionEvents(result projectDeletionResult) {
	s.publishSessionDeletionEvents(sessionDeletionResult{
		SessionIDs:            result.SessionIDs,
		DeviceID:              result.DeviceID,
		ProjectID:             result.ProjectID,
		Audience:              result.Audience,
		PreferenceRevisions:   result.PreferenceRevisions,
		NotificationRevisions: result.NotificationRevisions,
		LockedSubscriptionIDs: result.LockedSubscriptionIDs,
	})
	if s.grantEvents == nil {
		return
	}
	notified := map[string]struct{}{}
	notify := func(userID string, role string) {
		if userID == "" {
			return
		}
		if _, seen := notified[userID]; seen {
			return
		}
		notified[userID] = struct{}{}
		s.notifyGrantEvent(ResourceGrant{
			ResourceType: resourceTypeProject,
			ResourceID:   result.ProjectID,
			UserID:       userID,
			Role:         role,
		}, result.DeviceID, "delete")
	}
	notify(result.ProjectOwnerUserID, "owner")
	for _, grant := range result.Grants {
		notify(grant.UserID, grant.Role)
	}
}
