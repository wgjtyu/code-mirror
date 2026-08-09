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
	"strings"
	"time"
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
	OwnerUserID       string     `json:"ownerUserId"`
	Directory         string     `json:"directory"`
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
WHERE g.resource_type = ? AND g.user_id = ?`, resourceTypeProject, userID, resourceTypeSession, userID)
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
WHERE g.resource_type = ? AND g.user_id = ? AND s.project_id = ?`, resourceTypeSession, userID, projectID)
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
ORDER BY resource_type, resource_id, role`, userID, resourceTypeDevice, deviceID, userID, resourceTypeProject, projectID, userID, resourceTypeSession, projectID)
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
	rows, err := s.db.Query("SELECT id FROM opencode_sessions WHERE project_id = ?", projectID)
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
SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at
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
SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
WHERE p.owner_user_id = ?
  AND EXISTS (SELECT 1 FROM resource_grants g WHERE g.resource_type = ? AND g.resource_id = p.id)
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at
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

func (s *resourceStore) projectByID(projectID string) (projectResource, error) {
	if s == nil || s.db == nil || projectID == "" {
		return projectResource{}, sql.ErrNoRows
	}
	var project projectResource
	err := scanProjectResource(s.db.QueryRow(`
SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
WHERE p.id = ?
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at`, projectID), &project)
	return project, err
}

type projectScanner interface {
	Scan(dest ...any) error
}

func scanProjectResource(scanner projectScanner, project *projectResource) error {
	var createdAtText, updatedAtText, lastSessionAtText string
	if err := scanner.Scan(&project.ID, &project.DeviceID, &project.OwnerUserID, &project.Directory, &project.OpencodeProjectID, &project.Title, &project.VCS, &createdAtText, &updatedAtText, &lastSessionAtText); err != nil {
		return err
	}
	project.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	project.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	if lastSessionAt, err := time.Parse(time.RFC3339Nano, lastSessionAtText); err == nil {
		project.LastSessionAt = &lastSessionAt
	}
	return nil
}

func (s *resourceStore) projectByDirectory(deviceID string, directory string) (projectResource, error) {
	if s == nil || s.db == nil || deviceID == "" || directory == "" {
		return projectResource{}, sql.ErrNoRows
	}
	return s.projectByID(s.projectMetadataID(deviceID, cleanDirectory(directory)))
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
	session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
	session.ParentState = parentState(session.ParentID)
	return session, err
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
		query := `SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.opencode_project_id, ''), COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.updated_at, ''), sess.seen_at)), '')
FROM opencode_projects p
LEFT JOIN opencode_sessions sess ON sess.project_id = p.id
WHERE p.id IN (` + sqlPlaceholders(len(chunk)) + `)
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.opencode_project_id, p.title, p.vcs, p.created_at, p.updated_at`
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

func (s *resourceStore) upsertProjects(ownerUserID string, deviceID string, body json.RawMessage) {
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
	_ = s.upsertProjectBatch(context.Background(), ownerUserID, deviceID, projects)
}

// upsertCurrentProject persists the single OpenCode /project/current object as
// one durable project resource, deriving its resource ID from the canonical
// returned worktree. It returns explicit errors for malformed or empty bodies,
// missing canonical id/worktree, and DB failures (including ctx cancelation)
// so the caller can surface a deterministic HTTP failure rather than returning
// an upstream success that lacks a durable resource.
func (s *resourceStore) upsertCurrentProject(ctx context.Context, ownerUserID string, deviceID string, body json.RawMessage) error {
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
	return s.upsertProjectBatch(ctx, ownerUserID, deviceID, []projectMetadata{project})
}

// projectMetadata is the minimal typed view of OpenCode project records used
// by both the catalog-array and single-current persistence paths. The Agent
// only requires id/worktree/vcs to resolve and authorize a workspace.
type projectMetadata struct {
	ID       string `json:"id"`
	Worktree string `json:"worktree"`
	VCS      string `json:"vcs"`
}

// upsertProjectBatch writes one or more project rows inside a single context-
// bound transaction so the array and single-object persistence paths share
// the canonical SQL. Callers pass the project list they have already decoded
// and validated.
func (s *resourceStore) upsertProjectBatch(ctx context.Context, ownerUserID string, deviceID string, projects []projectMetadata) error {
	if s == nil || s.db == nil || len(projects) == 0 {
		return nil
	}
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
		if err := s.execProjectUpsert(ctx, tx, ownerUserID, deviceID, project, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// execProjectUpsert writes one project row inside an existing transaction so
// the array and single-object persistence paths share the canonical SQL.
func (s *resourceStore) execProjectUpsert(ctx context.Context, tx *sql.Tx, ownerUserID string, deviceID string, project projectMetadata, now string) error {
	directory := cleanDirectory(project.Worktree)
	if directory == "" {
		return errors.New("project is missing canonical worktree")
	}
	id := s.projectMetadataID(deviceID, directory)
	title := filepath.Base(directory)
	if _, err := tx.ExecContext(ctx, `
INSERT INTO opencode_projects (id, device_id, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, directory) DO UPDATE SET
  owner_user_id = excluded.owner_user_id,
  opencode_project_id = excluded.opencode_project_id,
  title = excluded.title,
  vcs = excluded.vcs,
  updated_at = excluded.updated_at`,
		id, deviceID, ownerUserID, directory, nullString(project.ID), title, nullString(project.VCS), now, now); err != nil {
		return err
	}
	return nil
}

// upsertSessions keeps omitted parent fields sparse unless the caller has a complete
// session response, where omission means an explicit root. It is a thin wrapper
// over upsertSessionBatch for callers that already hold an encoded body.
func (s *resourceStore) upsertSessions(ownerUserID string, deviceID string, fallbackDirectory string, body json.RawMessage, completeResponse ...bool) {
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
	parentKnown := len(completeResponse) > 0 && completeResponse[0]
	_ = s.upsertSessionBatch(context.Background(), ownerUserID, deviceID, fallbackDirectory, sessions, parentKnown)
}

// upsertSessionBatch persists session metadata in a single bounded transaction
// using multi-row upsert statements of at most sessionMetadataBatchSize rows
// each. The whole batch is committed atomically and aborts promptly when ctx is
// canceled, so a dropped request stops working between batches.
func (s *resourceStore) upsertSessionBatch(ctx context.Context, ownerUserID string, deviceID string, fallbackDirectory string, sessions []sessionMetadata, parentKnown bool) error {
	if s == nil || s.db == nil || ownerUserID == "" || deviceID == "" || len(sessions) == 0 {
		return nil
	}
	rows := make([]sessionUpsertRow, 0, len(sessions))
	for _, session := range sessions {
		if session.ID == "" {
			continue
		}
		directory := cleanDirectory(session.Directory)
		if directory == "" {
			directory = cleanDirectory(fallbackDirectory)
		}
		projectID := ""
		if directory != "" {
			projectID = s.projectMetadataID(deviceID, directory)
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
  parent_id = CASE WHEN excluded.parent_id IS NULL THEN opencode_sessions.parent_id ELSE excluded.parent_id END`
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

func (s *resourceStore) projectMetadataID(deviceID string, directory string) string {
	return projectMetadataIDWithSecret(deviceID, directory, s.hmacSecret)
}

func projectMetadataIDWithSecret(deviceID string, directory string, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(deviceID + "\x00" + directory))
	sum := mac.Sum(nil)
	return "projmeta_" + hex.EncodeToString(sum[:16])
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
