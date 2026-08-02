package cloud

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

const (
	defaultSessionCatalogLimit = 30
	maxSessionCatalogLimit     = 30
	maxSessionCatalogBodyBytes = 8 << 20
	sessionCatalogCursorTTL    = 10 * time.Minute
)

type sessionCatalogCard struct {
	protocol.SessionCatalogCard
	PreferenceState string `json:"preferenceState"`
	Cached          bool   `json:"cached,omitempty"`
}

type projectSessionsResponse struct {
	Items              []sessionCatalogCard `json:"items"`
	NextCursor         string               `json:"nextCursor,omitempty"`
	CatalogRevision    string               `json:"catalogRevision"`
	PreferenceRevision int64                `json:"preferenceRevision"`
	ArchivedCount      *int                 `json:"archivedCount,omitempty"`
	Truncated          bool                 `json:"truncated"`
}

type sessionCatalogCursor struct {
	UserID             string `json:"u"`
	DeviceID           string `json:"d"`
	ProjectID          string `json:"p"`
	Section            string `json:"s"`
	CatalogRevision    string `json:"c"`
	PreferenceRevision int64  `json:"r"`
	VisibilityRevision string `json:"v"`
	Offset             int    `json:"o"`
	ExpiresAt          int64  `json:"e"`
}

func (s *Server) handleListProjectSessions(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	project, deviceID, section, limit, cursor, err := s.projectSessionListRequest(user, r)
	if err != nil {
		status, code := http.StatusBadRequest, "invalid_session_catalog_request"
		if errors.Is(err, errProjectNotFound) {
			status, code = http.StatusNotFound, "project_not_found"
		}
		writeError(w, status, code, err.Error())
		return
	}

	catalog, fullCatalogRevision, tunnel, err := s.requestSessionCatalog(r.Context(), deviceID, project)
	if err != nil {
		status, code := tunnelHTTPError(err)
		if errors.Is(err, errAgentOffline) {
			status, code = http.StatusServiceUnavailable, "agent_offline"
		}
		if errors.Is(err, errInvalidSessionCatalog) {
			status, code = http.StatusBadGateway, "invalid_session_catalog"
		}
		writeError(w, status, code, err.Error())
		return
	}

	preferences, err := s.resources.listSessionPreferences(user.ID, deviceID, project.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "session_preferences_list_failed", err.Error())
		return
	}
	s.deviceLifecycleMu.Lock()
	if !s.devices.active(deviceID) || s.tunnels.get(deviceID) != tunnel {
		s.deviceLifecycleMu.Unlock()
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent connection changed")
		return
	}
	s.cacheSessionCatalogMetadataLocked(project.OwnerUserID, deviceID, project.Directory, catalog.Sessions)
	visibleCatalog := s.visibleSessionCatalog(user, catalog.Sessions)
	visibilityRevision := s.resources.sessionCatalogVisibilityRevision(user.ID, deviceID, project.ID)
	reconciled, err := s.resources.reconcileArchivedSessionPreferences(user.ID, deviceID, project.ID, visibleCatalog, preferences)
	s.deviceLifecycleMu.Unlock()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "session_preferences_reconcile_failed", err.Error())
		return
	}
	if reconciled.Changed {
		s.preferenceEvents.send(sessionPreferenceEvent{TargetUserID: user.ID, DeviceID: deviceID, ProjectID: project.ID, Revision: reconciled.Revision})
		preferences, err = s.resources.listSessionPreferences(user.ID, deviceID, project.ID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "session_preferences_list_failed", err.Error())
			return
		}
	}
	if sessionCatalogCursorStale(cursor, fullCatalogRevision, preferences.Revision, visibilityRevision) {
		writeError(w, http.StatusConflict, "cursor_stale", "session catalog or preferences changed")
		return
	}
	items, archivedCount := s.composeProjectSessionCards(user, project, visibleCatalog, preferences.Preferences, section)
	offset := 0
	if cursor != nil {
		offset = cursor.Offset
	}
	if offset > len(items) {
		writeError(w, http.StatusBadRequest, "invalid_session_catalog_cursor", "cursor offset is invalid")
		return
	}
	end := min(offset+limit, len(items))
	response := projectSessionsResponse{
		Items:              items[offset:end],
		CatalogRevision:    sessionCatalogPublicRevision(visibleCatalog),
		PreferenceRevision: preferences.Revision,
		Truncated:          false,
	}
	if section == "active" {
		response.ArchivedCount = &archivedCount
	}
	if end < len(items) {
		next, err := s.signSessionCatalogCursor(sessionCatalogCursor{
			UserID: user.ID, DeviceID: deviceID, ProjectID: project.ID, Section: section,
			CatalogRevision: fullCatalogRevision, PreferenceRevision: preferences.Revision, VisibilityRevision: visibilityRevision,
			Offset: end, ExpiresAt: time.Now().Add(sessionCatalogCursorTTL).Unix(),
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "session_catalog_cursor_failed", "could not create cursor")
			return
		}
		response.NextCursor = next
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) visibleSessionCatalog(user User, catalog []protocol.SessionCatalogCard) []protocol.SessionCatalogCard {
	visible := make([]protocol.SessionCatalogCard, 0, len(catalog))
	for _, card := range catalog {
		if s.canAccessSession(user, card.ID, resourceRoleViewer) {
			visible = append(visible, card)
		}
	}
	return visible
}

func sessionCatalogPublicRevision(catalog []protocol.SessionCatalogCard) string {
	body, _ := json.Marshal(catalog)
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

var (
	errProjectNotFound       = errors.New("project not found")
	errAgentOffline          = errors.New("device agent is offline")
	errInvalidSessionCatalog = errors.New("invalid session catalog")
)

func (s *Server) projectSessionListRequest(user User, r *http.Request) (projectResource, string, string, int, *sessionCatalogCursor, error) {
	project, err := s.resources.projectByID(r.PathValue("id"))
	deviceID := strings.TrimSpace(r.URL.Query().Get("deviceId"))
	if err != nil || deviceID == "" || project.DeviceID != deviceID || s.projectAccessRole(user, project) == "" {
		return projectResource{}, "", "", 0, nil, errProjectNotFound
	}
	section := strings.TrimSpace(r.URL.Query().Get("section"))
	if section == "" {
		section = "active"
	}
	if section != "active" && section != "archived" {
		return projectResource{}, "", "", 0, nil, errors.New("section must be active or archived")
	}
	limit := defaultSessionCatalogLimit
	if value := strings.TrimSpace(r.URL.Query().Get("limit")); value != "" {
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > maxSessionCatalogLimit {
			return projectResource{}, "", "", 0, nil, errors.New("limit must be between 1 and 30")
		}
	}
	var cursor *sessionCatalogCursor
	if value := strings.TrimSpace(r.URL.Query().Get("cursor")); value != "" {
		cursor, err = s.verifySessionCatalogCursor(value)
		if err != nil || !sessionCatalogCursorMatches(cursor, user.ID, deviceID, project.ID, section) || cursor.Offset < 0 {
			return projectResource{}, "", "", 0, nil, errors.New("invalid session catalog cursor")
		}
	}
	return project, deviceID, section, limit, cursor, nil
}

func sessionCatalogCursorMatches(cursor *sessionCatalogCursor, userID string, deviceID string, projectID string, section string) bool {
	return cursor != nil && cursor.UserID == userID && cursor.DeviceID == deviceID && cursor.ProjectID == projectID && cursor.Section == section
}

func sessionCatalogCursorStale(cursor *sessionCatalogCursor, catalogRevision string, preferenceRevision int64, visibilityRevision string) bool {
	return cursor != nil && (cursor.CatalogRevision != catalogRevision || cursor.PreferenceRevision != preferenceRevision || cursor.VisibilityRevision != visibilityRevision)
}

func (s *Server) requestSessionCatalog(parent context.Context, deviceID string, project projectResource) (protocol.SessionCatalog, string, *agentTunnel, error) {
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		return protocol.SessionCatalog{}, "", nil, errAgentOffline
	}
	ctx, cancel := context.WithTimeout(parent, opencodeLargeMessageRPCTimeout)
	defer cancel()
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: project.Directory})
	if err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	if sessionCatalogFallbackSupported(response) {
		response, err = tunnel.request(ctx, protocol.Envelope{
			Method: http.MethodGet, Path: "/session", ProjectPath: project.Directory,
			Query: "directory=" + url.QueryEscape(project.Directory) + "&roots=true&limit=1000",
		})
		if err != nil {
			return protocol.SessionCatalog{}, "", tunnel, err
		}
		if !response.OK {
			return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
		}
		catalog, err := legacySessionCatalog(response.Body)
		if err != nil {
			return protocol.SessionCatalog{}, "", tunnel, err
		}
		response.Body, _ = json.Marshal(catalog)
	}
	if !response.OK {
		return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
	}
	catalog, err := decodeSessionCatalog(response.Body)
	if err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	if catalog.Revision == "" {
		catalog.Revision = sessionCatalogPublicRevision(catalog.Sessions)
	}
	// Agent revisions are diagnostic only; cursor integrity uses canonical cards.
	fullRevision := sessionCatalogPublicRevision(catalog.Sessions)
	return catalog, fullRevision, tunnel, nil
}

// cacheSessionCatalogMetadataLocked is called only while deviceLifecycleMu is held.
func (s *Server) cacheSessionCatalogMetadataLocked(ownerUserID, deviceID, directory string, cards []protocol.SessionCatalogCard) {
	metadata := make([]sessionMetadata, 0, len(cards))
	for _, card := range cards {
		metadata = append(metadata, sessionMetadata{ID: card.ID, Title: card.Title, Directory: directory, UpdatedAt: card.UpdatedAt, LastActivityTime: card.LastActivityTime})
	}
	body, _ := json.Marshal(metadata)
	s.resources.upsertSessions(ownerUserID, deviceID, directory, body)
}

func sessionCatalogFallbackSupported(response protocol.Envelope) bool {
	return !response.OK && (response.Status == http.StatusNotFound ||
		response.Status == http.StatusForbidden && response.Error == "path not allowed")
}

func legacySessionCatalog(body []byte) (protocol.SessionCatalog, error) {
	if len(body) > maxSessionCatalogBodyBytes {
		return protocol.SessionCatalog{}, errInvalidSessionCatalog
	}
	var sessions []json.RawMessage
	if err := json.Unmarshal(body, &sessions); err != nil || len(sessions) > 10000 {
		return protocol.SessionCatalog{}, errInvalidSessionCatalog
	}
	cards := make([]protocol.SessionCatalogCard, 0, len(sessions))
	for _, raw := range sessions {
		card, err := legacySessionCatalogCard(raw)
		if err != nil || strings.TrimSpace(card.ID) == "" {
			return protocol.SessionCatalog{}, errInvalidSessionCatalog
		}
		if card.ParentID != "" {
			continue
		}
		cards = append(cards, card)
	}
	sort.SliceStable(cards, func(i, j int) bool {
		if cards[i].LastActivityTime != cards[j].LastActivityTime {
			return cards[i].LastActivityTime > cards[j].LastActivityTime
		}
		return cards[i].ID > cards[j].ID
	})
	return protocol.SessionCatalog{Sessions: cards, Revision: sessionCatalogPublicRevision(cards)}, nil
}

func legacySessionCatalogCard(raw json.RawMessage) (protocol.SessionCatalogCard, error) {
	var card protocol.SessionCatalogCard
	if err := json.Unmarshal(raw, &card); err != nil {
		return protocol.SessionCatalogCard{}, err
	}
	var source struct {
		ParentID  string          `json:"parentId"`
		ParentRaw string          `json:"parent_id"`
		ProjectID string          `json:"projectId"`
		Time      json.RawMessage `json:"time"`
	}
	if err := json.Unmarshal(raw, &source); err != nil {
		return protocol.SessionCatalogCard{}, err
	}
	if card.ParentID == "" {
		card.ParentID = source.ParentID
	}
	if card.ParentID == "" {
		card.ParentID = source.ParentRaw
	}
	if card.ProjectID == "" {
		card.ProjectID = source.ProjectID
	}
	if card.LastActivityTime == 0 {
		card.LastActivityTime = legacySessionActivityTime(card, source.Time)
	}
	if card.LastActivityAt == "" && card.LastActivityTime > 0 {
		card.LastActivityAt = time.UnixMilli(card.LastActivityTime).UTC().Format(time.RFC3339Nano)
	}
	return card, nil
}

func legacySessionActivityTime(card protocol.SessionCatalogCard, rawTime json.RawMessage) int64 {
	for _, value := range []string{card.UpdatedAt, card.SeenAt, card.CreatedAt} {
		if parsed, err := time.Parse(time.RFC3339Nano, value); err == nil {
			return parsed.UnixMilli()
		}
	}
	var timestamp struct {
		Updated int64 `json:"updated"`
		Created int64 `json:"created"`
	}
	if json.Unmarshal(rawTime, &timestamp) == nil {
		if timestamp.Updated > 0 {
			return normalizeLegacyTimestamp(timestamp.Updated)
		}
		return normalizeLegacyTimestamp(timestamp.Created)
	}
	var value int64
	if json.Unmarshal(rawTime, &value) == nil {
		return normalizeLegacyTimestamp(value)
	}
	return 0
}

func normalizeLegacyTimestamp(value int64) int64 {
	if value > 0 && value < 100000000000 {
		return value * 1000
	}
	return value
}

func decodeSessionCatalog(body []byte) (protocol.SessionCatalog, error) {
	if len(body) > maxSessionCatalogBodyBytes {
		return protocol.SessionCatalog{}, errInvalidSessionCatalog
	}
	var catalog protocol.SessionCatalog
	if err := json.Unmarshal(body, &catalog); err != nil || len(catalog.Sessions) > 10000 {
		return protocol.SessionCatalog{}, errInvalidSessionCatalog
	}
	for _, card := range catalog.Sessions {
		if strings.TrimSpace(card.ID) == "" {
			return protocol.SessionCatalog{}, errInvalidSessionCatalog
		}
	}
	seen := make(map[string]struct{}, len(catalog.Sessions))
	for _, card := range catalog.Sessions {
		if _, ok := seen[card.ID]; ok {
			return protocol.SessionCatalog{}, errInvalidSessionCatalog
		}
		seen[card.ID] = struct{}{}
	}
	return catalog, nil
}

func (s *Server) composeProjectSessionCards(user User, project projectResource, catalog []protocol.SessionCatalogCard, preferences []sessionPreference, section string) ([]sessionCatalogCard, int) {
	states := make(map[string]string, len(preferences))
	for _, preference := range preferences {
		states[preference.SessionID] = preference.State
	}
	seen := make(map[string]bool, len(catalog))
	items := make([]sessionCatalogCard, 0, len(catalog))
	archivedCount := 0
	for _, card := range catalog {
		if seen[card.ID] {
			continue
		}
		seen[card.ID] = true
		state := states[card.ID]
		if state == sessionPreferenceArchived {
			archivedCount++
		}
		if (section == "archived") != (state == sessionPreferenceArchived) {
			continue
		}
		items = append(items, sessionCatalogCard{SessionCatalogCard: card, PreferenceState: preferenceState(state)})
	}
	for sessionID, state := range states {
		if seen[sessionID] {
			continue
		}
		session, err := s.resources.sessionByID(sessionID)
		if err != nil || session.ProjectID != project.ID || !s.canAccessSession(user, sessionID, resourceRoleViewer) {
			continue
		}
		if state == sessionPreferenceArchived {
			archivedCount++
		}
		if section == "archived" {
			if state != sessionPreferenceArchived {
				continue
			}
		} else if state != sessionPreferenceStarred {
			continue
		}
		items = append(items, sessionCatalogCard{SessionCatalogCard: protocol.SessionCatalogCard{ID: session.ID, Title: session.Title, Directory: session.Directory, UpdatedAt: session.UpdatedAt, LastActivityTime: sessionActivityTime(session)}, PreferenceState: state, Cached: true})
	}
	sort.Slice(items, func(i, j int) bool {
		leftStarred := items[i].PreferenceState == sessionPreferenceStarred
		rightStarred := items[j].PreferenceState == sessionPreferenceStarred
		if section == "active" && leftStarred != rightStarred {
			return leftStarred
		}
		if items[i].LastActivityTime != items[j].LastActivityTime {
			return items[i].LastActivityTime > items[j].LastActivityTime
		}
		return items[i].ID > items[j].ID
	})
	return items, archivedCount
}

func preferenceState(state string) string {
	if state == sessionPreferenceStarred || state == sessionPreferenceArchived {
		return state
	}
	return sessionPreferenceNormal
}

func sessionActivityTime(session sessionResource) int64 {
	if session.LastActivityTime > 0 {
		return session.LastActivityTime
	}
	if value, err := time.Parse(time.RFC3339Nano, session.UpdatedAt); err == nil {
		return value.UnixMilli()
	}
	return session.SeenAt.UnixMilli()
}

func (s *Server) signSessionCatalogCursor(cursor sessionCatalogCursor) (string, error) {
	payload, err := json.Marshal(cursor)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, []byte(s.resources.hmacSecret))
	_, _ = mac.Write(payload)
	return base64.RawURLEncoding.EncodeToString(payload) + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

func (s *Server) verifySessionCatalogCursor(value string) (*sessionCatalogCursor, error) {
	parts := strings.Split(value, ".")
	if len(parts) != 2 {
		return nil, errors.New("invalid cursor")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, err
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, []byte(s.resources.hmacSecret))
	_, _ = mac.Write(payload)
	if !hmac.Equal(signature, mac.Sum(nil)) {
		return nil, errors.New("invalid cursor signature")
	}
	var cursor sessionCatalogCursor
	if err := json.Unmarshal(payload, &cursor); err != nil || cursor.ExpiresAt < time.Now().Unix() {
		return nil, errors.New("expired or invalid cursor")
	}
	return &cursor, nil
}
