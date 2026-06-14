package cloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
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
	if s.canAccessDevice(user, deviceID, resourceRoleViewer) || len(response.Body) == 0 {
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
		if project, err := s.resources.projectByDirectory(deviceID, directory); err == nil && !s.canAccessProject(user, project.ID, resourceRoleViewer) {
			response.Body = s.filterSessionResponse(project.ID, user.ID, response.Body)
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
		return []byte("[]")
	}
	var sessions []map[string]any
	if err := json.Unmarshal(body, &sessions); err != nil {
		var session map[string]any
		if err := json.Unmarshal(body, &session); err != nil {
			return body
		}
		id, _ := session["id"].(string)
		if allowed[id] == "" {
			return []byte("[]")
		}
		filteredBody, err := json.Marshal(session)
		if err != nil {
			return body
		}
		return filteredBody
	}
	filtered := make([]map[string]any, 0, len(sessions))
	for _, session := range sessions {
		id, _ := session["id"].(string)
		if allowed[id] != "" {
			filtered = append(filtered, session)
		}
	}
	filteredBody, err := json.Marshal(filtered)
	if err != nil {
		return body
	}
	return filteredBody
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
