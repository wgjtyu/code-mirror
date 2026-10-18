package cloud

import (
	"database/sql"
	"fmt"
	"time"
)

// deleteDeviceRows removes the persisted device subtree atomically and snapshots grants for notifications.
func deleteDeviceRows(db *sql.DB, deviceID string) ([]ResourceGrant, error) {
	if db == nil {
		return nil, nil
	}
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.Query(`
SELECT id, resource_type, resource_id, user_id, role, created_at
FROM resource_grants
WHERE (resource_type = ? AND resource_id = ?)
   OR (resource_type = ? AND resource_id IN (SELECT id FROM opencode_projects WHERE device_id = ?))
   OR (resource_type = ? AND resource_id IN (SELECT id FROM opencode_sessions WHERE device_id = ? UNION ALL SELECT id FROM pi_sessions WHERE device_id = ?))`,
		resourceTypeDevice, deviceID, resourceTypeProject, deviceID, resourceTypeSession, deviceID, deviceID)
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
		grant.CreatedAt, err = time.Parse(time.RFC3339Nano, createdAt)
		if err != nil {
			rows.Close()
			return nil, fmt.Errorf("parse grant creation time: %w", err)
		}
		grants = append(grants, grant)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	statements := []struct {
		query string
		args  []any
	}{
		{`DELETE FROM resource_grants WHERE (resource_type = 'device' AND resource_id = ?) OR (resource_type = 'project' AND resource_id IN (SELECT id FROM opencode_projects WHERE device_id = ?)) OR (resource_type = 'session' AND resource_id IN (SELECT id FROM opencode_sessions WHERE device_id = ? UNION ALL SELECT id FROM pi_sessions WHERE device_id = ?))`, []any{deviceID, deviceID, deviceID, deviceID}},
		{"DELETE FROM pi_sessions WHERE device_id = ?", []any{deviceID}},
		{"DELETE FROM session_preferences WHERE device_id = ?", []any{deviceID}},
		{"DELETE FROM session_preference_revisions WHERE device_id = ?", []any{deviceID}},
		{"DELETE FROM opencode_sessions WHERE device_id = ?", []any{deviceID}},
		{"DELETE FROM opencode_projects WHERE device_id = ?", []any{deviceID}},
		{"DELETE FROM project_deletion_tombstones WHERE device_id = ?", []any{deviceID}},
		{"DELETE FROM session_deletion_tombstones WHERE device_id = ?", []any{deviceID}},
		{"DELETE FROM devices WHERE id = ?", []any{deviceID}},
	}
	for index, statement := range statements {
		result, err := tx.Exec(statement.query, statement.args...)
		if err != nil {
			return nil, err
		}
		if index == len(statements)-1 {
			affected, err := result.RowsAffected()
			if err != nil || affected != 1 {
				return nil, ErrDeviceStore
			}
		}
	}
	return grants, tx.Commit()
}
