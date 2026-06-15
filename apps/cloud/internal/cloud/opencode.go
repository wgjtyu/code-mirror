package cloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

func (s *Server) handleDeviceOpencode(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	var request protocol.Envelope
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid opencode request")
		return
	}
	if !protocol.IsAllowedOpencodeRequest(request.Method, request.Path) {
		if request.Path == "/cm/model-limits" {
			zap.L().Warn("opencode model limits request denied",
				zap.String("deviceID", deviceID),
				zap.String("method", request.Method),
				zap.String("projectPath", request.ProjectPath),
			)
		}
		writeError(w, http.StatusForbidden, "opencode_request_denied", "opencode request is not allowed")
		return
	}
	requiredRole := opencodeRequiredRole(request)
	if ok, insufficient := s.canAccessOpencodeResource(user, deviceID, request, requiredRole); !ok {
		if insufficient {
			writeError(w, http.StatusForbidden, "insufficient_role", requiredRole+" access required")
			return
		}
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if request.Path == "/cm/model-limits" {
		zap.L().Info("opencode model limits request received",
			zap.String("deviceID", deviceID),
			zap.String("method", request.Method),
			zap.String("projectPath", request.ProjectPath),
		)
	}

	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		if request.Path == "/cm/model-limits" {
			zap.L().Warn("opencode model limits request has no tunnel",
				zap.String("deviceID", deviceID),
				zap.String("projectPath", request.ProjectPath),
			)
		}
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	response, err := tunnel.request(ctx, request)
	if err != nil {
		zap.L().Error("opencode rpc failed",
			zap.String("deviceID", deviceID),
			zap.String("method", request.Method),
			zap.String("path", request.Path),
			zap.String("projectPath", request.ProjectPath),
			zap.Error(err),
		)
		writeError(w, http.StatusGatewayTimeout, "opencode_rpc_failed", err.Error())
		return
	}
	if request.Path == "/cm/model-limits" {
		zap.L().Info("opencode model limits rpc returned",
			zap.String("deviceID", deviceID),
			zap.String("projectPath", request.ProjectPath),
			zap.Bool("ok", response.OK),
			zap.Int("status", response.Status),
			zap.Int("bytes", len(response.Body)),
			zap.String("error", response.Error),
		)
	}
	if !response.OK {
		zap.L().Warn("opencode rpc returned error",
			zap.String("deviceID", deviceID),
			zap.String("method", request.Method),
			zap.String("path", request.Path),
			zap.String("projectPath", request.ProjectPath),
			zap.Int("status", response.Status),
			zap.String("error", response.Error),
		)
	}
	if response.OK {
		s.cacheOpencodeMetadata(s.opencodeMetadataOwnerID(deviceID, user.ID), deviceID, request, response)
		response = s.filterOpencodeResponse(user, deviceID, request, response)
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) opencodeMetadataOwnerID(deviceID string, fallbackUserID string) string {
	if ownerUserID := s.devices.ownerUserID(deviceID); ownerUserID != "" {
		return ownerUserID
	}
	return fallbackUserID
}

func opencodeRequiredRole(request protocol.Envelope) string {
	if request.Method == http.MethodGet {
		return resourceRoleViewer
	}
	return resourceRoleOperator
}

func (s *Server) canAccessOpencodeResource(user User, deviceID string, request protocol.Envelope, requiredRole string) (bool, bool) {
	if request.Method == http.MethodGet && request.Path == "/project" {
		if s.canAccessDevice(user, deviceID, requiredRole) || s.resources.visibleDeviceRoles(user.ID)[deviceID] != "" {
			return true, false
		}
		return false, false
	}

	if sessionID := sessionIDFromPath(request.Path); sessionID != "" {
		if session, err := s.resources.sessionByID(sessionID); err == nil {
			if session.DeviceID != deviceID {
				return false, false
			}
			if s.canAccessSession(user, sessionID, requiredRole) {
				return true, false
			}
			if requiredRole == resourceRoleOperator && s.canAccessSession(user, sessionID, resourceRoleViewer) {
				return false, true
			}
			return false, false
		}
	}

	if request.Path == "/session" {
		directory := request.ProjectPath
		if query, err := url.ParseQuery(request.Query); err == nil && query.Get("directory") != "" {
			directory = query.Get("directory")
		}
		if project, err := s.resources.projectByDirectory(deviceID, directory); err == nil {
			if s.canAccessProject(user, project.ID, requiredRole) {
				return true, false
			}
			if requiredRole == resourceRoleViewer && s.projectAccessRole(user, project) != "" {
				return true, false
			}
			if requiredRole == resourceRoleOperator && s.canAccessProject(user, project.ID, resourceRoleViewer) {
				return false, true
			}
			return false, false
		}
	}

	if s.canAccessDevice(user, deviceID, requiredRole) {
		return true, false
	}
	if requiredRole == resourceRoleOperator && s.canAccessDevice(user, deviceID, resourceRoleViewer) {
		return false, true
	}
	return false, false
}

func (s *Server) filterOpencodeResponse(user User, deviceID string, request protocol.Envelope, response protocol.Envelope) protocol.Envelope {
	hasDeviceAccess := s.canAccessDevice(user, deviceID, resourceRoleViewer)
	if hasDeviceAccess || len(response.Body) == 0 {
		return response
	}
	if request.Method == http.MethodGet && request.Path == "/project" {
		response.Body = s.filterProjectResponse(user, deviceID, response.Body)
		return response
	}
	if request.Method == http.MethodGet && request.Path == "/session" {
		directory := request.ProjectPath
		if query, err := url.ParseQuery(request.Query); err == nil && query.Get("directory") != "" {
			directory = query.Get("directory")
		}
		if project, err := s.resources.projectByDirectory(deviceID, directory); err == nil {
			canAccessProject := s.canAccessProject(user, project.ID, resourceRoleViewer)
			willFilter := !canAccessProject
			zap.L().Info("opencode session response filter decision",
				zap.String("username", user.Username),
				zap.String("userID", user.ID),
				zap.String("deviceID", deviceID),
				zap.String("directory", directory),
				zap.String("projectID", project.ID),
				zap.Bool("hasDeviceAccess", hasDeviceAccess),
				zap.Bool("canAccessProject", canAccessProject),
				zap.Bool("willFilter", willFilter),
				zap.Int("bodyBytes", len(response.Body)),
			)
			if !willFilter {
				return response
			}
			response.Body = s.filterSessionResponse(project.ID, user.ID, response.Body)
		} else {
			zap.L().Warn("opencode session response filter skipped without project metadata",
				zap.String("username", user.Username),
				zap.String("userID", user.ID),
				zap.String("deviceID", deviceID),
				zap.String("directory", directory),
				zap.Error(err),
			)
		}
	}
	return response
}

func (s *Server) filterProjectResponse(user User, deviceID string, body json.RawMessage) json.RawMessage {
	var projects []map[string]any
	if err := json.Unmarshal(body, &projects); err != nil {
		return body
	}
	visible := map[string]bool{}
	resources, err := s.resources.listProjects()
	if err != nil {
		return body
	}
	for _, project := range resources {
		if project.DeviceID == deviceID && s.projectAccessRole(user, project) != "" {
			visible[project.Directory] = true
		}
	}
	filtered := make([]map[string]any, 0, len(projects))
	for _, project := range projects {
		if worktree, _ := project["worktree"].(string); visible[cleanDirectory(worktree)] {
			filtered = append(filtered, project)
		}
	}
	filteredBody, err := json.Marshal(filtered)
	if err != nil {
		return body
	}
	return filteredBody
}

func (s *Server) filterSessionResponse(projectID string, userID string, body json.RawMessage) json.RawMessage {
	allowed := s.resources.visibleSessionsForProject(projectID, userID)
	if len(allowed) == 0 {
		zap.L().Info("opencode session response filtered",
			zap.String("projectID", projectID),
			zap.String("userID", userID),
			zap.Strings("allowedSessionIDs", nil),
			zap.Strings("rawSessionIDs", sessionIDsFromRawJSON(body)),
			zap.Strings("filteredSessionIDs", nil),
			zap.Int("rawCount", len(sessionIDsFromRawJSON(body))),
			zap.Int("filteredCount", 0),
		)
		return []byte("[]")
	}
	rawSessionIDs := sessionIDsFromRawJSON(body)
	var sessions []map[string]any
	if err := json.Unmarshal(body, &sessions); err != nil {
		var session map[string]any
		if err := json.Unmarshal(body, &session); err != nil {
			return body
		}
		id, _ := session["id"].(string)
		if allowed[id] == "" {
			zap.L().Info("opencode session response filtered",
				zap.String("projectID", projectID),
				zap.String("userID", userID),
				zap.Strings("allowedSessionIDs", sortedStringKeys(allowed)),
				zap.Strings("rawSessionIDs", rawSessionIDs),
				zap.Strings("filteredSessionIDs", nil),
				zap.Int("rawCount", len(rawSessionIDs)),
				zap.Int("filteredCount", 0),
			)
			return []byte("[]")
		}
		filteredBody, err := json.Marshal(session)
		if err != nil {
			return body
		}
		zap.L().Info("opencode session response filtered",
			zap.String("projectID", projectID),
			zap.String("userID", userID),
			zap.Strings("allowedSessionIDs", sortedStringKeys(allowed)),
			zap.Strings("rawSessionIDs", rawSessionIDs),
			zap.Strings("filteredSessionIDs", []string{id}),
			zap.Int("rawCount", len(rawSessionIDs)),
			zap.Int("filteredCount", 1),
		)
		return filteredBody
	}
	filtered := make([]map[string]any, 0, len(sessions))
	filteredSessionIDs := make([]string, 0, len(sessions))
	for _, session := range sessions {
		id, _ := session["id"].(string)
		if allowed[id] != "" {
			filtered = append(filtered, session)
			filteredSessionIDs = append(filteredSessionIDs, id)
		}
	}
	filteredBody, err := json.Marshal(filtered)
	if err != nil {
		return body
	}
	zap.L().Info("opencode session response filtered",
		zap.String("projectID", projectID),
		zap.String("userID", userID),
		zap.Strings("allowedSessionIDs", sortedStringKeys(allowed)),
		zap.Strings("rawSessionIDs", rawSessionIDs),
		zap.Strings("filteredSessionIDs", filteredSessionIDs),
		zap.Int("rawCount", len(rawSessionIDs)),
		zap.Int("filteredCount", len(filteredSessionIDs)),
	)
	return filteredBody
}

func sessionIDsFromRawJSON(body json.RawMessage) []string {
	var sessions []map[string]any
	if err := json.Unmarshal(body, &sessions); err == nil {
		ids := make([]string, 0, len(sessions))
		for _, session := range sessions {
			if id, _ := session["id"].(string); id != "" {
				ids = append(ids, id)
			}
		}
		return ids
	}
	var session map[string]any
	if err := json.Unmarshal(body, &session); err == nil {
		if id, _ := session["id"].(string); id != "" {
			return []string{id}
		}
	}
	return nil
}

func sortedStringKeys(values map[string]string) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func sessionIDFromPath(path string) string {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) >= 2 && parts[0] == "session" && strings.HasPrefix(parts[1], "ses") {
		return parts[1]
	}
	return ""
}

func (s *Server) cacheOpencodeMetadata(ownerUserID string, deviceID string, request protocol.Envelope, response protocol.Envelope) {
	if s.resources == nil || len(response.Body) == 0 {
		return
	}
	if request.Method == http.MethodGet && request.Path == "/project" {
		s.resources.upsertProjects(ownerUserID, deviceID, response.Body)
		return
	}
	if request.Method != http.MethodGet {
		return
	}
	if request.Path == "/session" || (strings.HasPrefix(request.Path, "/session/") && !strings.HasSuffix(request.Path, "/message")) {
		s.resources.upsertSessions(ownerUserID, deviceID, request.ProjectPath, response.Body)
	}
}
