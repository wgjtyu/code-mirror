package cloud

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	// sessionMetadataBatchSize bounds the rows written per multi-row upsert
	// statement. Each row binds sessionUpsertColumns parameters, so one batch
	// uses 5000 placeholders, comfortably below SQLite's default
	// SQLITE_MAX_VARIABLE_NUMBER of 32766 while keeping batches small.
	sessionMetadataBatchSize = 500
	// maxSQLInPlaceholders bounds the number of ids bound to a single
	// "WHERE id IN (...)" statement for the same reason.
	maxSQLInPlaceholders = 500
	sessionUpsertColumns = 10
)

// sessionTombstone records when and where a session deletion was committed.
// The device and timestamp let an authoritative, post-deletion Agent listing
// lift a tombstone that was written for a session which is actually still
// alive (for example after Cloud metadata drift).
type sessionTombstone struct {
	deviceID  string
	deletedAt time.Time
}

// tombstonedSessionIDsBatch returns the durable tombstone records for the
// rows' session IDs. It runs inside the caller's transaction so the tombstone
// filter commits atomically with the upsert.
func (s *resourceStore) tombstonedSessionIDsBatch(ctx context.Context, tx *sql.Tx, rows []sessionUpsertRow) (map[string]sessionTombstone, error) {
	tombstoned := map[string]sessionTombstone{}
	if len(rows) == 0 {
		return tombstoned, nil
	}
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.id)
	}
	for _, chunk := range chunkStrings(uniqueStrings(ids), maxSQLInPlaceholders) {
		query := `SELECT session_id, device_id, deleted_at FROM session_deletion_tombstones WHERE session_id IN (` + sqlPlaceholders(len(chunk)) + `)`
		resultRows, err := tx.QueryContext(ctx, query, sqlStringArgs(chunk)...)
		if err != nil {
			// The tombstone table may not exist on a pre-022 database during a
			// rolling migration; in that case, there can be no tombstones, so
			// treat the absence as "none tombstoned". The caller's upsert then
			// proceeds normally.
			var name string
			checkErr := tx.QueryRow("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_deletion_tombstones'").Scan(&name)
			if checkErr != nil || name == "" {
				return map[string]sessionTombstone{}, nil
			}
			return nil, err
		}
		for resultRows.Next() {
			var id, deviceID, deletedAtText string
			if err := resultRows.Scan(&id, &deviceID, &deletedAtText); err != nil {
				resultRows.Close()
				return nil, err
			}
			deletedAt, parseErr := time.Parse(time.RFC3339Nano, deletedAtText)
			if parseErr != nil {
				// Unparsable timestamps stay conservative: the tombstone keeps
				// blocking upserts because no request can be proven newer.
				deletedAt = time.Time{}
			}
			tombstoned[id] = sessionTombstone{deviceID: deviceID, deletedAt: deletedAt}
		}
		if err := resultRows.Err(); err != nil {
			resultRows.Close()
			return nil, err
		}
		if err := resultRows.Close(); err != nil {
			return nil, err
		}
	}
	return tombstoned, nil
}

// deleteSessionTombstones lifts durable tombstones for sessions that an
// authoritative, post-deletion Agent listing proved to be alive again.
func deleteSessionTombstones(ctx context.Context, tx *sql.Tx, ids []string) error {
	for _, chunk := range chunkStrings(uniqueStrings(ids), maxSQLInPlaceholders) {
		query := `DELETE FROM session_deletion_tombstones WHERE session_id IN (` + sqlPlaceholders(len(chunk)) + `)`
		if _, err := tx.ExecContext(ctx, query, sqlStringArgs(chunk)...); err != nil {
			return err
		}
	}
	return nil
}

const (
	resourceTypeDevice   = "device"
	resourceTypeProject  = "project"
	resourceTypeSession  = "session"
	resourceRoleViewer   = "viewer"
	resourceRoleOperator = "operator"
)

type ResourceGrant struct {
	ID           string    `json:"id"`
	ResourceType string    `json:"resourceType"`
	ResourceID   string    `json:"resourceId"`
	UserID       string    `json:"userId"`
	Username     string    `json:"username,omitempty"`
	UserEmail    string    `json:"userEmail,omitempty"`
	Role         string    `json:"role"`
	CreatedBy    string    `json:"createdBy,omitempty"`
	CreatedAt    time.Time `json:"createdAt"`
}

type createShareRequest struct {
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	UserID       string `json:"userId"`
	User         string `json:"user"`
	Role         string `json:"role"`
}

type resourceStore struct {
	db         *sql.DB
	hmacSecret string
}

type projectResource struct {
	ID                string     `json:"id"`
	DeviceID          string     `json:"deviceId"`
	BackendKind       string     `json:"backendKind"`
	OwnerUserID       string     `json:"ownerUserId"`
	Directory         string     `json:"directory,omitempty"`
	OpencodeProjectID string     `json:"opencodeProjectId,omitempty"`
	Title             string     `json:"title,omitempty"`
	VCS               string     `json:"vcs,omitempty"`
	AccessRole        string     `json:"accessRole,omitempty"`
	CreatedAt         time.Time  `json:"createdAt"`
	UpdatedAt         time.Time  `json:"updatedAt"`
	LastSessionAt     *time.Time `json:"lastSessionAt,omitempty"`
}

type sessionResource struct {
	ID                string    `json:"id"`
	DeviceID          string    `json:"deviceId"`
	ProjectID         string    `json:"projectId,omitempty"`
	OpencodeProjectID string    `json:"opencodeProjectId,omitempty"`
	OwnerUserID       string    `json:"ownerUserId"`
	Directory         string    `json:"directory,omitempty"`
	Title             string    `json:"title,omitempty"`
	AccessRole        string    `json:"accessRole,omitempty"`
	UpdatedAt         string    `json:"updatedAt,omitempty"`
	LastActivityTime  int64     `json:"lastActivityTime,omitempty"`
	SeenAt            time.Time `json:"seenAt"`
	PreferenceState   string    `json:"preferenceState"`
	ParentID          *string   `json:"parentID,omitempty"`
	ParentState       string    `json:"parentState"`
}

func (s *resourceStore) sessionPreferencesForUser(userID string) (map[string]string, error) {
	preferences := map[string]string{}
	rows, err := s.db.Query(`SELECT device_id, session_id, state FROM session_preferences WHERE user_id = ?`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var deviceID, sessionID, state string
		if err := rows.Scan(&deviceID, &sessionID, &state); err != nil {
			return nil, err
		}
		preferences[deviceID+":"+sessionID] = state
	}
	return preferences, rows.Err()
}

func newResourceStore(db *sql.DB, hmacSecret string) *resourceStore {
	if hmacSecret == "" {
		hmacSecret = "code-mirror-default-resource-secret"
	}
	return &resourceStore{db: db, hmacSecret: hmacSecret}
}

func (s *resourceStore) listGrants(resourceType string, resourceID string) ([]ResourceGrant, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT g.id, g.resource_type, g.resource_id, g.user_id, COALESCE(u.username, ''), COALESCE(u.email, ''), g.role, COALESCE(g.created_by, ''), g.created_at
FROM resource_grants g
LEFT JOIN users u ON u.id = g.user_id
WHERE g.resource_type = ? AND g.resource_id = ?
ORDER BY g.created_at`, resourceType, resourceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var grants []ResourceGrant
	for rows.Next() {
		grant, err := scanResourceGrant(rows)
		if err != nil {
			return nil, err
		}
		grants = append(grants, grant)
	}
	return grants, rows.Err()
}

func (s *resourceStore) createGrant(request createShareRequest, createdBy string) (ResourceGrant, error) {
	if s == nil || s.db == nil {
		return ResourceGrant{}, errors.New("sharing requires database")
	}
	resourceType := strings.TrimSpace(request.ResourceType)
	resourceID := strings.TrimSpace(request.ResourceID)
	userID := strings.TrimSpace(request.UserID)
	role := strings.TrimSpace(request.Role)
	if err := validateResourceType(resourceType); err != nil {
		return ResourceGrant{}, err
	}
	if resourceID == "" || userID == "" {
		return ResourceGrant{}, errors.New("resourceId and userId are required")
	}
	if err := validateResourceRole(role); err != nil {
		return ResourceGrant{}, err
	}
	token, err := randomToken()
	if err != nil {
		return ResourceGrant{}, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	grantID := "grant_" + token[:16]
	_, err = s.db.Exec(`
INSERT INTO resource_grants (id, resource_type, resource_id, user_id, role, created_by, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(resource_type, resource_id, user_id) DO UPDATE SET role = excluded.role, created_by = excluded.created_by, created_at = excluded.created_at`,
		grantID, resourceType, resourceID, userID, role, nullString(createdBy), now)
	if err != nil {
		return ResourceGrant{}, err
	}
	return s.grantForResourceUser(resourceType, resourceID, userID)
}

func (s *resourceStore) deleteGrant(grantID string) (ResourceGrant, error) {
	if s == nil || s.db == nil {
		return ResourceGrant{}, errors.New("sharing requires database")
	}
	grant, err := s.getGrant(grantID)
	if err != nil {
		return ResourceGrant{}, err
	}
	_, err = s.db.Exec("DELETE FROM resource_grants WHERE id = ?", grantID)
	return grant, err
}

func (s *resourceStore) updateGrantRole(grantID string, role string) (ResourceGrant, error) {
	if s == nil || s.db == nil {
		return ResourceGrant{}, errors.New("sharing requires database")
	}
	role = strings.TrimSpace(role)
	if err := validateResourceRole(role); err != nil {
		return ResourceGrant{}, err
	}
	if _, err := s.getGrant(grantID); err != nil {
		return ResourceGrant{}, err
	}
	if _, err := s.db.Exec("UPDATE resource_grants SET role = ? WHERE id = ?", role, grantID); err != nil {
		return ResourceGrant{}, err
	}
	return s.getGrant(grantID)
}

func (s *resourceStore) getGrant(grantID string) (ResourceGrant, error) {
	if s == nil || s.db == nil {
		return ResourceGrant{}, errors.New("sharing requires database")
	}
	row := s.db.QueryRow(`
SELECT g.id, g.resource_type, g.resource_id, g.user_id, COALESCE(u.username, ''), COALESCE(u.email, ''), g.role, COALESCE(g.created_by, ''), g.created_at
FROM resource_grants g
LEFT JOIN users u ON u.id = g.user_id
WHERE g.id = ?`, grantID)
	return scanResourceGrant(row)
}

func (s *resourceStore) grantForResourceUser(resourceType string, resourceID string, userID string) (ResourceGrant, error) {
	row := s.db.QueryRow(`
SELECT g.id, g.resource_type, g.resource_id, g.user_id, COALESCE(u.username, ''), COALESCE(u.email, ''), g.role, COALESCE(g.created_by, ''), g.created_at
FROM resource_grants g
LEFT JOIN users u ON u.id = g.user_id
WHERE g.resource_type = ? AND g.resource_id = ? AND g.user_id = ?`, resourceType, resourceID, userID)
	return scanResourceGrant(row)
}

func (s *resourceStore) sharedDeviceIDs(userID string, minRole string) map[string]bool {
	ids := map[string]bool{}
	if s == nil || s.db == nil || userID == "" {
		return ids
	}
	rows, err := s.db.Query("SELECT resource_id, role FROM resource_grants WHERE resource_type = ? AND user_id = ?", resourceTypeDevice, userID)
	if err != nil {
		return ids
	}
	defer rows.Close()
	for rows.Next() {
		var id, role string
		if err := rows.Scan(&id, &role); err == nil && roleAllows(role, minRole) {
			ids[id] = true
		}
	}
	return ids
}

func (s *resourceStore) sharedDeviceRoles(userID string) map[string]string {
	roles := map[string]string{}
	if s == nil || s.db == nil || userID == "" {
		return roles
	}
	rows, err := s.db.Query("SELECT resource_id, role FROM resource_grants WHERE resource_type = ? AND user_id = ?", resourceTypeDevice, userID)
	if err != nil {
		return roles
	}
	defer rows.Close()
	for rows.Next() {
		var id, role string
		if err := rows.Scan(&id, &role); err == nil && (role == resourceRoleViewer || role == resourceRoleOperator) {
			roles[id] = role
		}
	}
	return roles
}

func (s *resourceStore) visibleDeviceRoles(userID string) map[string]string {
	roles := s.sharedDeviceRoles(userID)
	if s == nil || s.db == nil || userID == "" {
		return roles
	}
	rows, err := s.db.Query(`
SELECT p.device_id, g.role
FROM resource_grants g
JOIN opencode_projects p ON p.id = g.resource_id
WHERE g.resource_type = ? AND g.user_id = ?
UNION ALL
SELECT s.device_id, g.role
FROM resource_grants g
JOIN opencode_sessions s ON s.id = g.resource_id
WHERE g.resource_type = ? AND g.user_id = ?
UNION ALL
SELECT ps.device_id, g.role
FROM resource_grants g
JOIN pi_sessions ps ON ps.id = g.resource_id
WHERE g.resource_type = ? AND g.user_id = ?`, resourceTypeProject, userID, resourceTypeSession, userID, resourceTypeSession, userID)
	if err != nil {
		return roles
	}
	defer rows.Close()
	for rows.Next() {
		var deviceID, role string
		if err := rows.Scan(&deviceID, &role); err == nil && (role == resourceRoleViewer || role == resourceRoleOperator) {
			roles[deviceID] = bestResourceRole(roles[deviceID], resourceRoleViewer)
		}
	}
	return roles
}

func (s *resourceStore) sessionGrantRoleForProject(projectID string, userID string) string {
	if s == nil || s.db == nil || projectID == "" || userID == "" {
		return ""
	}
	rows, err := s.db.Query(`
SELECT g.role
FROM resource_grants g
JOIN opencode_sessions s ON s.id = g.resource_id
WHERE g.resource_type = ? AND g.user_id = ? AND s.project_id = ?
UNION ALL
SELECT g.role
FROM resource_grants g
JOIN pi_sessions ps ON ps.id = g.resource_id
WHERE g.resource_type = ? AND g.user_id = ? AND ps.project_id = ?`, resourceTypeSession, userID, projectID, resourceTypeSession, userID, projectID)
	if err != nil {
		return ""
	}
	defer rows.Close()
	role := ""
	for rows.Next() {
		var next string
		if err := rows.Scan(&next); err == nil {
			role = bestResourceRole(role, next)
		}
	}
	if role != "" {
		return resourceRoleViewer
	}
	return ""
}

// piSessionGrantsForProject returns the set of canonical pi_session IDs the user
// holds a direct session grant on within the given project. Used to filter a
// session.list response down to exactly the sessions a session-grant-only caller
// may see.
func (s *resourceStore) piSessionGrantsForProject(userID string, projectID string) map[string]bool {
	grants := map[string]bool{}
	if s == nil || s.db == nil || userID == "" || projectID == "" {
		return grants
	}
	rows, err := s.db.Query(`
SELECT g.resource_id
FROM resource_grants g
JOIN pi_sessions ps ON ps.id = g.resource_id
WHERE g.resource_type = ? AND g.user_id = ? AND ps.project_id = ?`, resourceTypeSession, userID, projectID)
	if err != nil {
		return grants
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			grants[id] = true
		}
	}
	return grants
}

func (s *resourceStore) sessionCatalogVisibilityRevision(userID string, deviceID string, projectID string) string {
	if s == nil || s.db == nil || userID == "" || deviceID == "" || projectID == "" {
		return ""
	}
	rows, err := s.db.Query(`
SELECT resource_type, resource_id, role
FROM resource_grants
WHERE user_id = ? AND resource_type = ? AND resource_id = ?
UNION ALL
SELECT resource_type, resource_id, role
FROM resource_grants
WHERE user_id = ? AND resource_type = ? AND resource_id = ?
UNION ALL
SELECT g.resource_type, g.resource_id, g.role
FROM resource_grants g
JOIN opencode_sessions s ON s.id = g.resource_id
WHERE g.user_id = ? AND g.resource_type = ? AND s.project_id = ?
UNION ALL
SELECT g.resource_type, g.resource_id, g.role
FROM resource_grants g
JOIN pi_sessions ps ON ps.id = g.resource_id
WHERE g.user_id = ? AND g.resource_type = ? AND ps.project_id = ?
ORDER BY resource_type, resource_id, role`, userID, resourceTypeDevice, deviceID, userID, resourceTypeProject, projectID, userID, resourceTypeSession, projectID, userID, resourceTypeSession, projectID)
	if err != nil {
		return ""
	}
	defer rows.Close()
	var grants []struct {
		ResourceType string `json:"type"`
		ResourceID   string `json:"id"`
		Role         string `json:"role"`
	}
	for rows.Next() {
		var grant struct {
			ResourceType string `json:"type"`
			ResourceID   string `json:"id"`
			Role         string `json:"role"`
		}
		if err := rows.Scan(&grant.ResourceType, &grant.ResourceID, &grant.Role); err != nil {
			return ""
		}
		grants = append(grants, grant)
	}
	if rows.Err() != nil {
		return ""
	}
	body, _ := json.Marshal(grants)
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func (s *resourceStore) visibleSessionsForProject(projectID string, userID string) map[string]string {
	roles := map[string]string{}
	if s == nil || s.db == nil || projectID == "" || userID == "" {
		return roles
	}
	projectRole := s.grantRole(resourceTypeProject, projectID, userID)
	rows, err := s.db.Query(`
SELECT id FROM opencode_sessions WHERE project_id = ?
UNION ALL
SELECT id FROM pi_sessions WHERE project_id = ? AND active = 1`, projectID, projectID)
	if err != nil {
		return roles
	}
	defer rows.Close()
	for rows.Next() {
		var sessionID string
		if err := rows.Scan(&sessionID); err == nil {
			role := bestResourceRole(projectRole, s.grantRole(resourceTypeSession, sessionID, userID))
			if role != "" {
				roles[sessionID] = role
			}
		}
	}
	return roles
}

func (s *resourceStore) hasGrant(resourceType string, resourceID string, userID string, minRole string) bool {
	if s == nil || s.db == nil || userID == "" || resourceID == "" {
		return false
	}
	var role string
	if err := s.db.QueryRow("SELECT role FROM resource_grants WHERE resource_type = ? AND resource_id = ? AND user_id = ?", resourceType, resourceID, userID).Scan(&role); err != nil {
		return false
	}
	return roleAllows(role, minRole)
}

func (s *resourceStore) grantRole(resourceType string, resourceID string, userID string) string {
	if s == nil || s.db == nil || userID == "" || resourceID == "" {
		return ""
	}
	var role string
	if err := s.db.QueryRow("SELECT role FROM resource_grants WHERE resource_type = ? AND resource_id = ? AND user_id = ?", resourceType, resourceID, userID).Scan(&role); err != nil {
		return ""
	}
	if role == resourceRoleViewer || role == resourceRoleOperator {
		return role
	}
	return ""
}

func (s *resourceStore) listProjects() ([]projectResource, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
GROUP BY p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at
ORDER BY COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), p.updated_at) DESC, p.title, p.directory`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var projects []projectResource
	for rows.Next() {
		var project projectResource
		if err := scanProjectResource(rows, &project); err != nil {
			return nil, err
		}
		projects = append(projects, project)
	}
	return projects, rows.Err()
}

func (s *resourceStore) listOwnedSharedProjects(ownerUserID string) ([]projectResource, error) {
	if s == nil || s.db == nil || ownerUserID == "" {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
WHERE p.owner_user_id = ?
  AND EXISTS (SELECT 1 FROM resource_grants g WHERE g.resource_type = ? AND g.resource_id = p.id)
GROUP BY p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at
ORDER BY COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), p.updated_at) DESC, p.title, p.directory`, ownerUserID, resourceTypeProject)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var projects []projectResource
	for rows.Next() {
		var project projectResource
		if err := scanProjectResource(rows, &project); err != nil {
			return nil, err
		}
		project.AccessRole = "owner"
		projects = append(projects, project)
	}
	return projects, rows.Err()
}

func (s *resourceStore) listSessions() ([]sessionResource, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT s.id, s.device_id, COALESCE(s.project_id, ''), COALESCE(p.opencode_project_id, ''), s.owner_user_id, COALESCE(s.directory, ''), COALESCE(s.title, ''), COALESCE(s.updated_at, ''), s.last_activity_time, s.seen_at, s.parent_id
FROM opencode_sessions s
LEFT JOIN opencode_projects p ON p.id = s.project_id
ORDER BY s.seen_at DESC, s.title, s.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var sessions []sessionResource
	for rows.Next() {
		var session sessionResource
		var seenAtText string
		if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OpencodeProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &session.LastActivityTime, &seenAtText, &session.ParentID); err != nil {
			return nil, err
		}
		session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
		session.ParentState = parentState(session.ParentID)
		sessions = append(sessions, session)
	}
	return sessions, rows.Err()
}

func (s *resourceStore) listPiSessions() ([]sessionResource, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT ps.id, ps.device_id, COALESCE(ps.project_id, ''), ps.owner_user_id, COALESCE(ps.cwd, ''), COALESCE(ps.title, ''), ps.modified_at, ps.seen_at
FROM pi_sessions ps
ORDER BY ps.seen_at DESC, ps.title, ps.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var sessions []sessionResource
	for rows.Next() {
		var session sessionResource
		var modifiedAtText string
		var seenAtText string
		if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &modifiedAtText, &seenAtText); err != nil {
			return nil, err
		}
		session.UpdatedAt = modifiedAtText
		if modifiedAt, err := time.Parse(time.RFC3339Nano, modifiedAtText); err == nil {
			session.LastActivityTime = modifiedAt.UnixMilli()
		}
		session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
		session.ParentState = "root"
		sessions = append(sessions, session)
	}
	return sessions, rows.Err()
}

func (s *resourceStore) listSessionsAll() ([]sessionResource, error) {
	sessions, err := s.listSessions()
	if err != nil {
		return nil, err
	}
	piSessions, err := s.listPiSessions()
	if err != nil {
		return nil, err
	}
	sessions = append(sessions, piSessions...)
	sortSessionResources(sessions)
	return sessions, nil
}

func (s *resourceStore) listOwnedSharedSessions(ownerUserID string) ([]sessionResource, error) {
	if s == nil || s.db == nil || ownerUserID == "" {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT s.id, s.device_id, COALESCE(s.project_id, ''), COALESCE(p.opencode_project_id, ''), s.owner_user_id, COALESCE(s.directory, ''), COALESCE(s.title, ''), COALESCE(s.updated_at, ''), s.last_activity_time, s.seen_at, s.parent_id
FROM opencode_sessions s
LEFT JOIN opencode_projects p ON p.id = s.project_id
WHERE s.owner_user_id = ?
  AND EXISTS (SELECT 1 FROM resource_grants g WHERE g.resource_type = ? AND g.resource_id = s.id)
ORDER BY s.seen_at DESC, s.title, s.id`, ownerUserID, resourceTypeSession)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var sessions []sessionResource
	for rows.Next() {
		var session sessionResource
		var seenAtText string
		if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OpencodeProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &session.LastActivityTime, &seenAtText, &session.ParentID); err != nil {
			return nil, err
		}
		session.AccessRole = "owner"
		session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
		session.ParentState = parentState(session.ParentID)
		sessions = append(sessions, session)
	}
	return sessions, rows.Err()
}

// listOwnedSharedPiSessions returns Pi sessions owned by ownerUserID that carry
// a direct session grant, mapped to the neutral sessionResource view (no
// opencode-specific fields). Combined with listOwnedSharedSessions by
// listOwnedSharedSessionsAll.
func (s *resourceStore) listOwnedSharedPiSessions(ownerUserID string) ([]sessionResource, error) {
	if s == nil || s.db == nil || ownerUserID == "" {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT ps.id, ps.device_id, COALESCE(ps.project_id, ''), '' AS opencode_project_id, ps.owner_user_id, COALESCE(ps.cwd, ''), COALESCE(ps.title, ''), '' AS updated_at, 0 AS last_activity_time, ps.seen_at, NULL AS parent_id
FROM pi_sessions ps
WHERE ps.owner_user_id = ?
  AND EXISTS (SELECT 1 FROM resource_grants g WHERE g.resource_type = ? AND g.resource_id = ps.id)
ORDER BY ps.seen_at DESC, ps.title, ps.id`, ownerUserID, resourceTypeSession)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var sessions []sessionResource
	for rows.Next() {
		var session sessionResource
		var seenAtText string
		var parentID sql.NullString
		if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OpencodeProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &session.LastActivityTime, &seenAtText, &parentID); err != nil {
			return nil, err
		}
		session.AccessRole = "owner"
		session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
		session.ParentID = nil
		if parentID.Valid {
			v := parentID.String
			session.ParentID = &v
		}
		session.ParentState = parentState(session.ParentID)
		sessions = append(sessions, session)
	}
	return sessions, rows.Err()
}

// listOwnedSharedSessionsAll combines opencode and Pi owned-shared sessions.
func (s *resourceStore) listOwnedSharedSessionsAll(ownerUserID string) ([]sessionResource, error) {
	sessions, err := s.listOwnedSharedSessions(ownerUserID)
	if err != nil {
		return nil, err
	}
	piSessions, err := s.listOwnedSharedPiSessions(ownerUserID)
	if err != nil {
		return nil, err
	}
	sessions = append(sessions, piSessions...)
	sortSessionResources(sessions)
	return sessions, nil
}

func sortSessionResources(sessions []sessionResource) {
	sort.Slice(sessions, func(i, j int) bool {
		if !sessions[i].SeenAt.Equal(sessions[j].SeenAt) {
			return sessions[i].SeenAt.After(sessions[j].SeenAt)
		}
		if sessions[i].Title != sessions[j].Title {
			return sessions[i].Title < sessions[j].Title
		}
		return sessions[i].ID < sessions[j].ID
	})
}

func (s *resourceStore) projectByID(projectID string) (projectResource, error) {
	if s == nil || s.db == nil || projectID == "" {
		return projectResource{}, sql.ErrNoRows
	}
	var project projectResource
	err := scanProjectResource(s.db.QueryRow(`
SELECT p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
WHERE p.id = ?
GROUP BY p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at`, projectID), &project)
	return project, err
}

type projectScanner interface {
	Scan(dest ...any) error
}

func scanProjectResource(scanner projectScanner, project *projectResource) error {
	var createdAtText, updatedAtText, lastSessionAtText string
	if err := scanner.Scan(&project.ID, &project.DeviceID, &project.BackendKind, &project.OwnerUserID, &project.Directory, &project.OpencodeProjectID, &project.Title, &project.VCS, &createdAtText, &updatedAtText, &lastSessionAtText); err != nil {
		return err
	}
	project.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	project.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	if lastSessionAt, err := time.Parse(time.RFC3339Nano, lastSessionAtText); err == nil {
		project.LastSessionAt = &lastSessionAt
	}
	return nil
}

// projectByDirectory looks up the persisted (device_id, backend_kind, directory)
// row, preserving migrated IDs. The returned row is whatever the database stores.
func (s *resourceStore) projectByDirectory(deviceID string, deviceBackendKind string, backendKind string, directory string) (projectResource, error) {
	if s == nil || s.db == nil || deviceID == "" || directory == "" {
		return projectResource{}, sql.ErrNoRows
	}
	if _, err := validateAtomicProjectBackend(backendKind); err != nil {
		return projectResource{}, err
	}
	directory = cleanDirectory(directory)
	var project projectResource
	var createdAtText, updatedAtText, lastSessionAtText string
	err := s.db.QueryRow(`
SELECT p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
WHERE p.device_id = ? AND p.backend_kind = ? AND p.directory = ?
GROUP BY p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at`,
		deviceID, backendKind, directory).Scan(
		&project.ID, &project.DeviceID, &project.BackendKind, &project.OwnerUserID, &project.Directory,
		&project.OpencodeProjectID, &project.Title, &project.VCS, &createdAtText, &updatedAtText, &lastSessionAtText)
	if err != nil {
		return projectResource{}, err
	}
	project.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	project.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	if lastSessionAt, err := time.Parse(time.RFC3339Nano, lastSessionAtText); err == nil {
		project.LastSessionAt = &lastSessionAt
	}
	return project, nil
}

// resolveProjectID returns the persisted project id, falling back to the
// derived id when no row exists (so session upserts proceed before the project
// row is first persisted).
func (s *resourceStore) resolveProjectID(deviceID string, deviceBackendKind string, backendKind string, directory string) string {
	directory = cleanDirectory(directory)
	if directory == "" {
		return ""
	}
	if existing, err := s.projectByDirectory(deviceID, deviceBackendKind, backendKind, directory); err == nil {
		return existing.ID
	}
	return s.projectMetadataID(deviceID, deviceBackendKind, backendKind, directory)
}

func (s *resourceStore) sessionByID(sessionID string) (sessionResource, error) {
	if s == nil || s.db == nil || sessionID == "" {
		return sessionResource{}, sql.ErrNoRows
	}
	var session sessionResource
	var seenAtText string
	err := s.db.QueryRow(`
SELECT s.id, s.device_id, COALESCE(s.project_id, ''), COALESCE(p.opencode_project_id, ''), s.owner_user_id, COALESCE(s.directory, ''), COALESCE(s.title, ''), COALESCE(s.updated_at, ''), s.last_activity_time, s.seen_at, s.parent_id
FROM opencode_sessions s
LEFT JOIN opencode_projects p ON p.id = s.project_id
	WHERE s.id = ?`, sessionID).Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OpencodeProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &session.LastActivityTime, &seenAtText, &session.ParentID)
	if errors.Is(err, sql.ErrNoRows) && isPiSessionID(sessionID) {
		err = s.db.QueryRow(`
SELECT id, device_id, COALESCE(project_id, ''), owner_user_id, COALESCE(cwd, ''), COALESCE(title, ''), modified_at, seen_at
FROM pi_sessions WHERE id = ?`, sessionID).Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &seenAtText)
		session.ParentState = "root"
	} else {
		session.ParentState = parentState(session.ParentID)
	}
	session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
	return session, err
}

// preliminarySessionDelete is the lightweight dataset captured before the
// upstream Agent RPC so the final transaction has the Cloud-known recursive
// IDs without re-running the recursive CTE. It also enumerates the
// opencode_session_id values of prompt watches so push cleanup can cover
// watches whose `session_id` is a CLI session id rather than the opencode
// session id.
type preliminarySessionDelete struct {
	recursiveIDs          []string
	opencodeWatchSessions map[string]struct{}
}

// beginPreliminaryDelete runs the cycle-safe recursive CTE and collects the
// opencode_session_id values of every affected prompt watch. It runs before
// the upstream Agent call so the final transaction can union its result with
// the Agent-confirmed set.
func (s *resourceStore) beginPreliminaryDelete(ctx context.Context, rootID string, deviceID string) (preliminarySessionDelete, error) {
	preliminary := preliminarySessionDelete{opencodeWatchSessions: map[string]struct{}{}}
	if s == nil || s.db == nil {
		return preliminary, errors.New("preliminary delete requires resource store")
	}
	if _, ok := validCanonicalSessionID(rootID); !ok {
		return preliminary, sql.ErrNoRows
	}
	if isPiSessionID(rootID) {
		var found string
		if err := s.db.QueryRowContext(ctx, `SELECT id FROM pi_sessions WHERE id = ? AND device_id = ?`, rootID, deviceID).Scan(&found); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return preliminary, nil
			}
			return preliminary, err
		}
		preliminary.recursiveIDs = []string{found}
		return preliminary, nil
	}
	recursiveIDs, err := recursiveSessionIDsForDelete(ctx, s.db, rootID, deviceID)
	if err != nil {
		return preliminary, err
	}
	if len(recursiveIDs) == 0 {
		return preliminary, nil
	}
	preliminary.recursiveIDs = recursiveIDs

	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(recursiveIDs)), ",")
	args := make([]any, 0, len(recursiveIDs))
	for _, id := range recursiveIDs {
		args = append(args, id)
	}
	rows, err := s.db.QueryContext(ctx, `
SELECT DISTINCT COALESCE(opencode_session_id, '') FROM prompt_watches
WHERE backend_kind = 'opencode'
  AND (session_id IN (`+placeholders+`) OR opencode_session_id IN (`+placeholders+`))`,
		append(args, args...)...)
	if err != nil {
		return preliminary, err
	}
	defer rows.Close()
	for rows.Next() {
		var ocID string
		if err := rows.Scan(&ocID); err != nil {
			return preliminary, err
		}
		if ocID != "" {
			preliminary.opencodeWatchSessions[ocID] = struct{}{}
		}
	}
	return preliminary, rows.Err()
}

// sessionsByIDs fetches many sessions in chunked "WHERE id IN (...)" lookups so
// per-session authorization avoids one query per card.
func (s *resourceStore) sessionsByIDs(ctx context.Context, ids []string) (map[string]sessionResource, error) {
	sessions := make(map[string]sessionResource, len(ids))
	if s == nil || s.db == nil {
		return sessions, nil
	}
	for _, chunk := range chunkStrings(uniqueStrings(ids), maxSQLInPlaceholders) {
		query := `SELECT s.id, s.device_id, COALESCE(s.project_id, ''), COALESCE(p.opencode_project_id, ''), s.owner_user_id, COALESCE(s.directory, ''), COALESCE(s.title, ''), COALESCE(s.updated_at, ''), s.last_activity_time, s.seen_at, s.parent_id
FROM opencode_sessions s
LEFT JOIN opencode_projects p ON p.id = s.project_id
WHERE s.id IN (` + sqlPlaceholders(len(chunk)) + `)`
		rows, err := s.db.QueryContext(ctx, query, sqlStringArgs(chunk)...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var session sessionResource
			var seenAtText string
			if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OpencodeProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &session.LastActivityTime, &seenAtText, &session.ParentID); err != nil {
				rows.Close()
				return nil, err
			}
			session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
			session.ParentState = parentState(session.ParentID)
			sessions[session.ID] = session
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	return sessions, nil
}

// projectsByIDs fetches many projects in chunked "WHERE id IN (...)" lookups.
func (s *resourceStore) projectsByIDs(ctx context.Context, ids []string) (map[string]projectResource, error) {
	projects := make(map[string]projectResource, len(ids))
	if s == nil || s.db == nil {
		return projects, nil
	}
	for _, chunk := range chunkStrings(uniqueStrings(ids), maxSQLInPlaceholders) {
		query := `SELECT p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
WHERE p.id IN (` + sqlPlaceholders(len(chunk)) + `)
GROUP BY p.id, p.device_id, p.backend_kind, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at`
		rows, err := s.db.QueryContext(ctx, query, sqlStringArgs(chunk)...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var project projectResource
			if err := scanProjectResource(rows, &project); err != nil {
				rows.Close()
				return nil, err
			}
			projects[project.ID] = project
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	return projects, nil
}

// grantRolesForUser fetches the caller's grants for many resources of one type
// in chunked "WHERE resource_id IN (...)" lookups.
func (s *resourceStore) grantRolesForUser(ctx context.Context, resourceType string, userID string, resourceIDs []string) (map[string]string, error) {
	roles := make(map[string]string, len(resourceIDs))
	if s == nil || s.db == nil || userID == "" {
		return roles, nil
	}
	for _, chunk := range chunkStrings(uniqueStrings(resourceIDs), maxSQLInPlaceholders) {
		query := `SELECT resource_id, role FROM resource_grants WHERE resource_type = ? AND user_id = ? AND resource_id IN (` + sqlPlaceholders(len(chunk)) + `)`
		args := make([]any, 0, len(chunk)+2)
		args = append(args, resourceType, userID)
		for _, id := range chunk {
			args = append(args, id)
		}
		rows, err := s.db.QueryContext(ctx, query, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, role string
			if err := rows.Scan(&id, &role); err != nil {
				rows.Close()
				return nil, err
			}
			if role == resourceRoleViewer || role == resourceRoleOperator {
				roles[id] = role
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	return roles, nil
}

func sqlStringArgs(values []string) []any {
	args := make([]any, len(values))
	for i, value := range values {
		args[i] = value
	}
	return args
}

func sqlPlaceholders(count int) string {
	if count <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", count), ",")
}

func uniqueStrings(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	unique := make([]string, 0, len(values))
	for _, value := range values {
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		unique = append(unique, value)
	}
	return unique
}

func chunkStrings(values []string, size int) [][]string {
	if size <= 0 {
		size = 1
	}
	chunks := make([][]string, 0, (len(values)+size-1)/size)
	for start := 0; start < len(values); start += size {
		end := min(start+size, len(values))
		chunks = append(chunks, values[start:end])
	}
	return chunks
}

func (s *resourceStore) upsertProjects(ownerUserID string, deviceID string, deviceBackendKind string, body json.RawMessage) {
	if s == nil || s.db == nil || ownerUserID == "" || deviceID == "" || len(body) == 0 {
		return
	}
	var projects []projectMetadata
	if err := json.Unmarshal(body, &projects); err != nil {
		return
	}
	// The catalog path is best-effort and intentionally uses a background
	// context: cancellation of any single HTTP request must not interrupt
	// non-essential metadata persistence for unrelated callers.
	_ = s.upsertProjectBatch(context.Background(), ownerUserID, deviceID, deviceBackendKind, string(protocol.BackendKindOpencode), projects)
}

// pruneProjects 删除设备上不再出现在完整项目目录中的 OpenCode 项目行。
//
// 只删除项目行，不删除会话与授权：项目 id 由设备和目录派生，目录重新出现时
// upsert 会写回同一个 id，会话与项目授权随之恢复关联。
// 调用方必须保证传入的是完整、未截断的全量目录；部分列表会误删有效项目。
func (s *resourceStore) pruneProjects(ctx context.Context, deviceID string, backendKind string, directories []string) (int, error) {
	if s == nil || s.db == nil || deviceID == "" || len(directories) == 0 {
		return 0, nil
	}
	atomicBackend, err := validateAtomicProjectBackend(backendKind)
	if err != nil {
		return 0, err
	}
	keep := make(map[string]struct{}, len(directories))
	for _, directory := range directories {
		cleaned := cleanDirectory(directory)
		if cleaned == "" {
			continue
		}
		keep[cleaned] = struct{}{}
	}
	rows, err := s.db.QueryContext(ctx, `
SELECT id, directory FROM opencode_projects
WHERE device_id = ? AND backend_kind = ?`, deviceID, atomicBackend)
	if err != nil {
		return 0, err
	}
	stale := make([]string, 0)
	for rows.Next() {
		var id, directory string
		if err := rows.Scan(&id, &directory); err != nil {
			rows.Close()
			return 0, err
		}
		if _, ok := keep[cleanDirectory(directory)]; !ok {
			stale = append(stale, id)
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	if err := rows.Close(); err != nil {
		return 0, err
	}
	if len(stale) == 0 {
		return 0, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	for _, chunk := range chunkStrings(stale, maxSQLInPlaceholders) {
		args := make([]any, 0, len(chunk)+2)
		args = append(args, deviceID, atomicBackend)
		for _, id := range chunk {
			args = append(args, id)
		}
		if _, err := tx.ExecContext(ctx, `
DELETE FROM opencode_projects
WHERE device_id = ? AND backend_kind = ? AND id IN (`+sqlPlaceholders(len(chunk))+`)`, args...); err != nil {
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return len(stale), nil
}

// pruneProjectsFromCatalog 以全量项目目录响应为准清理项目行。
// 空目录和无法解析的响应不触发删除：OpenCode 启动中的临时空列表不能被
// 当成「所有项目都已删除」。
func (s *resourceStore) pruneProjectsFromCatalog(ctx context.Context, deviceID string, body json.RawMessage) {
	if s == nil || s.db == nil || deviceID == "" || len(body) == 0 {
		return
	}
	var projects []projectMetadata
	if err := json.Unmarshal(body, &projects); err != nil || len(projects) == 0 {
		return
	}
	directories := make([]string, 0, len(projects))
	for _, project := range projects {
		directories = append(directories, project.Worktree)
	}
	if _, err := s.pruneProjects(ctx, deviceID, string(protocol.BackendKindOpencode), directories); err != nil {
		zap.L().Warn("could not prune stale opencode projects",
			zap.String("deviceID", deviceID),
			zap.Error(err),
		)
	}
}

// upsertCurrentProject persists the single OpenCode /project/current object as
// one durable project resource, deriving its resource ID from the canonical
// returned worktree. It returns explicit errors for malformed or empty bodies,
// missing canonical id/worktree, and DB failures (including ctx cancelation)
// so the caller can surface a deterministic HTTP failure rather than returning
// an upstream success that lacks a durable resource.
func (s *resourceStore) upsertCurrentProject(ctx context.Context, ownerUserID string, deviceID string, deviceBackendKind string, body json.RawMessage) error {
	if s == nil || s.db == nil {
		return errors.New("sharing requires database")
	}
	if ownerUserID == "" || deviceID == "" {
		return errors.New("owner and device are required")
	}
	if len(body) == 0 {
		return errors.New("missing current project body")
	}
	var project projectMetadata
	if err := json.Unmarshal(body, &project); err != nil {
		return fmt.Errorf("invalid current project body: %w", err)
	}
	if strings.TrimSpace(project.ID) == "" {
		return errors.New("current project is missing id")
	}
	if strings.TrimSpace(project.Worktree) == "" {
		return errors.New("current project is missing canonical worktree")
	}
	// /project/current 是用户显式打开工作区的动作：清除该目录的项目删除墓碑，
	// 让已删除的项目可以按用户意图重新登记；catalog 的 /project 列表不会清除。
	return s.upsertProjectBatch(ctx, ownerUserID, deviceID, deviceBackendKind, string(protocol.BackendKindOpencode), []projectMetadata{project}, true)
}

// projectMetadata is the minimal typed view of OpenCode project records used
// by both the catalog-array and single-current persistence paths. The Agent
// only requires id/worktree/vcs to resolve and authorize a workspace.
type projectMetadata struct {
	ID        string `json:"id"`
	Worktree  string `json:"worktree"`
	VCS       string `json:"vcs"`
	Title     string `json:"title"`
	UpdatedAt string `json:"updatedAt"`
}

// upsertProjectBatch writes one or more project rows inside a single context-
// bound transaction so the array and single-object persistence paths share
// the canonical SQL. Callers pass the project list they have already decoded
// and validated. backendKind is the atomic backend all these projects belong
// to (opencode or pi); deviceBackendKind is the device's persisted backendKind.
func (s *resourceStore) upsertProjectBatch(ctx context.Context, ownerUserID string, deviceID string, deviceBackendKind string, backendKind string, projects []projectMetadata, reviveDeleted ...bool) error {
	if s == nil || s.db == nil || len(projects) == 0 {
		return nil
	}
	atomicBackend, err := validateAtomicProjectBackend(backendKind)
	if err != nil {
		return err
	}
	allowRevive := len(reviveDeleted) > 0 && reviveDeleted[0]
	now := time.Now().UTC().Format(time.RFC3339Nano)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, project := range projects {
		directory := cleanDirectory(project.Worktree)
		if directory == "" {
			continue
		}
		if err := s.execProjectUpsert(ctx, tx, ownerUserID, deviceID, deviceBackendKind, atomicBackend, project, now, allowRevive); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// execProjectUpsert writes one project row inside an existing transaction so
// the array and single-object persistence paths share the canonical SQL.
// backendKind is the atomic backend the project belongs to (opencode or pi).
func (s *resourceStore) execProjectUpsert(ctx context.Context, tx *sql.Tx, ownerUserID string, deviceID string, deviceBackendKind string, backendKind string, project projectMetadata, now string, reviveDeleted bool) error {
	directory := cleanDirectory(project.Worktree)
	if directory == "" {
		return errors.New("project is missing canonical worktree")
	}
	if reviveDeleted {
		if _, err := tx.ExecContext(ctx, `DELETE FROM project_deletion_tombstones WHERE device_id = ? AND backend_kind = ? AND directory = ?`, deviceID, backendKind, directory); err != nil {
			return err
		}
	} else {
		deleted, err := projectDeletionTombstoned(ctx, tx, deviceID, backendKind, directory)
		if err != nil {
			return err
		}
		if deleted {
			return nil
		}
	}
	id := s.projectMetadataID(deviceID, deviceBackendKind, backendKind, directory)
	title := filepath.Base(directory)
	if _, err := tx.ExecContext(ctx, `
INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, backend_kind, directory) DO UPDATE SET
  owner_user_id = excluded.owner_user_id,
  opencode_project_id = excluded.opencode_project_id,
  title = excluded.title,
  vcs = excluded.vcs`,
		id, deviceID, backendKind, ownerUserID, directory, nullString(project.ID), title, nullString(project.VCS), now, now); err != nil {
		return err
	}
	return nil
}

// upsertPiProjectBatch persists Pi projects using the caller-supplied
// (already resolved) ids. Unlike the generic project upsert, it never
// re-derives an id from the directory: migration 025 preserves arbitrary
// pre-existing Pi project ids, and the Pi coding-agent path resolves the
// actual persisted id (via projectByDirectory) before calling this. The INSERT
// uses the resolved id and ON CONFLICT(device_id, backend_kind, directory)
// updates only the non-key columns, so a preserved id is never replaced.
func (s *resourceStore) upsertPiProjectBatch(ctx context.Context, ownerUserID string, deviceID string, projects []projectMetadata) error {
	if s == nil || s.db == nil || len(projects) == 0 {
		return nil
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	backendKind := string(protocol.BackendKindPi)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, project := range projects {
		id := strings.TrimSpace(project.ID)
		directory := cleanDirectory(project.Worktree)
		if id == "" || directory == "" {
			continue
		}
		title := strings.TrimSpace(project.Title)
		if title == "" {
			title = piProjectTitle(directory)
		}
		updatedAt := strings.TrimSpace(project.UpdatedAt)
		if _, err := tx.ExecContext(ctx, `
INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, backend_kind, directory) DO UPDATE SET
  owner_user_id = excluded.owner_user_id,
  opencode_project_id = excluded.opencode_project_id,
  title = excluded.title,
  vcs = excluded.vcs,
	updated_at = CASE WHEN excluded.updated_at = '' THEN opencode_projects.updated_at ELSE excluded.updated_at END`,
			id, deviceID, backendKind, ownerUserID, directory, nullString(project.ID), title, nullString(project.VCS), now, updatedAt); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func piProjectTitle(directory string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(directory), `/\\`)
	trimmed = strings.ReplaceAll(trimmed, `\`, "/")
	if index := strings.LastIndexByte(trimmed, '/'); index >= 0 {
		trimmed = trimmed[index+1:]
	}
	if trimmed == "" || (len(trimmed) == 2 && trimmed[1] == ':') {
		return "Pi project"
	}
	return trimmed
}

// upsertSessions keeps omitted parent fields sparse unless the caller has a complete
// session response, where omission means an explicit root. It is a thin wrapper
// over upsertSessionBatch for callers that already hold an encoded body.
func (s *resourceStore) upsertSessions(ownerUserID string, deviceID string, deviceBackendKind string, fallbackDirectory string, body json.RawMessage, completeResponse ...bool) {
	parentKnown := len(completeResponse) > 0 && completeResponse[0]
	s.upsertSessionsAt(ownerUserID, deviceID, deviceBackendKind, fallbackDirectory, body, parentKnown, time.Time{})
}

// upsertSessionsAt persists session metadata for a response that was produced
// by a request sent at requestStartedAt. The timestamp lets a fresh response
// (sent after a deletion committed) lift a stale tombstone for a session that
// the Agent still lists, while an older or unprovable response stays blocked.
func (s *resourceStore) upsertSessionsAt(ownerUserID string, deviceID string, deviceBackendKind string, fallbackDirectory string, body json.RawMessage, parentKnown bool, requestStartedAt time.Time) {
	if s == nil || s.db == nil || ownerUserID == "" || deviceID == "" || len(body) == 0 {
		return
	}
	var sessions []sessionMetadata
	if err := json.Unmarshal(body, &sessions); err != nil {
		var session sessionMetadata
		if err := json.Unmarshal(body, &session); err != nil || session.ID == "" {
			return
		}
		sessions = []sessionMetadata{session}
	}
	_ = s.upsertSessionBatchAt(context.Background(), ownerUserID, deviceID, deviceBackendKind, fallbackDirectory, sessions, parentKnown, requestStartedAt)
}

// upsertSessionBatch persists session metadata without a request send time;
// tombstones keep blocking stale upserts. Callers that know when the Agent
// request was sent use upsertSessionBatchAt.
func (s *resourceStore) upsertSessionBatch(ctx context.Context, ownerUserID string, deviceID string, deviceBackendKind string, fallbackDirectory string, sessions []sessionMetadata, parentKnown bool) error {
	return s.upsertSessionBatchAt(ctx, ownerUserID, deviceID, deviceBackendKind, fallbackDirectory, sessions, parentKnown, time.Time{})
}

// upsertSessionBatchAt persists session metadata in a single bounded transaction
// using multi-row upsert statements of at most sessionMetadataBatchSize rows
// each. The whole batch is committed atomically and aborts promptly when ctx is
// canceled, so a dropped request stops working between batches. The project id
// for each session is resolved against the actual persisted project row so a
// tuple conflict never leaves a session pointing at a generated id that
// differs from the stored one.
func (s *resourceStore) upsertSessionBatchAt(ctx context.Context, ownerUserID string, deviceID string, deviceBackendKind string, fallbackDirectory string, sessions []sessionMetadata, parentKnown bool, requestStartedAt time.Time) error {
	if s == nil || s.db == nil || ownerUserID == "" || deviceID == "" || len(sessions) == 0 {
		return nil
	}
	rows := make([]sessionUpsertRow, 0, len(sessions))
	for _, session := range sessions {
		if session.ID == "" {
			continue
		}
		// OpenCode session IDs live in the "ses_" namespace. A reserved Pi
		// canonical id ("pis_") must never be persisted as an OpenCode session
		// row, or it could collide with a Pi session in shared lookups (req #1).
		if strings.HasPrefix(session.ID, protocol.PiSessionIDPrefix) {
			zap.L().Warn("refusing to persist reserved Pi session id as OpenCode session",
				zap.String("sessionID", session.ID),
				zap.String("deviceID", deviceID),
			)
			continue
		}
		directory := cleanDirectory(session.Directory)
		if directory == "" {
			directory = cleanDirectory(fallbackDirectory)
		}
		projectID := ""
		if directory != "" {
			projectID = s.resolveProjectID(deviceID, deviceBackendKind, string(protocol.BackendKindOpencode), directory)
		}
		parentID := session.parent()
		if parentID == nil && parentKnown {
			root := ""
			parentID = &root
		}
		rows = append(rows, sessionUpsertRow{
			id: session.ID, deviceID: deviceID, projectID: projectID, ownerUserID: ownerUserID,
			directory: directory, title: session.Title, updatedAt: session.UpdatedAt,
			lastActivityTime: session.LastActivityTime, parentID: parentID,
		})
	}
	if len(rows) == 0 {
		return nil
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// 项目删除墓碑优先于会话 tombstone：删除整个项目后，Agent 的旧会话
	// 清单同样不得把项目下的会话写回 Cloud。墓碑只在显式 /project/current
	// 重新打开同一目录时清除。
	deletedProjectDirectories, err := s.projectDeletionTombstonedDirectoriesTx(ctx, tx, deviceID, string(protocol.BackendKindOpencode))
	if err != nil {
		return err
	}
	if len(deletedProjectDirectories) > 0 {
		filtered := make([]sessionUpsertRow, 0, len(rows))
		for _, row := range rows {
			if row.directory == "" {
				filtered = append(filtered, row)
				continue
			}
			if _, deleted := deletedProjectDirectories[row.directory]; deleted {
				continue
			}
			filtered = append(filtered, row)
		}
		rows = filtered
	}
	// Durable tombstones (migration 022) prevent stale metadata upserts from
	// recreating a deleted Session. The filter runs inside the transaction so
	// the upsert and tombstone check are atomic: a deletion that commits
	// between the check and the insert cannot lose the guard.
	tombstoned, tombErr := s.tombstonedSessionIDsBatch(ctx, tx, rows)
	if tombErr != nil {
		return tombErr
	}
	if len(tombstoned) > 0 {
		filtered := make([]sessionUpsertRow, 0, len(rows))
		var lifted []string
		for _, row := range rows {
			record, blocked := tombstoned[row.id]
			if !blocked {
				filtered = append(filtered, row)
				continue
			}
			// 只有同一设备、且请求发出时间晚于删除提交时间的权威响应，才能
			// 证明会话仍然存活。更早的响应可能是在删除前生成的过期数据，必须
			// 继续拦截，避免已删除会话复活。
			if record.deviceID == row.deviceID && !requestStartedAt.IsZero() && requestStartedAt.After(record.deletedAt) {
				lifted = append(lifted, row.id)
				filtered = append(filtered, row)
				continue
			}
		}
		if len(lifted) > 0 {
			if err := deleteSessionTombstones(ctx, tx, lifted); err != nil {
				return err
			}
			zap.L().Info("session tombstones lifted by authoritative listing",
				zap.String("deviceID", deviceID),
				zap.Int("liftedCount", len(lifted)),
			)
		}
		rows = filtered
	}
	if len(rows) == 0 {
		return tx.Commit()
	}
	for start := 0; start < len(rows); start += sessionMetadataBatchSize {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(start+sessionMetadataBatchSize, len(rows))
		if err := execSessionUpsert(ctx, tx, rows[start:end], now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

type sessionUpsertRow struct {
	id               string
	deviceID         string
	projectID        string
	ownerUserID      string
	directory        string
	title            string
	updatedAt        string
	lastActivityTime int64
	parentID         *string
}

func execSessionUpsert(ctx context.Context, tx *sql.Tx, rows []sessionUpsertRow, now string) error {
	values := make([]string, len(rows))
	for i := range rows {
		values[i] = "(?,?,?,?,?,?,?,?,?,?)"
	}
	query := `INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, title, updated_at, last_activity_time, seen_at, parent_id)
VALUES ` + strings.Join(values, ", ") + `
ON CONFLICT(id) DO UPDATE SET
  device_id = excluded.device_id,
  project_id = excluded.project_id,
  owner_user_id = excluded.owner_user_id,
  directory = excluded.directory,
  title = excluded.title,
  updated_at = excluded.updated_at,
  last_activity_time = CASE WHEN excluded.last_activity_time = 0 THEN opencode_sessions.last_activity_time ELSE excluded.last_activity_time END,
  seen_at = excluded.seen_at,
  parent_id = CASE WHEN excluded.parent_id IS NULL THEN opencode_sessions.parent_id ELSE excluded.parent_id END
WHERE opencode_sessions.device_id = excluded.device_id`
	args := make([]any, 0, len(rows)*sessionUpsertColumns)
	for _, row := range rows {
		args = append(args, row.id, row.deviceID, nullString(row.projectID), row.ownerUserID, nullString(row.directory), nullString(row.title), nullString(row.updatedAt), row.lastActivityTime, now, row.parentID)
	}
	_, err := tx.ExecContext(ctx, query, args...)
	return err
}

type sessionMetadata struct {
	ID               string  `json:"id"`
	Title            string  `json:"title"`
	Directory        string  `json:"directory"`
	UpdatedAt        string  `json:"updatedAt"`
	LastActivityTime int64   `json:"lastActivityTime"`
	ParentID         *string `json:"parentID"`
	ParentId         *string `json:"parentId"`
	ParentRaw        *string `json:"parent_id"`
}

func (m sessionMetadata) parent() *string {
	if m.ParentID != nil {
		return m.ParentID
	}
	if m.ParentId != nil {
		return m.ParentId
	}
	return m.ParentRaw
}
func parentState(parent *string) string {
	if parent == nil {
		return "unknown"
	}
	if *parent == "" {
		return "root"
	}
	return "child"
}

// projectMetadataID derives a canonical project id from device, backend and
// directory. For single-backend devices the id is derived from (deviceID,
// directory) only, preserving legacy ids. For hybrid devices the project
// backendKind is mixed in so the same directory yields distinct OpenCode and
// Pi project ids. deviceBackendKind is the device's persisted backendKind;
// backendKind is the atomic backend the project belongs to
// (protocol.BackendKindOpencode or protocol.BackendKindPi).
func (s *resourceStore) projectMetadataID(deviceID string, deviceBackendKind string, backendKind string, directory string) string {
	return projectMetadataIDWithSecret(deviceID, deviceBackendKind, backendKind, directory, s.hmacSecret)
}

func projectMetadataIDWithSecret(deviceID string, deviceBackendKind string, backendKind string, directory string, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(deviceID + "\x00" + directory))
	if deviceBackendKind == string(protocol.BackendKindHybrid) && (backendKind == string(protocol.BackendKindOpencode) || backendKind == string(protocol.BackendKindPi)) {
		mac.Write([]byte("\x00" + backendKind))
	}
	sum := mac.Sum(nil)
	return "projmeta_" + hex.EncodeToString(sum[:16])
}

// validateAtomicProjectBackend ensures a project's backend provenance is an
// atomic backend (opencode or pi). hybrid is a device capability, never a
// project provenance, so it is rejected. Returns the validated backendKind or
// an error.
func validateAtomicProjectBackend(backendKind string) (string, error) {
	switch protocol.BackendKind(backendKind) {
	case protocol.BackendKindOpencode, protocol.BackendKindPi:
		return backendKind, nil
	default:
		return "", fmt.Errorf("project backend must be atomic opencode or pi, got %q", backendKind)
	}
}

func cleanDirectory(value string) string {
	return strings.TrimSpace(value)
}

type grantScanner interface {
	Scan(dest ...any) error
}

func scanResourceGrant(row grantScanner) (ResourceGrant, error) {
	var grant ResourceGrant
	var createdAtText string
	if err := row.Scan(&grant.ID, &grant.ResourceType, &grant.ResourceID, &grant.UserID, &grant.Username, &grant.UserEmail, &grant.Role, &grant.CreatedBy, &createdAtText); err != nil {
		return ResourceGrant{}, err
	}
	grant.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	return grant, nil
}

func validateResourceType(value string) error {
	switch value {
	case resourceTypeDevice, resourceTypeProject, resourceTypeSession:
		return nil
	default:
		return errors.New("invalid resource type")
	}
}

func validateResourceRole(value string) error {
	switch value {
	case resourceRoleViewer, resourceRoleOperator:
		return nil
	default:
		return errors.New("invalid resource role")
	}
}

func roleAllows(actual string, required string) bool {
	return roleRank(actual) >= roleRank(required)
}

func roleRank(role string) int {
	switch role {
	case resourceRoleOperator:
		return 2
	case resourceRoleViewer:
		return 1
	default:
		return 0
	}
}

// sessionDeletionAudience captures the per-user visibility audience for the
// deleted sessions, grouped by (device, project, user). The Cloud publishes a
// session_deleted event per audience entry, and bumps the per-user session
// preference and notification revisions so any cached revision the browser
// holds is forced to refresh on its next reconcile.
type sessionDeletionAudience struct {
	UserID    string
	DeviceID  string
	ProjectID string
}

// sessionDeletionResult captures everything the Cloud commits in a single
// transaction so the HTTP handler can publish the targeted event only after
// commit and so a partial failure leaves Cloud state retryable.
type sessionDeletionResult struct {
	SessionIDs            []string
	DeviceID              string
	ProjectID             string
	RootID                string
	Audience              []sessionDeletionAudience
	PreferenceRevisions   map[string]int64 // "userID|deviceID|projectID" -> new revision
	NotificationRevisions map[string]int64 // "userID" -> new revision
	LockedSubscriptionIDs []string         // subscription IDs that were delivery-locked for this deletion
}

// recursiveSessionIDsForDelete returns the root session and every descendant
// session constrained by device_id, using a recursive CTE over parent_id. The
// CTE uses UNION (not UNION ALL) so a cycle in the parent_id graph terminates
// without infinite recursion. It is bounded to the device's subtree so an
// unrelated device's session cannot be reached by an ID collision or a stale
// parent pointer. The root is always returned first so the audit log keeps a
// stable order.
//
// A depth bound caps the recursion in case a cycle slips through (defense in
// depth); SQLite's expression limit truncates further but a bounded walk is
// cheaper than recovering from a runaway query.
//
// `dbOrTx` may be either a *sql.DB (for the pre-upstream preliminary walk) or
// a *sql.Tx (for the in-transaction recursive walk). Nil returns no IDs.
func recursiveSessionIDsForDelete(ctx context.Context, dbOrTx interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}, rootID string, deviceID string) ([]string, error) {
	if dbOrTx == nil {
		return nil, nil
	}
	rows, err := dbOrTx.QueryContext(ctx, `
WITH RECURSIVE descendants(id, parent_id, depth) AS (
  SELECT id, parent_id, 0 FROM opencode_sessions WHERE id = ? AND device_id = ?
  UNION
  SELECT s.id, s.parent_id, d.depth + 1 FROM opencode_sessions s JOIN descendants d ON s.parent_id = d.id WHERE s.device_id = ? AND d.depth < 256
)
SELECT id FROM descendants ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id`, rootID, deviceID, deviceID, rootID)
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

// sessionDeletionAudienceFor computes the audience (device + project + user)
// for the deleted sessions. Owner/admins and any explicit session grants are
// included; project-level grants contribute as a single per-user project
// audience entry. The audience is captured before the metadata is removed so
// the deletion event can be published after commit and so each recipient's
// preference and notification revisions are bumped atomically with the
// deletion itself.
func sessionDeletionAudienceFor(ctx context.Context, tx *sql.Tx, sessionIDs []string, deviceID string) ([]sessionDeletionAudience, error) {
	audience := make([]sessionDeletionAudience, 0)
	if len(sessionIDs) == 0 {
		return audience, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(sessionIDs)), ",")
	args := make([]any, 0, len(sessionIDs))
	for _, id := range sessionIDs {
		args = append(args, id)
	}
	rows, err := tx.QueryContext(ctx, `
SELECT s.id, s.device_id, COALESCE(s.project_id, ''), s.owner_user_id
FROM opencode_sessions s
WHERE s.id IN (`+placeholders+`)
UNION ALL
SELECT s.id, s.device_id, COALESCE(s.project_id, ''), s.owner_user_id
FROM pi_sessions s
WHERE s.id IN (`+placeholders+`)
ORDER BY 1`, append(args, args...)...)
	if err != nil {
		return nil, err
	}
	type sessionAudienceRow struct {
		DeviceID  string
		ProjectID string
		OwnerID   string
	}
	sessionRows := make(map[string]sessionAudienceRow, len(sessionIDs))
	projectIDs := map[string]struct{}{}
	deviceOwnerID := ""
	for rows.Next() {
		var id, devID, projectID, ownerID string
		if err := rows.Scan(&id, &devID, &projectID, &ownerID); err != nil {
			rows.Close()
			return nil, err
		}
		if devID != deviceID {
			rows.Close()
			return nil, fmt.Errorf("session %s does not belong to device %s", id, deviceID)
		}
		sessionRows[id] = sessionAudienceRow{DeviceID: devID, ProjectID: projectID, OwnerID: ownerID}
		if projectID != "" {
			projectIDs[projectID] = struct{}{}
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}

	// Look up the device owner so device-level audience has a concrete user.
	deviceRows, err := tx.QueryContext(ctx, `SELECT owner_user_id FROM devices WHERE id = ?`, deviceID)
	if err != nil {
		return nil, err
	}
	for deviceRows.Next() {
		var ownerID string
		if err := deviceRows.Scan(&ownerID); err != nil {
			deviceRows.Close()
			return nil, err
		}
		deviceOwnerID = ownerID
	}
	if err := deviceRows.Err(); err != nil {
		deviceRows.Close()
		return nil, err
	}
	if err := deviceRows.Close(); err != nil {
		return nil, err
	}

	audienceSet := map[string]sessionDeletionAudience{}
	adminAudience := map[string]sessionDeletionAudience{}

	// 1) Device owner (single entry per device; their scope is the whole
	// device and they do not depend on a specific project).
	if deviceOwnerID != "" {
		key := deviceOwnerID + "|" + deviceID + "|"
		audienceSet[key] = sessionDeletionAudience{UserID: deviceOwnerID, DeviceID: deviceID, ProjectID: ""}
	}

	// 2) Direct device grants (resource_type = 'device').
	{
		deviceGrantRows, err := tx.QueryContext(ctx, `
SELECT DISTINCT user_id FROM resource_grants WHERE resource_type = ? AND resource_id = ?`,
			resourceTypeDevice, deviceID)
		if err != nil {
			return nil, err
		}
		for deviceGrantRows.Next() {
			var userID string
			if err := deviceGrantRows.Scan(&userID); err != nil {
				deviceGrantRows.Close()
				return nil, err
			}
			if userID == "" {
				continue
			}
			key := userID + "|" + deviceID + "|"
			audienceSet[key] = sessionDeletionAudience{UserID: userID, DeviceID: deviceID, ProjectID: ""}
		}
		if err := deviceGrantRows.Err(); err != nil {
			deviceGrantRows.Close()
			return nil, err
		}
		if err := deviceGrantRows.Close(); err != nil {
			return nil, err
		}
	}

	// 3) Session owners and direct session grants — scoped to each session's
	// own project so we never cross-product project owners across projects.
	for id, row := range sessionRows {
		if row.OwnerID != "" {
			key := row.OwnerID + "|" + deviceID + "|" + row.ProjectID
			audienceSet[key] = sessionDeletionAudience{UserID: row.OwnerID, DeviceID: deviceID, ProjectID: row.ProjectID}
		}
		// Direct session grant for this specific session.
		sgRows, err := tx.QueryContext(ctx, `
SELECT user_id FROM resource_grants WHERE resource_type = ? AND resource_id = ?`,
			resourceTypeSession, id)
		if err != nil {
			return nil, err
		}
		for sgRows.Next() {
			var userID string
			if err := sgRows.Scan(&userID); err != nil {
				sgRows.Close()
				return nil, err
			}
			if userID == "" {
				continue
			}
			key := userID + "|" + deviceID + "|" + row.ProjectID
			audienceSet[key] = sessionDeletionAudience{UserID: userID, DeviceID: deviceID, ProjectID: row.ProjectID}
		}
		if err := sgRows.Err(); err != nil {
			sgRows.Close()
			return nil, err
		}
		if err := sgRows.Close(); err != nil {
			return nil, err
		}
	}

	// 4) Project owners and direct project grants — one row per
	// (project, user) pair; no cross-product across projects.
	if len(projectIDs) > 0 {
		projectList := make([]string, 0, len(projectIDs))
		for pid := range projectIDs {
			projectList = append(projectList, pid)
		}
		projectPlaceholders := strings.TrimSuffix(strings.Repeat("?,", len(projectList)), ",")
		projectArgs := make([]any, 0, len(projectList))
		for _, pid := range projectList {
			projectArgs = append(projectArgs, pid)
		}
		projectRows, err := tx.QueryContext(ctx, `
SELECT id, owner_user_id FROM opencode_projects WHERE id IN (`+projectPlaceholders+`)`,
			projectArgs...)
		if err != nil {
			return nil, err
		}
		for projectRows.Next() {
			var projectID, ownerID string
			if err := projectRows.Scan(&projectID, &ownerID); err != nil {
				projectRows.Close()
				return nil, err
			}
			if ownerID == "" {
				continue
			}
			key := ownerID + "|" + deviceID + "|" + projectID
			audienceSet[key] = sessionDeletionAudience{UserID: ownerID, DeviceID: deviceID, ProjectID: projectID}
		}
		if err := projectRows.Err(); err != nil {
			projectRows.Close()
			return nil, err
		}
		if err := projectRows.Close(); err != nil {
			return nil, err
		}
		// Project grants.
		projectGrantRows, err := tx.QueryContext(ctx, `
SELECT resource_id, user_id FROM resource_grants WHERE resource_type = ? AND resource_id IN (`+projectPlaceholders+`)`,
			append([]any{resourceTypeProject}, projectArgs...)...)
		if err != nil {
			return nil, err
		}
		for projectGrantRows.Next() {
			var projectID, userID string
			if err := projectGrantRows.Scan(&projectID, &userID); err != nil {
				projectGrantRows.Close()
				return nil, err
			}
			if userID == "" {
				continue
			}
			key := userID + "|" + deviceID + "|" + projectID
			audienceSet[key] = sessionDeletionAudience{UserID: userID, DeviceID: deviceID, ProjectID: projectID}
		}
		if err := projectGrantRows.Err(); err != nil {
			projectGrantRows.Close()
			return nil, err
		}
		if err := projectGrantRows.Close(); err != nil {
			return nil, err
		}
	}

	// 5) Active admins (device scope, project omitted).
	adminRows, err := tx.QueryContext(ctx, `SELECT id FROM users WHERE role = 'admin' AND disabled = 0`)
	if err != nil {
		return nil, err
	}
	for adminRows.Next() {
		var adminID string
		if err := adminRows.Scan(&adminID); err != nil {
			adminRows.Close()
			return nil, err
		}
		if adminID == "" {
			continue
		}
		key := adminID + "|" + deviceID + "|"
		adminAudience[key] = sessionDeletionAudience{UserID: adminID, DeviceID: deviceID, ProjectID: ""}
	}
	if err := adminRows.Err(); err != nil {
		adminRows.Close()
		return nil, err
	}
	if err := adminRows.Close(); err != nil {
		return nil, err
	}

	for _, entry := range audienceSet {
		audience = append(audience, entry)
	}
	for _, entry := range adminAudience {
		audience = append(audience, entry)
	}
	return audience, nil
}

// deleteSessionResourcesTx removes the per-session metadata atomically:
// OpenCode or Pi session rows for the IDs, the direct session grants, every user's
// session_preferences for the IDs, the prompt_watches plus their associated
// push_outbox rows and push_outbox_deliveries rows, the Session-targeted
// notifications, and the durable tombstones. Revision ledgers and
// web_push_subscriptions are preserved.
//
// The caller has already acquired the per-device lock, the deviceLifecycleMu,
// the deliveryLocks for every affected subscription, AND notifications.mu.
// This function only manipulates database rows and returns the audience plus
// the bumped revisions so the caller can publish events only after commit.
//
// sessionIDs is the authoritative set of sessions this deletion may clean up:
// the Agent-confirmed IDs when the Agent returned any, otherwise the
// Cloud-known recursive tree (idempotent 404 path or older Agents). Cleanup,
// tombstones, the returned SessionIDs, and the event payload all use this set,
// so a session that was never confirmed as deleted keeps its metadata.
//
// watchIDs and notificationIDs are the affected watch + notification IDs the
// caller revalidated under notifications.mu after locking deliveryLocks.
// This function MUST NOT collect them again: the caller's locks guarantee
// that the IDs are stable and the locked subscriptions cover every outbox
// row we will delete.
func (s *resourceStore) deleteSessionResourcesTx(ctx context.Context, tx *sql.Tx, rootID string, deviceID string, root sessionResource, deletedBy string, sessionIDs []string, watchIDs []string, notificationIDs []string) (sessionDeletionResult, error) {
	result := sessionDeletionResult{DeviceID: deviceID, ProjectID: root.ProjectID, RootID: rootID, PreferenceRevisions: map[string]int64{}, NotificationRevisions: map[string]int64{}}
	if tx == nil {
		return result, errors.New("session deletion requires a transaction")
	}
	if len(sessionIDs) == 0 {
		return result, sql.ErrNoRows
	}
	result.SessionIDs = sessionIDs

	// Capture affected notification users BEFORE soft-deleting so the
	// revision bump only fires for users who actually had a live notification
	// at delete time.
	notifiedUsers, err := sessionDeletionNotifyUsers(ctx, tx, sessionIDs, deviceID)
	if err != nil {
		return result, err
	}

	// Build the audience for event publishing. Use the device owner +
	// device/project/session grants + active admins; avoid the
	// project-owner cross-product by scoping each project owner to its own
	// project.
	audience, err := sessionDeletionAudienceFor(ctx, tx, sessionIDs, deviceID)
	if err != nil {
		return result, err
	}
	result.Audience = audience

	now := time.Now().UTC()
	nowText := now.Format(time.RFC3339Nano)
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(sessionIDs)), ",")
	args := make([]any, 0, len(sessionIDs))
	for _, id := range sessionIDs {
		args = append(args, id)
	}

	// 1) Remove session_preferences across every user for the deleted
	//    sessions and bump per-(user, device, project) preference revisions.
	preferenceProjectRows, err := tx.QueryContext(ctx, `SELECT DISTINCT user_id, device_id, COALESCE(project_id, '') FROM session_preferences WHERE session_id IN (`+placeholders+`)`, args...)
	if err != nil {
		return result, err
	}
	type prefKey struct {
		UserID    string
		DeviceID  string
		ProjectID string
	}
	preferenceKeys := map[prefKey]struct{}{}
	for preferenceProjectRows.Next() {
		var userID, devID, projectID string
		if err := preferenceProjectRows.Scan(&userID, &devID, &projectID); err != nil {
			preferenceProjectRows.Close()
			return result, err
		}
		preferenceKeys[prefKey{userID, devID, projectID}] = struct{}{}
	}
	if err := preferenceProjectRows.Err(); err != nil {
		preferenceProjectRows.Close()
		return result, err
	}
	if err := preferenceProjectRows.Close(); err != nil {
		return result, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM session_preferences WHERE session_id IN (`+placeholders+`)`, args...); err != nil {
		return result, err
	}
	for key := range preferenceKeys {
		if _, err := tx.ExecContext(ctx, `
INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at)
VALUES (?, ?, ?, 1, ?)
ON CONFLICT(user_id, device_id, project_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`,
			key.UserID, key.DeviceID, key.ProjectID, nowText); err != nil {
			return result, err
		}
		var revision int64
		if err := tx.QueryRowContext(ctx, `SELECT revision FROM session_preference_revisions WHERE user_id = ? AND device_id = ? AND project_id = ?`, key.UserID, key.DeviceID, key.ProjectID).Scan(&revision); err != nil {
			return result, err
		}
		result.PreferenceRevisions[key.UserID+"|"+key.DeviceID+"|"+key.ProjectID] = revision
	}

	// 2) Direct session grants. The audience snapshot above remains the
	//    authoritative event recipient set even after the grants are gone,
	//    so cached browsers receive the deletion.
	{
		grantArgs := make([]any, 0, len(sessionIDs)+1)
		grantArgs = append(grantArgs, resourceTypeSession)
		grantArgs = append(grantArgs, args...)
		if _, err := tx.ExecContext(ctx, `DELETE FROM resource_grants WHERE resource_type = ? AND resource_id IN (`+placeholders+`)`, grantArgs...); err != nil {
			return result, err
		}
	}

	// 3) Push safety: delete deliveries, outbox, and watches using the IDs
	//    the caller collected and locked under notifications.mu +
	//    deliveryLocks. Notification-only outbox rows (no watch) MUST be
	//    deleted by notification_id so notification-driven pushes cannot
	//    outlive the deleted notification.
	if len(watchIDs) > 0 {
		watchPlaceholders := strings.TrimSuffix(strings.Repeat("?,", len(watchIDs)), ",")
		watchArgs := make([]any, 0, len(watchIDs))
		for _, id := range watchIDs {
			watchArgs = append(watchArgs, id)
		}
		// Deliveries for watch-driven outbox rows.
		if _, err := tx.ExecContext(ctx, `DELETE FROM push_outbox_deliveries WHERE outbox_id IN (SELECT id FROM push_outbox WHERE watch_id IN (`+watchPlaceholders+`))`, watchArgs...); err != nil {
			return result, err
		}
	}
	if len(notificationIDs) > 0 {
		notifPlaceholders := strings.TrimSuffix(strings.Repeat("?,", len(notificationIDs)), ",")
		notifArgs := make([]any, 0, len(notificationIDs))
		for _, id := range notificationIDs {
			notifArgs = append(notifArgs, id)
		}
		// Deliveries for notification-driven outbox rows.
		if _, err := tx.ExecContext(ctx, `DELETE FROM push_outbox_deliveries WHERE outbox_id IN (SELECT id FROM push_outbox WHERE notification_id IN (`+notifPlaceholders+`))`, notifArgs...); err != nil {
			return result, err
		}
	}
	if len(watchIDs) > 0 || len(notificationIDs) > 0 {
		// Build the outbox delete query covering both watch- and
		// notification-driven outbox rows.
		var queryParts []string
		var outboxArgs []any
		if len(watchIDs) > 0 {
			queryParts = append(queryParts, "watch_id IN ("+strings.TrimSuffix(strings.Repeat("?,", len(watchIDs)), ",")+")")
			for _, id := range watchIDs {
				outboxArgs = append(outboxArgs, id)
			}
		}
		if len(notificationIDs) > 0 {
			queryParts = append(queryParts, "notification_id IN ("+strings.TrimSuffix(strings.Repeat("?,", len(notificationIDs)), ",")+")")
			for _, id := range notificationIDs {
				outboxArgs = append(outboxArgs, id)
			}
		}
		outboxQuery := "DELETE FROM push_outbox WHERE " + strings.Join(queryParts, " OR ")
		if _, err := tx.ExecContext(ctx, outboxQuery, outboxArgs...); err != nil {
			return result, err
		}
	}
	if len(watchIDs) > 0 {
		watchPlaceholders := strings.TrimSuffix(strings.Repeat("?,", len(watchIDs)), ",")
		watchArgs := make([]any, 0, len(watchIDs))
		for _, id := range watchIDs {
			watchArgs = append(watchArgs, id)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM prompt_watches WHERE id IN (`+watchPlaceholders+`)`, watchArgs...); err != nil {
			return result, err
		}
	}

	// 4) Soft-delete Session-targeted notifications. Capture user IDs
	//    above to bump only those revisions after commit.
	{
		notifArgs := make([]any, 0, len(sessionIDs)+2)
		notifArgs = append(notifArgs, nowText, deviceID)
		notifArgs = append(notifArgs, args...)
		if _, err := tx.ExecContext(ctx, `UPDATE notifications SET deleted_at = ? WHERE deleted_at IS NULL AND device_id = ? AND session_id IN (`+placeholders+`)`, notifArgs...); err != nil {
			return result, err
		}
	}

	// 5) Remove the sessions themselves, constrained by device. The tombstone
	//    upsert records the durable authorization snapshot so a retry from
	//    an authorized caller is idempotent and unauthorized callers see an
	//    indistinguishable 404. Tombstones are PERMANENT — no expires_at
	//    column.
	if _, err := tx.ExecContext(ctx, `DELETE FROM opencode_sessions WHERE device_id = ? AND id IN (`+placeholders+`)`, append([]any{deviceID}, args...)...); err != nil {
		return result, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM pi_sessions WHERE device_id = ? AND id IN (`+placeholders+`)`, append([]any{deviceID}, args...)...); err != nil {
		return result, err
	}

	deviceOwnerID := ""
	projectID := root.ProjectID
	sessionOwnerID := ""
	if root.OwnerUserID != "" {
		sessionOwnerID = root.OwnerUserID
	}
	if row := tx.QueryRowContext(ctx, `SELECT owner_user_id FROM devices WHERE id = ?`, deviceID); row != nil {
		var owner string
		if scanErr := row.Scan(&owner); scanErr == nil {
			deviceOwnerID = owner
		} else if !errors.Is(scanErr, sql.ErrNoRows) {
			return result, scanErr
		}
	}

	confirmed := strings.Join(sessionIDs, ",")
	for _, id := range sessionIDs {
		if _, err := tx.ExecContext(ctx, `
INSERT INTO session_deletion_tombstones (session_id, device_id, project_id, session_owner_user_id, device_owner_user_id, deleted_by_user_id, deleted_at, confirmed_session_ids)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  device_id = excluded.device_id,
  project_id = excluded.project_id,
  session_owner_user_id = excluded.session_owner_user_id,
  device_owner_user_id = excluded.device_owner_user_id,
  deleted_by_user_id = excluded.deleted_by_user_id,
  confirmed_session_ids = excluded.confirmed_session_ids`,
			id, deviceID, projectID, nullString(sessionOwnerID), nullString(deviceOwnerID), nullString(deletedBy), nowText, confirmed); err != nil {
			return result, err
		}
	}

	// 6) Bump notification revisions only for the exact users who had a
	//    live notification on the deleted sessions (req #8).
	for userID := range notifiedUsers {
		if _, err := tx.ExecContext(ctx, `INSERT INTO notification_revisions (user_id, revision) VALUES (?, 0) ON CONFLICT(user_id) DO NOTHING`, userID); err != nil {
			return result, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE notification_revisions SET revision = revision + 1 WHERE user_id = ?`, userID); err != nil {
			return result, err
		}
		var revision int64
		if err := tx.QueryRowContext(ctx, `SELECT revision FROM notification_revisions WHERE user_id = ?`, userID).Scan(&revision); err != nil {
			return result, err
		}
		result.NotificationRevisions[userID] = revision
	}
	return result, nil
}

// sessionDeletionNotifyUsers returns the exact user IDs that had a live
// notification matching the deleted sessions. Used to scope notification
// revision bumps so unrelated users are not invalidated.
func sessionDeletionNotifyUsers(ctx context.Context, tx *sql.Tx, sessionIDs []string, deviceID string) (map[string]struct{}, error) {
	users := map[string]struct{}{}
	if len(sessionIDs) == 0 {
		return users, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(sessionIDs)), ",")
	args := make([]any, 0, len(sessionIDs)+1)
	args = append(args, deviceID)
	for _, id := range sessionIDs {
		args = append(args, id)
	}
	rows, err := tx.QueryContext(ctx, `SELECT DISTINCT user_id FROM notifications WHERE deleted_at IS NULL AND device_id = ? AND session_id IN (`+placeholders+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			return nil, err
		}
		users[userID] = struct{}{}
	}
	return users, rows.Err()
}

// isSessionTombstoned reports whether a session has a durable tombstone

// isSessionTombstoned reports whether a session has a durable tombstone
// (ADR-0048). The caller uses this to skip stale metadata upserts that would
// otherwise recreate a deleted Session in the Cloud-owned catalog.
//
// This lookup fails CLOSED on DB error: callers must not silently let stale
// metadata recreate a tombstoned session, so we surface the error and let the
// caller treat it as tombstoned.
func (s *resourceStore) isSessionTombstoned(sessionID string) (bool, error) {
	if s == nil || s.db == nil || sessionID == "" {
		return false, nil
	}
	var count int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM session_deletion_tombstones WHERE session_id = ?`, sessionID).Scan(&count)
	if err != nil {
		return false, err
	}
	return count > 0, nil
}
