package cloud

import (
	"bytes"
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
	"go.uber.org/zap"
)

const (
	defaultSessionCatalogLimit = 30
	maxSessionCatalogLimit     = 30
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
	PreferenceRevision int64                `json:"preferenceRevision,string"`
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
	piCatalog := s.isPiBackendProject(project)
	startedAt := time.Now()
	if piCatalog {
		zap.L().Info("pi_recent_catalog_requested",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.String("section", section),
			zap.Int("limit", limit),
		)
	}

	// Pi 目录优先使用设备推送的快照：它已经包含完整会话集合、标题和时间戳，
	// 不需要每次请求都经隧道读取设备（ADR-0113）。快照缺失或过期时回退。
	var catalog protocol.SessionCatalog
	var fullCatalogRevision string
	cacheHit := false
	if piCatalog {
		if cards, revision, ok := s.piCatalogCards(deviceID, project); ok {
			catalog = protocol.SessionCatalog{Sessions: cards, Revision: revision}
			fullCatalogRevision = revision
			cacheHit = true
			zap.L().Info("pi_recent_catalog_served_from_snapshot",
				zap.String("deviceID", deviceID),
				zap.String("projectID", project.ID),
				zap.Int("cardCount", len(cards)),
			)
		}
	}
	if !cacheHit {
		catalog, fullCatalogRevision, _, err = s.requestSessionCatalog(r.Context(), user, deviceID, project)
	}
	if err != nil {
		if piCatalog {
			zap.L().Warn("pi_recent_catalog_failed",
				zap.String("deviceID", deviceID),
				zap.String("projectID", project.ID),
				zap.String("stage", "session_catalog"),
				zap.String("errorCode", errorCodeForSessionCatalog(err)),
				zap.Duration("duration", time.Since(startedAt)),
			)
		}
		status, code := tunnelHTTPError(err)
		if errors.Is(err, errAgentOffline) {
			status, code = http.StatusServiceUnavailable, "agent_offline"
		}
		if errors.Is(err, errInvalidSessionCatalog) {
			status, code = http.StatusBadGateway, "invalid_session_catalog"
		}
		if errors.Is(err, errSessionCatalogStale) {
			status, code = http.StatusConflict, "session_catalog_stale"
		}
		var agentErr *sessionCatalogAgentError
		if errors.As(err, &agentErr) {
			status, code = agentErr.status, agentErr.code
		}
		writeError(w, status, code, err.Error())
		return
	}

	preferences, err := s.resources.listSessionPreferences(user.ID, deviceID, project.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "session_preferences_list_failed", err.Error())
		return
	}
	visibleCatalog := s.visibleSessionCatalog(user, catalog.Sessions)
	visibilityRevision := s.resources.sessionCatalogVisibilityRevision(user.ID, deviceID, project.ID)
	reconciled, err := s.resources.reconcileArchivedSessionPreferences(user.ID, deviceID, project.ID, visibleCatalog, preferences)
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
		Truncated:          catalog.Truncated,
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
	if piCatalog {
		zap.L().Info("pi_recent_catalog_completed",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.Int("catalogCount", len(catalog.Sessions)),
			zap.Int("visibleCount", len(visibleCatalog)),
			zap.Int("itemCount", len(response.Items)),
			zap.Int("archivedCount", archivedCount),
			zap.Duration("duration", time.Since(startedAt)),
		)
	}
}

func errorCodeForSessionCatalog(err error) string {
	switch {
	case errors.Is(err, errAgentOffline):
		return "agent_offline"
	case errors.Is(err, errInvalidSessionCatalog):
		return "invalid_session_catalog"
	case errors.Is(err, errSessionCatalogStale):
		return "session_catalog_stale"
	default:
		var agentErr *sessionCatalogAgentError
		if errors.As(err, &agentErr) {
			return agentErr.code
		}
		return "request_failed"
	}
}

func (s *Server) visibleSessionCatalog(user User, catalog []protocol.SessionCatalogCard) []protocol.SessionCatalogCard {
	if len(catalog) == 0 {
		return nil
	}
	ids := make([]string, 0, len(catalog))
	for _, card := range catalog {
		ids = append(ids, card.ID)
	}
	allowed := s.bulkSessionAccess(user, ids)
	visible := make([]protocol.SessionCatalogCard, 0, len(catalog))
	for _, card := range catalog {
		if allowed[card.ID] {
			visible = append(visible, card)
		}
	}
	return visible
}

// bulkSessionAccess reports which sessions the user may view using batched
// lookups, so authorization does not issue one query per catalog card. It
// mirrors canAccessSession's viewer decision for every session in the batch.
func (s *Server) bulkSessionAccess(user User, sessionIDs []string) map[string]bool {
	allowed := make(map[string]bool, len(sessionIDs))
	if len(sessionIDs) == 0 {
		return allowed
	}
	if user.Role == "admin" {
		for _, id := range sessionIDs {
			allowed[id] = true
		}
		return allowed
	}
	sessions, _ := s.resources.sessionsByIDs(context.Background(), sessionIDs)
	if len(sessions) == 0 {
		return allowed
	}
	deviceIDs := make([]string, 0, 1)
	projectIDs := make([]string, 0, 1)
	seenDevices := map[string]bool{}
	seenProjects := map[string]bool{}
	for _, session := range sessions {
		if session.DeviceID != "" && !seenDevices[session.DeviceID] {
			seenDevices[session.DeviceID] = true
			deviceIDs = append(deviceIDs, session.DeviceID)
		}
		if session.ProjectID != "" && !seenProjects[session.ProjectID] {
			seenProjects[session.ProjectID] = true
			projectIDs = append(projectIDs, session.ProjectID)
		}
	}
	deviceGrants, _ := s.resources.grantRolesForUser(context.Background(), resourceTypeDevice, user.ID, deviceIDs)
	projectGrants, _ := s.resources.grantRolesForUser(context.Background(), resourceTypeProject, user.ID, projectIDs)
	sessionGrants, _ := s.resources.grantRolesForUser(context.Background(), resourceTypeSession, user.ID, sessionIDs)
	projects, _ := s.resources.projectsByIDs(context.Background(), projectIDs)
	deviceAccess := make(map[string]bool, len(deviceIDs))
	for _, deviceID := range deviceIDs {
		deviceAccess[deviceID] = s.devices.active(deviceID) && (s.devices.owns(user, deviceID) || deviceGrants[deviceID] != "")
	}
	projectAccess := make(map[string]bool, len(projectIDs))
	for _, projectID := range projectIDs {
		project := projects[projectID]
		projectAccess[projectID] = project.OwnerUserID == user.ID || deviceAccess[project.DeviceID] || projectGrants[projectID] != ""
	}
	for _, id := range sessionIDs {
		session, ok := sessions[id]
		if !ok {
			continue
		}
		if session.OwnerUserID == user.ID || deviceAccess[session.DeviceID] || (session.ProjectID != "" && projectAccess[session.ProjectID]) || sessionGrants[id] != "" {
			allowed[id] = true
		}
	}
	return allowed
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
	errSessionCatalogStale   = errors.New("session catalog became stale")
)

type sessionCatalogAgentError struct {
	status  int
	code    string
	message string
}

func (e *sessionCatalogAgentError) Error() string {
	return e.message
}

func newSessionCatalogAgentError(response protocol.Envelope) error {
	switch response.Status {
	case http.StatusBadRequest:
		return &sessionCatalogAgentError{status: http.StatusBadRequest, code: "project_scope_invalid", message: "project is unavailable on the device agent"}
	case http.StatusForbidden:
		return &sessionCatalogAgentError{status: http.StatusForbidden, code: "project_scope_denied", message: "project is unavailable on the device agent"}
	case http.StatusNotFound, http.StatusNotImplemented:
		return &sessionCatalogAgentError{status: http.StatusNotImplemented, code: "session_catalog_unsupported", message: "session catalog is not supported by the device agent"}
	case http.StatusTooManyRequests:
		return &sessionCatalogAgentError{status: http.StatusTooManyRequests, code: "agent_busy", message: "device agent is busy"}
	case http.StatusServiceUnavailable:
		return &sessionCatalogAgentError{status: http.StatusServiceUnavailable, code: "agent_unavailable", message: "device agent is unavailable"}
	default:
		return &sessionCatalogAgentError{status: http.StatusBadGateway, code: "agent_request_failed", message: "device agent could not load the session catalog"}
	}
}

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

func (s *Server) requestSessionCatalog(parent context.Context, user User, deviceID string, project projectResource) (protocol.SessionCatalog, string, *agentTunnel, error) {
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		return protocol.SessionCatalog{}, "", nil, errAgentOffline
	}
	ctx, cancel := context.WithTimeout(parent, opencodeLargeMessageRPCTimeout)
	defer cancel()
	if s.isPiBackendProject(project) {
		return s.requestPiSessionCatalog(ctx, user, deviceID, project, tunnel)
	}
	// Record the catalog request send time so a fresh catalog can lift a stale
	// session tombstone for a session that is still alive upstream.
	catalogRequestStartedAt := time.Now()
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: project.Directory, Target: protocol.RouteTargetOpencode})
	if err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	if sessionCatalogFallbackSupported(response) {
		var cards []protocol.SessionCatalogCard
		seenIDs := map[string]bool{}
		seenRawIDs := map[string]bool{}
		truncated := false
		var usedBytes int64
		var pageResponse protocol.Envelope
		for offset := 0; ; offset += 100 {
			if err := ctx.Err(); err != nil {
				return protocol.SessionCatalog{}, "", tunnel, err
			}
			pageResponse, err = tunnel.request(ctx, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: project.Directory,
				Query:  "directory=" + url.QueryEscape(project.Directory) + "&roots=true&limit=100&offset=" + strconv.Itoa(offset),
				Target: protocol.RouteTargetOpencode})
			if err != nil {
				return protocol.SessionCatalog{}, "", tunnel, err
			}
			if !pageResponse.OK {
				return protocol.SessionCatalog{}, "", tunnel, newSessionCatalogAgentError(pageResponse)
			}
			remaining := int64(protocol.MaxSessionCatalogBodyBytes) - usedBytes
			if remaining <= 0 {
				truncated = true
				break
			}
			body := pageResponse.Body
			if int64(len(body)) > remaining {
				body = body[:remaining+1]
			}
			usedBytes += int64(len(body))
			if int64(len(body)) > remaining {
				truncated = true
				break
			}
			page, rawCount, rawIDs, parseErr := legacySessionCatalog(body)
			if parseErr != nil {
				return protocol.SessionCatalog{}, "", tunnel, parseErr
			}
			for _, card := range page.Sessions {
				if seenIDs[card.ID] {
					continue
				}
				seenIDs[card.ID] = true
				cards = append(cards, card)
			}
			newRawIDs := 0
			for _, id := range rawIDs {
				if id == "" || seenRawIDs[id] {
					continue
				}
				seenRawIDs[id] = true
				newRawIDs++
			}
			if rawCount > 100 || (rawCount == 100 && newRawIDs == 0) {
				truncated = true
				break
			}
			if rawCount < 100 {
				break
			}
		}
		catalog := protocol.SessionCatalog{Sessions: cards, Truncated: truncated, Revision: sessionCatalogPublicRevision(cards)}
		response = pageResponse
		response.Body = marshalSessionCatalogBody(catalog)
	}
	if !response.OK {
		return protocol.SessionCatalog{}, "", tunnel, newSessionCatalogAgentError(response)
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
	if err := parent.Err(); err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	metadata := make([]sessionMetadata, 0, len(catalog.Sessions))
	for _, card := range catalog.Sessions {
		if err := parent.Err(); err != nil {
			return protocol.SessionCatalog{}, "", tunnel, err
		}
		if strings.TrimSpace(card.ParentID) != "" {
			continue
		}
		root := ""
		metadata = append(metadata, sessionMetadata{ID: card.ID, Title: card.Title, Directory: project.Directory, UpdatedAt: card.UpdatedAt, LastActivityTime: card.LastActivityTime, ParentID: &root})
	}
	// The per-device lifecycle lock keeps the stale-tunnel check atomic with the
	// persisted metadata for this device, without blocking other devices' tunnel
	// admission or lifecycle operations behind a server-wide lock.
	unlock := s.deviceLocks.lock(deviceID)
	defer unlock()
	if !s.devices.active(deviceID) || s.tunnels.get(deviceID) != tunnel {
		return protocol.SessionCatalog{}, "", tunnel, errSessionCatalogStale
	}
	if err := s.resources.upsertSessionBatchAt(parent, project.OwnerUserID, deviceID, string(s.devices.backendKind(deviceID)), project.Directory, metadata, true, catalogRequestStartedAt); err != nil {
		// A failed metadata persist must surface as a retryable error so the
		// client never marks Web discovery complete when the safe partial
		// catalog was not persisted. Cancellation is propagated too: a dropped
		// request stops working between batches instead of reporting success.
		if parent.Err() != nil {
			return protocol.SessionCatalog{}, "", tunnel, parent.Err()
		}
		zap.L().Warn("could not persist session catalog metadata",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.Int("sessions", len(metadata)),
			zap.Error(err),
		)
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	return catalog, fullRevision, tunnel, nil
}

func (s *Server) requestPiSessionCatalog(ctx context.Context, user User, deviceID string, project projectResource, tunnel *agentTunnel) (protocol.SessionCatalog, string, *agentTunnel, error) {
	unlockOperation, err := s.piOperationLocks.lockContext(ctx, deviceID)
	if err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	defer unlockOperation()
	unlockDevice, err := s.deviceLocks.lockContext(ctx, deviceID)
	if err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	if !s.devices.active(deviceID) || s.tunnels.get(deviceID) != tunnel {
		unlockDevice()
		return protocol.SessionCatalog{}, "", tunnel, errSessionCatalogStale
	}
	unlockDevice()
	startedAt := time.Now()
	owner := s.devices.ownerUserID(deviceID)
	authCtx := piAuthContext{
		projectID:     project.ID,
		projectPath:   project.Directory,
		deviceOwner:   owner,
		projectViewer: s.projectDirectAccessRole(user, project) != "",
	}
	if !authCtx.projectViewer {
		authCtx.grantedSessions = s.resources.piSessionGrantsForProject(user.ID, project.ID)
	}
	body, err := json.Marshal(map[string]string{"operation": protocol.PiOpSessionList, "cwd": project.Directory})
	if err != nil {
		return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
	}
	zap.L().Info("pi_recent_catalog_agent_request",
		zap.String("deviceID", deviceID),
		zap.String("projectID", project.ID),
		zap.String("operation", protocol.PiOpSessionList),
	)
	response, err := tunnel.request(ctx, protocol.Envelope{
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Target:      protocol.RouteTargetPi,
		ProjectPath: project.Directory,
		ProjectID:   project.ID,
		Body:        body,
		TimeoutMS:   30000,
	})
	if err != nil {
		zap.L().Warn("pi_recent_catalog_failed",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.String("stage", "agent_request"),
			zap.String("errorCode", "tunnel_request_failed"),
			zap.Duration("duration", time.Since(startedAt)),
		)
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	if !response.OK {
		zap.L().Warn("pi_recent_catalog_agent_rejected",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.Int("status", response.Status),
			zap.Int("responseBytes", len(response.Body)),
		)
		return protocol.SessionCatalog{}, "", tunnel, newSessionCatalogAgentError(response)
	}
	if len(response.Body) > int(protocol.MaxSessionCatalogBodyBytes) || !hasNonNullJSONMember(response.Body, "sessions") {
		zap.L().Warn("pi_recent_catalog_agent_response_invalid",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.Int("status", response.Status),
			zap.Int("responseBytes", len(response.Body)),
		)
		return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
	}
	var results protocol.PiSessionListResults
	if err := decodeSidecarResponse(&results, response.Body); err != nil {
		zap.L().Warn("pi_recent_catalog_failed",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.String("stage", "decode_agent_response"),
			zap.String("errorCode", "invalid_session_list"),
		)
		return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
	}
	if len(results.Sessions) > maxPiListItems {
		zap.L().Warn("pi_recent_catalog_failed",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.String("stage", "validate_agent_response"),
			zap.String("errorCode", "session_list_too_large"),
			zap.Int("sessionCount", len(results.Sessions)),
		)
		return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
	}
	zap.L().Info("pi_recent_catalog_agent_response",
		zap.String("deviceID", deviceID),
		zap.String("projectID", project.ID),
		zap.Int("status", response.Status),
		zap.Int("sessionCount", len(results.Sessions)),
		zap.Int("responseBytes", len(response.Body)),
	)
	metas := make([]*piSessionRow, 0, len(results.Sessions))
	seen := make(map[string]struct{}, len(results.Sessions))
	for _, session := range results.Sessions {
		meta := s.canonicalizePiSessionFromSidecar(deviceID, authCtx, session)
		if meta == nil {
			return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
		}
		if _, exists := seen[meta.ID]; exists {
			return protocol.SessionCatalog{}, "", tunnel, errInvalidSessionCatalog
		}
		seen[meta.ID] = struct{}{}
		metas = append(metas, meta)
	}
	if err := ctx.Err(); err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	unlockDevice, err = s.deviceLocks.lockContext(ctx, deviceID)
	if err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	defer unlockDevice()
	if err := ctx.Err(); err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	s.deviceLifecycleMu.Lock()
	defer s.deviceLifecycleMu.Unlock()
	if err := ctx.Err(); err != nil {
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	if !s.devices.active(deviceID) || s.tunnels.get(deviceID) != tunnel {
		return protocol.SessionCatalog{}, "", tunnel, errSessionCatalogStale
	}
	if err := s.upsertAndReconcilePiSessionsContext(ctx, deviceID, authCtx, metas); err != nil {
		zap.L().Warn("pi_recent_catalog_failed",
			zap.String("deviceID", deviceID),
			zap.String("projectID", project.ID),
			zap.String("stage", "persist"),
			zap.String("errorCode", "resource_upsert_failed"),
		)
		return protocol.SessionCatalog{}, "", tunnel, err
	}
	zap.L().Info("pi_recent_catalog_persisted",
		zap.String("deviceID", deviceID),
		zap.String("projectID", project.ID),
		zap.Int("sessionCount", len(metas)),
	)
	cards := make([]protocol.SessionCatalogCard, 0, len(metas))
	for _, meta := range metas {
		card := protocol.SessionCatalogCard{
			ID: meta.ID, Title: meta.Title, Directory: "pi-project:" + meta.ProjectID, ProjectID: meta.ProjectID,
			UpdatedAt: meta.ModifiedAt.Format(time.RFC3339Nano), CreatedAt: meta.CreatedAt.Format(time.RFC3339Nano),
			LastActivityAt: meta.ModifiedAt.Format(time.RFC3339Nano), LastActivityTime: meta.ModifiedAt.UnixMilli(),
		}
		cards = append(cards, card)
	}
	revision := sessionCatalogPublicRevision(cards)
	return protocol.SessionCatalog{Sessions: cards, Revision: revision}, revision, tunnel, nil
}

func equalStringSlices(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

func sessionCatalogFallbackSupported(response protocol.Envelope) bool {
	return !response.OK && (response.Status == http.StatusNotFound ||
		response.Status == http.StatusForbidden && (response.Error == "path not allowed" || response.Error == "opencode request is not allowed"))
}

func legacySessionCatalog(body []byte) (protocol.SessionCatalog, int, []string, error) {
	if len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
		return protocol.SessionCatalog{}, 0, nil, errInvalidSessionCatalog
	}
	var sessions []json.RawMessage
	if err := json.Unmarshal(body, &sessions); err != nil {
		return protocol.SessionCatalog{}, 0, nil, errInvalidSessionCatalog
	}
	cards := make([]protocol.SessionCatalogCard, 0, len(sessions))
	rawIDs := make([]string, 0, len(sessions))
	for _, raw := range sessions {
		card, err := legacySessionCatalogCard(raw)
		if err != nil || strings.TrimSpace(card.ID) == "" {
			return protocol.SessionCatalog{}, 0, nil, errInvalidSessionCatalog
		}
		rawIDs = append(rawIDs, card.ID)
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
	return protocol.SessionCatalog{Sessions: cards, Revision: sessionCatalogPublicRevision(cards)}, len(sessions), rawIDs, nil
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
	for _, value := range []string{card.UpdatedAt, card.CreatedAt} {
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
	if len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
		return protocol.SessionCatalog{}, errInvalidSessionCatalog
	}
	var catalog protocol.SessionCatalog
	if err := json.Unmarshal(body, &catalog); err != nil {
		return protocol.SessionCatalog{}, errInvalidSessionCatalog
	}
	seen := make(map[string]protocol.SessionCatalogCard, len(catalog.Sessions))
	unique := make([]protocol.SessionCatalogCard, 0, len(catalog.Sessions))
	for _, card := range catalog.Sessions {
		if strings.TrimSpace(card.ID) == "" {
			return protocol.SessionCatalog{}, errInvalidSessionCatalog
		}
		if previous, ok := seen[card.ID]; ok {
			if !sessionCatalogCardsEqual(previous, card) {
				return protocol.SessionCatalog{}, errInvalidSessionCatalog
			}
			continue
		}
		seen[card.ID] = card
		unique = append(unique, card)
	}
	catalog.Sessions = unique
	return catalog, nil
}

// marshalSessionCatalogBody encodes a catalog and, if the body still exceeds the
// shared protocol limit (for example predecessor pages carried more raw bytes than
// the final card set), drops trailing cards until it fits and flags it truncated.
func marshalSessionCatalogBody(catalog protocol.SessionCatalog) []byte {
	for {
		body, err := json.Marshal(catalog)
		if err != nil {
			return nil
		}
		if len(body) <= int(protocol.MaxSessionCatalogBodyBytes) {
			return body
		}
		if len(catalog.Sessions) == 0 {
			catalog.Truncated = true
			body, _ = json.Marshal(catalog)
			return body
		}
		catalog.Sessions = catalog.Sessions[:len(catalog.Sessions)-1]
		catalog.Truncated = true
		catalog.Revision = sessionCatalogPublicRevision(catalog.Sessions)
	}
}

func sessionCatalogCardsEqual(left, right protocol.SessionCatalogCard) bool {
	leftBody, _ := json.Marshal(left)
	rightBody, _ := json.Marshal(right)
	return bytes.Equal(leftBody, rightBody)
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
		if strings.TrimSpace(card.ParentID) != "" {
			seen[card.ID] = true
			continue
		}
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
	preferenceIDs := make([]string, 0, len(states))
	for sessionID := range states {
		if !seen[sessionID] {
			preferenceIDs = append(preferenceIDs, sessionID)
		}
	}
	cachedSessions, _ := s.resources.sessionsByIDs(context.Background(), preferenceIDs)
	allowed := s.bulkSessionAccess(user, preferenceIDs)
	for sessionID, state := range states {
		if seen[sessionID] {
			continue
		}
		session, ok := cachedSessions[sessionID]
		if !ok || session.ProjectID != project.ID || session.ParentState != "root" || !allowed[sessionID] {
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
	return 0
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
