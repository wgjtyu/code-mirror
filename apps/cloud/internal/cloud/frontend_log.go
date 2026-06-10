package cloud

import (
	"net/http"
	"strings"

	"go.uber.org/zap"
)

type frontendLogRequest struct {
	Level   string         `json:"level"`
	Message string         `json:"message"`
	Extra   map[string]any `json:"extra"`
}

func (s *Server) handleFrontendLog(w http.ResponseWriter, r *http.Request) {
	var request frontendLogRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid frontend log request")
		return
	}

	message := strings.TrimSpace(request.Message)
	if message == "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}

	fields := []zap.Field{zap.String("source", "frontend")}
	if len(request.Extra) > 0 {
		fields = append(fields, zap.Any("extra", request.Extra))
	}

	switch strings.ToLower(strings.TrimSpace(request.Level)) {
	case "debug":
		zap.L().Debug(message, fields...)
	case "warn", "warning":
		zap.L().Warn(message, fields...)
	case "error":
		zap.L().Error(message, fields...)
	default:
		zap.L().Info(message, fields...)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
