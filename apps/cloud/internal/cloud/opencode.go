package cloud

import (
	"context"
	"net/http"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

func (s *Server) handleDeviceOpencode(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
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
	writeJSON(w, http.StatusOK, response)
}
