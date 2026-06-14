package cloud

import (
	"context"
	"net/http"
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
	requiredRole := resourceRoleOperator
	if request.Method == http.MethodGet {
		requiredRole = resourceRoleViewer
	}
	if !s.canAccessDevice(user, deviceID, requiredRole) {
		if requiredRole == resourceRoleOperator && s.canAccessDevice(user, deviceID, resourceRoleViewer) {
			writeError(w, http.StatusForbidden, "insufficient_role", "operator access required")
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
		s.cacheOpencodeMetadata(user.ID, deviceID, request, response)
	}
	writeJSON(w, http.StatusOK, response)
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
