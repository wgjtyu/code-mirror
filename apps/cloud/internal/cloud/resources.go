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
	"sort"
	"strings"
	"time"

	"code-mirror/packages/protocol"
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

const (
	resourceTypeDevice  = "device"
	resourceTypeProject = "project"
	resourceTypeSession = "session"

	resourceRoleViewer   = "viewer"
	resourceRoleOperator = "operator"
)

type resourceStore struct {
	db         *sql.DB
	hmacSecret string
}

type projectResource struct {
	ID            string     `json:"id"`
	DeviceID      string     `json:"deviceId"`
	OwnerUserID   string     `json:"ownerUserId"`
	Directory     string     `json:"directory,omitempty"`
	Title         string     `json:"title,omitempty"`
	VCS           string     `json:"vcs,omitempty"`
	AccessRole    string     `json:"accessRole,omitempty"`
	CreatedAt     time.Time  `json:"createdAt"`
	UpdatedAt     time.Time  `json:"updatedAt"`
	LastSessionAt *time.Time `json:"lastSessionAt,omitempty"`
}

type sessionResource struct {
	ID               string    `json:"id"`
	DeviceID         string    `json:"deviceId"`
	ProjectID        string    `json:"projectId,omitempty"`
	Backend          string    `json:"backend,omitempty"`
	OwnerUserID      string    `json:"ownerUserId"`
	Directory        string    `json:"directory,omitempty"`
	Title            string    `json:"title,omitempty"`
	AccessRole       string    `json:"accessRole,omitempty"`
	UpdatedAt        string    `json:"updatedAt,omitempty"`
	LastActivityTime int64     `json:"lastActivityTime,omitempty"`
	SeenAt           time.Time `json:"seenAt"`
	PreferenceState  string    `json:"preferenceState"`
	ParentID         *string   `json:"parentID,omitempty"`
	ParentState      string    `json:"parentState"`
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
JOIN projects p ON p.id = g.resource_id
WHERE g.resource_type = ? AND g.user_id = ?
UNION ALL
SELECT ps.device_id, g.role
FROM resource_grants g
JOIN coding_sessions ps ON ps.id = g.resource_id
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
JOIN coding_sessions ps ON ps.id = g.resource_id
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

// piSessionGrantsForProject returns the set of Pi session IDs the user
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
JOIN coding_sessions ps ON ps.id = g.resource_id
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
JOIN coding_sessions ps ON ps.id = g.resource_id
WHERE g.user_id = ? AND g.resource_type = ? AND ps.project_id = ?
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
	rows, err := s.db.Query(`
SELECT id FROM coding_sessions WHERE project_id = ? AND active = 1`, projectID)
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
SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.modified_at, ''), sess.seen_at)), '')
FROM projects p
LEFT JOIN coding_sessions sess ON sess.project_id = p.id
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.title, p.vcs, p.created_at, p.updated_at
ORDER BY COALESCE(MAX(COALESCE(NULLIF(sess.modified_at, ''), sess.seen_at)), p.updated_at) DESC, p.title, p.directory`)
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
SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.modified_at, ''), sess.seen_at)), '')
FROM projects p
LEFT JOIN coding_sessions sess ON sess.project_id = p.id
WHERE p.owner_user_id = ?
  AND EXISTS (SELECT 1 FROM resource_grants g WHERE g.resource_type = ? AND g.resource_id = p.id)
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.title, p.vcs, p.created_at, p.updated_at
ORDER BY COALESCE(MAX(COALESCE(NULLIF(sess.modified_at, ''), sess.seen_at)), p.updated_at) DESC, p.title, p.directory`, ownerUserID, resourceTypeProject)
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

func (s *resourceStore) listPiSessions() ([]sessionResource, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT ps.id, ps.device_id, COALESCE(ps.project_id, ''), COALESCE(ps.backend, 'pi'), ps.owner_user_id, COALESCE(ps.cwd, ''), COALESCE(ps.title, ''), ps.modified_at, ps.seen_at
FROM coding_sessions ps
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
		if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.Backend, &session.OwnerUserID, &session.Directory, &session.Title, &modifiedAtText, &seenAtText); err != nil {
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

// listOwnedSharedPiSessions returns Pi sessions owned by ownerUserID that carry
// a direct session grant, mapped to the neutral sessionResource view.
// Combined with listOwnedSharedSessions by
// listOwnedSharedSessionsAll.
func (s *resourceStore) listOwnedSharedPiSessions(ownerUserID string) ([]sessionResource, error) {
	if s == nil || s.db == nil || ownerUserID == "" {
		return nil, nil
	}
	rows, err := s.db.Query(`
SELECT ps.id, ps.device_id, COALESCE(ps.project_id, ''), COALESCE(ps.backend, 'pi'), ps.owner_user_id, COALESCE(ps.cwd, ''), COALESCE(ps.title, ''), '' AS updated_at, 0 AS last_activity_time, ps.seen_at, NULL AS parent_id
FROM coding_sessions ps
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
		if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.Backend, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &session.LastActivityTime, &seenAtText, &parentID); err != nil {
			return nil, err
		}
		session.AccessRole = "owner"
		session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
		session.ParentID = nil
		if parentID.Valid {
			v := parentID.String
			session.ParentID = &v
		}
		session.ParentState = "root"
		sessions = append(sessions, session)
	}
	return sessions, rows.Err()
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
SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.modified_at, ''), sess.seen_at)), '')
FROM projects p
LEFT JOIN coding_sessions sess ON sess.project_id = p.id
WHERE p.id = ?
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.title, p.vcs, p.created_at, p.updated_at`, projectID), &project)
	return project, err
}

type projectScanner interface {
	Scan(dest ...any) error
}

func scanProjectResource(scanner projectScanner, project *projectResource) error {
	var createdAtText, updatedAtText, lastSessionAtText string
	if err := scanner.Scan(&project.ID, &project.DeviceID, &project.OwnerUserID, &project.Directory, &project.Title, &project.VCS, &createdAtText, &updatedAtText, &lastSessionAtText); err != nil {
		return err
	}
	project.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	project.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	if lastSessionAt, err := time.Parse(time.RFC3339Nano, lastSessionAtText); err == nil {
		project.LastSessionAt = &lastSessionAt
	}
	return nil
}

// projectByDirectory looks up the persisted (device_id, directory)
// row, preserving migrated IDs. The returned row is whatever the database stores.
func (s *resourceStore) projectByDirectory(deviceID string, directory string) (projectResource, error) {
	if s == nil || s.db == nil || deviceID == "" || directory == "" {
		return projectResource{}, sql.ErrNoRows
	}
	directory = cleanDirectory(directory)
	var project projectResource
	var createdAtText, updatedAtText, lastSessionAtText string
	err := s.db.QueryRow(`
SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.modified_at, ''), sess.seen_at)), '')
FROM projects p
LEFT JOIN coding_sessions sess ON sess.project_id = p.id
WHERE p.device_id = ? AND p.directory = ?
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.title, p.vcs, p.created_at, p.updated_at`,
		deviceID, directory).Scan(
		&project.ID, &project.DeviceID, &project.OwnerUserID, &project.Directory,
		&project.Title, &project.VCS, &createdAtText, &updatedAtText, &lastSessionAtText)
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
func (s *resourceStore) resolveProjectID(deviceID string, directory string) string {
	directory = cleanDirectory(directory)
	if directory == "" {
		return ""
	}
	if existing, err := s.projectByDirectory(deviceID, directory); err == nil {
		return existing.ID
	}
	return s.projectMetadataID(deviceID, directory)
}

func (s *resourceStore) sessionByID(sessionID string) (sessionResource, error) {
	if s == nil || s.db == nil || sessionID == "" {
		return sessionResource{}, sql.ErrNoRows
	}
	var session sessionResource
	var seenAtText string
	err := s.db.QueryRow(`
SELECT id, device_id, COALESCE(project_id, ''), owner_user_id, COALESCE(cwd, ''), COALESCE(title, ''), modified_at, seen_at
FROM coding_sessions WHERE id = ?`, sessionID).Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &seenAtText)
	session.ParentState = "root"
	session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
	return session, err
}

// preliminarySessionDelete is the lightweight dataset captured before the
// upstream Agent RPC so the final transaction has the Cloud-known session IDs
// without re-running the lookup.
type preliminarySessionDelete struct {
	recursiveIDs []string
}

// beginPreliminaryDelete verifies that the root session belongs to the device
// before the upstream Agent call. Pi sessions have no parent tree, so the root
// is the only ID.
func (s *resourceStore) beginPreliminaryDelete(ctx context.Context, rootID string, deviceID string) (preliminarySessionDelete, error) {
	preliminary := preliminarySessionDelete{}
	if s == nil || s.db == nil {
		return preliminary, errors.New("preliminary delete requires resource store")
	}
	if _, ok := validPiSessionID(rootID); !ok {
		return preliminary, sql.ErrNoRows
	}
	var found string
	if err := s.db.QueryRowContext(ctx, `SELECT id FROM coding_sessions WHERE id = ? AND device_id = ?`, rootID, deviceID).Scan(&found); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return preliminary, nil
		}
		return preliminary, err
	}
	preliminary.recursiveIDs = []string{found}
	return preliminary, nil
}

// sessionsByIDs fetches many sessions in chunked "WHERE id IN (...)" lookups so
// per-session authorization avoids one query per card.
func (s *resourceStore) sessionsByIDs(ctx context.Context, ids []string) (map[string]sessionResource, error) {
	sessions := make(map[string]sessionResource, len(ids))
	if s == nil || s.db == nil {
		return sessions, nil
	}
	for _, chunk := range chunkStrings(uniqueStrings(ids), maxSQLInPlaceholders) {
		query := `SELECT id, device_id, COALESCE(project_id, ''), owner_user_id, COALESCE(cwd, ''), COALESCE(title, ''), modified_at, seen_at
FROM coding_sessions
WHERE id IN (` + sqlPlaceholders(len(chunk)) + `)`
		rows, err := s.db.QueryContext(ctx, query, sqlStringArgs(chunk)...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var session sessionResource
			var seenAtText string
			if err := rows.Scan(&session.ID, &session.DeviceID, &session.ProjectID, &session.OwnerUserID, &session.Directory, &session.Title, &session.UpdatedAt, &seenAtText); err != nil {
				rows.Close()
				return nil, err
			}
			session.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAtText)
			session.ParentState = "root"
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
		query := `SELECT p.id, p.device_id, p.owner_user_id, p.directory, COALESCE(p.title, ''), COALESCE(p.vcs, ''), p.created_at, p.updated_at, COALESCE(MAX(COALESCE(NULLIF(sess.modified_at, ''), sess.seen_at)), '')
FROM projects p
LEFT JOIN coding_sessions sess ON sess.project_id = p.id
WHERE p.id IN (` + sqlPlaceholders(len(chunk)) + `)
GROUP BY p.id, p.device_id, p.owner_user_id, p.directory, p.title, p.vcs, p.created_at, p.updated_at`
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

// projectMetadata is the minimal typed view of Pi project records.
type projectMetadata struct {
	ID        string `json:"id"`
	Worktree  string `json:"worktree"`
	VCS       string `json:"vcs"`
	Title     string `json:"title"`
	UpdatedAt string `json:"updatedAt"`
}

// upsertPiProjectBatch persists Pi projects using the caller-supplied
// (already resolved) ids. Unlike the generic project upsert, it never
// re-derives an id from the directory: migration 025 preserves arbitrary
// pre-existing Pi project ids, and the Pi coding-agent path resolves the
// actual persisted id (via projectByDirectory) before calling this. The INSERT
// uses the resolved id and ON CONFLICT(device_id, directory)
// updates only the non-key columns, so a preserved id is never replaced.
func (s *resourceStore) upsertPiProjectBatch(ctx context.Context, ownerUserID string, deviceID string, projects []projectMetadata) error {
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
INSERT INTO projects (id, device_id, owner_user_id, directory, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, directory) DO UPDATE SET
  owner_user_id = excluded.owner_user_id,
  title = excluded.title,
  vcs = excluded.vcs,
	updated_at = CASE WHEN excluded.updated_at = '' THEN projects.updated_at ELSE excluded.updated_at END`,
			id, deviceID, ownerUserID, directory, title, nullString(project.VCS), now, updatedAt); err != nil {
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

// projectMetadataID derives a stable project id from device and directory.
func (s *resourceStore) projectMetadataID(deviceID string, directory string) string {
	return projectMetadataIDWithSecret(deviceID, directory, s.hmacSecret)
}

func projectMetadataIDWithSecret(deviceID string, directory string, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(deviceID + "\x00" + directory))
	sum := mac.Sum(nil)
	return "projmeta_" + hex.EncodeToString(sum[:16])
}

func tombstoneBackend(value string) string {
	backend := protocol.NormalizeBackend(value)
	if err := protocol.ValidateBackendID(backend); err != nil {
		return protocol.BackendPi
	}
	return backend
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

// recursiveSessionIDsForDelete returns the Pi session id when it belongs to
// the device. Pi sessions have no parent/child tree.
func recursiveSessionIDsForDelete(ctx context.Context, dbOrTx interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}, rootID string, deviceID string) ([]string, error) {
	if dbOrTx == nil {
		return nil, nil
	}
	rows, err := dbOrTx.QueryContext(ctx, `SELECT id FROM coding_sessions WHERE id = ? AND device_id = ?`, rootID, deviceID)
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
FROM coding_sessions s
WHERE s.id IN (`+placeholders+`)
ORDER BY 1`, args...)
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
SELECT id, owner_user_id FROM projects WHERE id IN (`+projectPlaceholders+`)`,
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
// Pi session rows for the IDs, the direct session grants, every user's
// session_preferences for the IDs, the push_outbox rows and
// push_outbox_deliveries rows, the Session-targeted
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
func (s *resourceStore) deleteSessionResourcesTx(ctx context.Context, tx *sql.Tx, rootID string, deviceID string, root sessionResource, deletedBy string, sessionIDs []string, notificationIDs []string) (sessionDeletionResult, error) {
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

	// 3) Push safety: delete deliveries and outbox rows using the IDs the
	//    caller collected and locked under notifications.mu + deliveryLocks.
	//    Notification-driven pushes must not outlive the deleted notification.
	if len(notificationIDs) > 0 {
		notifPlaceholders := strings.TrimSuffix(strings.Repeat("?,", len(notificationIDs)), ",")
		notifArgs := make([]any, 0, len(notificationIDs))
		for _, id := range notificationIDs {
			notifArgs = append(notifArgs, id)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM push_outbox_deliveries WHERE outbox_id IN (SELECT id FROM push_outbox WHERE notification_id IN (`+notifPlaceholders+`))`, notifArgs...); err != nil {
			return result, err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM push_outbox WHERE notification_id IN (`+notifPlaceholders+`)`, notifArgs...); err != nil {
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
	// 删除前记录每个会话的后端，墓碑必须保留归属（ADR-0163）。
	sessionBackends := make(map[string]string, len(sessionIDs))
	if rows, err := tx.QueryContext(ctx, `SELECT id, COALESCE(backend, 'pi') FROM coding_sessions WHERE device_id = ? AND id IN (`+placeholders+`)`, append([]any{deviceID}, args...)...); err != nil {
		return result, err
	} else {
		for rows.Next() {
			var id, backend string
			if scanErr := rows.Scan(&id, &backend); scanErr == nil {
				sessionBackends[id] = backend
			}
		}
		if closeErr := rows.Close(); closeErr != nil {
			return result, closeErr
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM coding_sessions WHERE device_id = ? AND id IN (`+placeholders+`)`, append([]any{deviceID}, args...)...); err != nil {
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
INSERT INTO session_deletion_tombstones (session_id, device_id, backend, project_id, session_owner_user_id, device_owner_user_id, deleted_by_user_id, deleted_at, confirmed_session_ids)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  device_id = excluded.device_id,
  backend = excluded.backend,
  project_id = excluded.project_id,
  session_owner_user_id = excluded.session_owner_user_id,
  device_owner_user_id = excluded.device_owner_user_id,
  deleted_by_user_id = excluded.deleted_by_user_id,
  confirmed_session_ids = excluded.confirmed_session_ids`,
			id, deviceID, tombstoneBackend(sessionBackends[id]), projectID, nullString(sessionOwnerID), nullString(deviceOwnerID), nullString(deletedBy), nowText, confirmed); err != nil {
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
