package cloud

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

const (
	sessionPreferenceNormal   = "normal"
	sessionPreferenceStarred  = "starred"
	sessionPreferenceArchived = "archived"
)

type updateSessionPreferenceRequest struct {
	DeviceID string `json:"deviceId"`
	State    string `json:"state"`
}

type sessionPreference struct {
	DeviceID           string    `json:"deviceId"`
	SessionID          string    `json:"sessionId"`
	ProjectID          string    `json:"projectId"`
	State              string    `json:"state"`
	StateChangedAt     time.Time `json:"stateChangedAt"`
	UpdatedAt          time.Time `json:"updatedAt"`
	stateChangedAtText string
}

type sessionPreferencesResponse struct {
	Preferences []sessionPreference `json:"preferences"`
	Revision    int64               `json:"revision,string"`
}

type updateSessionPreferenceResponse struct {
	Preference *sessionPreference `json:"preference"`
	Revision   int64              `json:"revision,string"`
}

func validSessionPreferenceState(state string) bool {
	switch state {
	case sessionPreferenceNormal, sessionPreferenceStarred, sessionPreferenceArchived:
		return true
	default:
		return false
	}
}

func (s *resourceStore) listSessionPreferences(userID string, deviceID string, projectID string) (sessionPreferencesResponse, error) {
	response := sessionPreferencesResponse{Preferences: []sessionPreference{}}
	if s == nil || s.db == nil {
		return response, errors.New("session preferences require database")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return response, err
	}
	defer tx.Rollback()
	rows, err := tx.Query(`
SELECT device_id, session_id, project_id, state, state_changed_at, updated_at
FROM session_preferences
WHERE user_id = ? AND device_id = ? AND project_id = ?
ORDER BY state_changed_at DESC, session_id`, userID, deviceID, projectID)
	if err != nil {
		return response, err
	}
	defer rows.Close()
	for rows.Next() {
		var preference sessionPreference
		var stateChangedAt, updatedAt string
		if err := rows.Scan(&preference.DeviceID, &preference.SessionID, &preference.ProjectID, &preference.State, &stateChangedAt, &updatedAt); err != nil {
			return response, err
		}
		preference.StateChangedAt, _ = time.Parse(time.RFC3339Nano, stateChangedAt)
		preference.stateChangedAtText = stateChangedAt
		preference.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAt)
		response.Preferences = append(response.Preferences, preference)
	}
	if err := rows.Err(); err != nil {
		return response, err
	}
	err = tx.QueryRow(`SELECT revision FROM session_preference_revisions WHERE user_id = ? AND device_id = ? AND project_id = ?`, userID, deviceID, projectID).Scan(&response.Revision)
	if err == sql.ErrNoRows {
		return response, tx.Commit()
	}
	if err != nil {
		return response, err
	}
	return response, tx.Commit()
}

type reconcileSessionPreferencesResult struct {
	Changed  bool
	Revision int64
}

const sessionActivityClockSkew = 5 * time.Minute

// reconcileArchivedSessionPreferences only considers the already-loaded,
// user-specific snapshot and live visible cards. The first SQL operation is
// the conditional delete to avoid upgrading a read transaction to a writer.
func (s *resourceStore) reconcileArchivedSessionPreferences(userID, deviceID, projectID string, cards []protocol.SessionCatalogCard, snapshot sessionPreferencesResponse) (reconcileSessionPreferencesResult, error) {
	return s.reconcileArchivedSessionPreferencesAt(userID, deviceID, projectID, cards, snapshot, time.Now().UTC())
}

func (s *resourceStore) reconcileArchivedSessionPreferencesAt(userID, deviceID, projectID string, cards []protocol.SessionCatalogCard, snapshot sessionPreferencesResponse, now time.Time) (reconcileSessionPreferencesResult, error) {
	result := reconcileSessionPreferencesResult{Revision: snapshot.Revision}
	if s == nil || s.db == nil {
		return result, errors.New("session preferences require database")
	}
	activity := make(map[string]int64, len(cards))
	for _, card := range cards {
		if card.LastActivityTime > 0 && card.LastActivityTime <= now.Add(sessionActivityClockSkew).UnixMilli() {
			activity[card.ID] = card.LastActivityTime
		}
	}
	tx, err := s.db.Begin()
	if err != nil {
		return result, err
	}
	defer tx.Rollback()
	deleted := 0
	for _, preference := range snapshot.Preferences {
		if preference.State != sessionPreferenceArchived || preference.StateChangedAt.IsZero() || preference.StateChangedAt.UnixMilli() <= 0 {
			continue
		}
		lastActivity, ok := activity[preference.SessionID]
		if !ok || lastActivity <= preference.StateChangedAt.UnixMilli() {
			continue
		}
		changedAt := preference.stateChangedAtText
		if changedAt == "" {
			changedAt = preference.StateChangedAt.Format(time.RFC3339Nano)
		}
		row, err := tx.Exec(`DELETE FROM session_preferences WHERE user_id = ? AND device_id = ? AND project_id = ? AND session_id = ? AND state = 'archived' AND state_changed_at = ?`, userID, deviceID, projectID, preference.SessionID, changedAt)
		if err != nil {
			return result, err
		}
		count, err := row.RowsAffected()
		if err != nil {
			return result, err
		}
		deleted += int(count)
	}
	if deleted == 0 {
		return result, tx.Commit()
	}
	nowText := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := tx.Exec(`INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(user_id, device_id, project_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`, userID, deviceID, projectID, nowText); err != nil {
		return result, err
	}
	if err := tx.QueryRow(`SELECT revision FROM session_preference_revisions WHERE user_id = ? AND device_id = ? AND project_id = ?`, userID, deviceID, projectID).Scan(&result.Revision); err != nil {
		return result, err
	}
	if err := tx.Commit(); err != nil {
		return result, err
	}
	result.Changed = true
	return result, nil
}

func (s *resourceStore) updateSessionPreference(userID string, session sessionResource, state string) (updateSessionPreferenceResponse, error) {
	if s == nil || s.db == nil {
		return updateSessionPreferenceResponse{}, errors.New("session preferences require database")
	}
	if session.ProjectID == "" {
		return updateSessionPreferenceResponse{}, sql.ErrNoRows
	}
	now := time.Now().UTC()
	nowText := now.Format(time.RFC3339Nano)
	tx, err := s.db.Begin()
	if err != nil {
		return updateSessionPreferenceResponse{}, err
	}
	defer tx.Rollback()

	response := updateSessionPreferenceResponse{}
	if state == sessionPreferenceNormal {
		if _, err := tx.Exec(`DELETE FROM session_preferences WHERE user_id = ? AND device_id = ? AND session_id = ?`, userID, session.DeviceID, session.ID); err != nil {
			return response, err
		}
	} else {
		if _, err := tx.Exec(`
INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(user_id, device_id, session_id) DO UPDATE SET
  project_id = excluded.project_id,
  state = excluded.state,
  state_changed_at = excluded.state_changed_at,
  updated_at = excluded.updated_at`, userID, session.DeviceID, session.ID, session.ProjectID, state, nowText, nowText); err != nil {
			return response, err
		}
		response.Preference = &sessionPreference{DeviceID: session.DeviceID, SessionID: session.ID, ProjectID: session.ProjectID, State: state, StateChangedAt: now, UpdatedAt: now}
	}
	if _, err := tx.Exec(`
INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at)
VALUES (?, ?, ?, 1, ?)
ON CONFLICT(user_id, device_id, project_id) DO UPDATE SET
  revision = revision + 1,
  updated_at = excluded.updated_at`, userID, session.DeviceID, session.ProjectID, nowText); err != nil {
		return response, err
	}
	if err := tx.QueryRow(`SELECT revision FROM session_preference_revisions WHERE user_id = ? AND device_id = ? AND project_id = ?`, userID, session.DeviceID, session.ProjectID).Scan(&response.Revision); err != nil {
		return response, err
	}
	if err := tx.Commit(); err != nil {
		return response, err
	}
	return response, nil
}

func (s *resourceStore) sessionPreferenceRevision(userID string, deviceID string, projectID string) (int64, error) {
	var revision int64
	err := s.db.QueryRow(`SELECT revision FROM session_preference_revisions WHERE user_id = ? AND device_id = ? AND project_id = ?`, userID, deviceID, projectID).Scan(&revision)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	return revision, err
}

func (s *Server) handleUpdateSessionPreference(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	var request updateSessionPreferenceRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid session preference request")
		return
	}
	request.DeviceID = strings.TrimSpace(request.DeviceID)
	request.State = strings.TrimSpace(request.State)
	if request.DeviceID == "" || !validSessionPreferenceState(request.State) {
		writeError(w, http.StatusBadRequest, "invalid_session_preference", "deviceId and a valid state are required")
		return
	}
	session, err := s.resources.sessionByID(r.PathValue("id"))
	if err != nil || session.DeviceID != request.DeviceID || session.ProjectID == "" || session.ParentState != "root" || !s.canAccessSession(user, session.ID, resourceRoleViewer) {
		writeError(w, http.StatusNotFound, "session_not_found", "session not found")
		return
	}
	response, err := s.resources.updateSessionPreference(user.ID, session, request.State)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "session_preference_update_failed", err.Error())
		return
	}
	s.preferenceEvents.send(sessionPreferenceEvent{TargetUserID: user.ID, DeviceID: session.DeviceID, ProjectID: session.ProjectID, Revision: response.Revision})
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleListSessionPreferences(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	project, err := s.resources.projectByID(r.PathValue("id"))
	deviceID := strings.TrimSpace(r.URL.Query().Get("deviceId"))
	// A Pi project must not surface through the generic OpenCode route; return
	// the same non-disclosing 404 as the other generic project routes.
	if err == nil && s.isPiBackendProject(project) {
		writeError(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	if err != nil || deviceID == "" || project.DeviceID != deviceID || !s.canAccessProject(user, project.ID, resourceRoleViewer) {
		writeError(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	response, err := s.resources.listSessionPreferences(user.ID, deviceID, project.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "session_preferences_list_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, response)
}
