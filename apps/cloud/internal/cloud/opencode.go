package cloud

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const maxAttachmentUploadBytes = 24 << 20
const maxSingleAttachmentBytes = 8 << 20
const opencodeGzipJSONContentType = "application/x-code-mirror-gzip-json"

const (
	opencodeDefaultRPCTimeout      = 30 * time.Second
	opencodeLargeMessageRPCTimeout = 240 * time.Second
	opencodeTitleRegenerateTimeout = 120 * time.Second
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
	// Session deletion must only travel through the dedicated
	// DELETE /api/resources/sessions/{id} route. Even if the protocol
	// allowlist ever loosens to permit DELETE /session/{id} on this generic
	// opencode route, Cloud must reject it here so the operator
	// authorization, audience snapshot, durable tombstone, and the targeted
	// session-deletion event hub stay authoritative on a single entry point.
	if request.Method == http.MethodDelete && isSessionRootPath(request.Path) {
		writeError(w, http.StatusForbidden, "session_delete_not_allowed", "session deletion must go through the dedicated session resource route")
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
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusForbidden, "opencode_not_supported", "device backend does not support opencode")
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
	if question, ok := opencodeQuestionMutationTarget(request); ok {
		validationCtx, validationCancel := context.WithTimeout(r.Context(), 10*time.Second)
		valid := question.Valid && validateOpencodeQuestionMutation(validationCtx, tunnel, request.ProjectPath, question.QuestionID, question.SessionID)
		validationCancel()
		if !valid {
			writeError(w, http.StatusNotFound, "question_not_found", "question not found")
			return
		}
	}

	var activePromptWatch promptWatch
	if promptAsyncSessionID(request.Method, request.Path) != "" {
		sessionToken, valid := s.authSessionTokenForRequest(r)
		if !valid {
			writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
			return
		}
		watchCtx, watchCancel := context.WithTimeout(r.Context(), 10*time.Second)
		watch, watchErr := s.beginPromptAsyncWatch(watchCtx, user, sessionToken, deviceID, request, tunnel)
		watchCancel()
		if watchErr != nil {
			writeError(w, http.StatusServiceUnavailable, "idle_watch_unavailable", "could not establish idle notification watch")
			return
		}
		activePromptWatch = watch
	}

	ctx, cancel := context.WithTimeout(r.Context(), opencodeRPCTimeout(request))
	defer cancel()

	// /cm/restart is device-scoped and project-independent. A legacy client
	// may still attach a ProjectPath; clear it before forwarding so the Agent
	// restarts its configured shared serve rather than a project-scoped one.
	// Device-level operator authorization above remains authoritative.
	forward := request
	if _, ok := opencodeQuestionMutationTarget(request); ok {
		query, _ := url.ParseQuery(forward.Query)
		query.Del("sessionId")
		forward.Query = query.Encode()
	}
	if request.Path == "/cm/restart" {
		forward.ProjectPath = ""
	}
	// Stamp the internal route target so the Agent dispatches to the OpenCode
	// runtime. Public callers are never trusted to set Target; Cloud overwrites it.
	forward.Target = protocol.RouteTargetOpencode

	// Record when the request is sent to the Agent: metadata persistence uses
	// it to tell a post-deletion authoritative listing (which may lift a stale
	// session tombstone) apart from an older in-flight response.
	requestStartedAt := time.Now()

	response, err := tunnel.request(ctx, forward)
	if err != nil {
		zap.L().Error("opencode rpc failed",
			zap.String("deviceID", deviceID),
			zap.String("method", request.Method),
			zap.String("path", request.Path),
			zap.String("projectPath", request.ProjectPath),
			zap.Error(err),
		)
		s.cancelPromptAsyncWatch(activePromptWatch)
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, err.Error())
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
	s.confirmPromptAsyncWatch(activePromptWatch, response)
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
		if cacheErr := s.cacheOpencodeMetadataForTunnelAt(ctx, s.opencodeMetadataOwnerID(deviceID, user.ID), deviceID, tunnel, request, response, requestStartedAt); cacheErr != nil {
			if isCurrentProjectRequest(request) {
				s.cancelPromptAsyncWatch(activePromptWatch)
				zap.L().Warn("current project persistence failed",
					zap.String("deviceID", deviceID),
					zap.String("method", request.Method),
					zap.Error(cacheErr),
				)
				writeCurrentProjectError(w, r, cacheErr)
				return
			}
		}
		response = s.filterOpencodeResponse(user, deviceID, request, response)
	}
	if request.Method == http.MethodGet && strings.HasPrefix(request.Path, "/session/") && strings.HasSuffix(request.Path, "/message") {
		zap.L().Info("opencode message rpc returned",
			zap.String("deviceID", deviceID),
			zap.String("path", request.Path),
			zap.String("query", request.Query),
			zap.String("projectPath", request.ProjectPath),
			zap.Bool("ok", response.OK),
			zap.Int("status", response.Status),
			zap.Int("bytes", len(response.Body)),
			zap.String("nextCursor", response.Headers["X-Next-Cursor"]),
			zap.Bool("hasNextCursor", response.Headers["X-Next-Cursor"] != ""),
			zap.Bool("hasLinkHeader", response.Headers["Link"] != ""),
		)
	}
	writeOpencodeRPCResponse(w, r, response)
}

func writeOpencodeRPCResponse(w http.ResponseWriter, r *http.Request, response protocol.Envelope) {
	if r.Context().Err() != nil {
		return
	}
	body, err := json.Marshal(response)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "opencode_response_encode_failed", "could not encode opencode response")
		return
	}
	if len(body) > protocol.MaxSerializedEnvelope {
		response = protocol.Envelope{ID: response.ID, Type: protocol.MessageTypeResponse, OK: false, Status: http.StatusBadGateway, Error: "response exceeds the tunnel safety limit"}
		body, _ = json.Marshal(response)
	}
	if !strings.Contains(r.Header.Get("Accept"), opencodeGzipJSONContentType) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(body); err != nil {
		_ = writer.Close()
		writeError(w, http.StatusInternalServerError, "opencode_response_encode_failed", "could not compress opencode response")
		return
	}
	if err := writer.Close(); err != nil {
		writeError(w, http.StatusInternalServerError, "opencode_response_encode_failed", "could not compress opencode response")
		return
	}
	w.Header().Set("Content-Type", opencodeGzipJSONContentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buffer.Bytes())
}

func opencodeRPCTimeout(request protocol.Envelope) time.Duration {
	if request.Method == http.MethodPost && protocol.IsSessionTitleRegenerationPath(request.Path) {
		return opencodeTitleRegenerateTimeout
	}
	_, _, exactMessage := protocol.ExactMessagePathIDs(request.Method, request.Path)
	messageList := strings.HasPrefix(request.Path, "/session/") && strings.HasSuffix(request.Path, "/message")
	if request.Method == http.MethodGet && (messageList || exactMessage || isMessageBlobRPCPath(request.Path)) {
		return opencodeLargeMessageRPCTimeout
	}
	return opencodeDefaultRPCTimeout
}

func isMessageBlobRPCPath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) != 8 || parts[0] != "session" || parts[2] != "message" || parts[4] != "part" || parts[6] != "blob" || parts[1] == "" || parts[3] == "" || parts[5] == "" || parts[7] == "" {
		return false
	}
	return true
}

func (s *Server) handleDeviceAttachments(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// Authorization and device visibility are checked before the backend
	// capability gate so an unauthorized/invisible caller never learns whether
	// the device supports OpenCode (non-disclosing 401/404/403 first).
	sessionID := strings.TrimSpace(r.FormValue("sessionId"))
	projectPath := strings.TrimSpace(r.FormValue("projectPath"))
	accessRequest := protocol.Envelope{Method: http.MethodPost, Path: "/session/" + sessionID + "/prompt_async", ProjectPath: projectPath}
	if ok, insufficient := s.canAccessOpencodeResource(user, deviceID, accessRequest, resourceRoleOperator); !ok {
		if insufficient {
			writeError(w, http.StatusForbidden, "insufficient_role", "operator access required")
			return
		}
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusForbidden, "opencode_not_supported", "device backend does not support opencode")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxAttachmentUploadBytes)
	if err := r.ParseMultipartForm(maxAttachmentUploadBytes); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_upload", "invalid attachment upload")
		return
	}
	sessionID = strings.TrimSpace(r.FormValue("sessionId"))
	projectPath = strings.TrimSpace(r.FormValue("projectPath"))
	if sessionID == "" {
		writeError(w, http.StatusBadRequest, "missing_session", "sessionId is required")
		return
	}
	files := r.MultipartForm.File["files"]
	if len(files) == 0 {
		writeError(w, http.StatusBadRequest, "missing_files", "at least one file is required")
		return
	}
	uploads := make([]protocol.AttachmentUpload, 0, len(files))
	for _, header := range files {
		file, err := header.Open()
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid_file", "could not read attachment")
			return
		}
		data, readErr := io.ReadAll(io.LimitReader(file, maxSingleAttachmentBytes+1))
		closeErr := file.Close()
		if readErr != nil || closeErr != nil {
			writeError(w, http.StatusBadRequest, "invalid_file", "could not read attachment")
			return
		}
		if len(data) == 0 || len(data) > maxSingleAttachmentBytes {
			writeError(w, http.StatusBadRequest, "file_too_large", fmt.Sprintf("attachment exceeds %d byte limit", maxSingleAttachmentBytes))
			return
		}
		mime := header.Header.Get("Content-Type")
		if mime == "" {
			mime = http.DetectContentType(data)
		}
		if !isAllowedAttachmentMIME(mime) {
			writeError(w, http.StatusBadRequest, "unsupported_file_type", "unsupported attachment type")
			return
		}
		uploads = append(uploads, protocol.AttachmentUpload{Name: header.Filename, MIME: mime, DataBase64: base64.StdEncoding.EncodeToString(data)})
	}
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}
	body, err := json.Marshal(protocol.AttachmentUploadRequest{ProjectPath: projectPath, SessionID: sessionID, Files: uploads})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "attachment_upload_failed", "could not prepare attachment upload")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: "/cm/attachments", ProjectPath: projectPath, Body: body, Target: protocol.RouteTargetOpencode})
	if err != nil {
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, err.Error())
		return
	}
	if !response.OK {
		status := response.Status
		if status == 0 {
			status = http.StatusBadGateway
		}
		writeError(w, status, "attachment_upload_failed", response.Error)
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleDeviceAttachmentPreview(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// Authorization and device visibility are checked before the backend
	// capability gate so an unauthorized/invisible caller never learns whether
	// the device supports OpenCode (non-disclosing 401/404/403 first).
	sessionID := strings.TrimSpace(r.URL.Query().Get("sessionId"))
	accessRequest := protocol.Envelope{Method: http.MethodGet, Path: "/session/" + sessionID}
	if ok, _ := s.canAccessOpencodeResource(user, deviceID, accessRequest, resourceRoleViewer); !ok {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusForbidden, "opencode_not_supported", "device backend does not support opencode")
		return
	}
	fileURL := strings.TrimSpace(r.URL.Query().Get("url"))
	token := strings.TrimSpace(r.URL.Query().Get("token"))
	if sessionID == "" {
		writeError(w, http.StatusBadRequest, "invalid_attachment_preview", "sessionId is required")
		return
	}
	if fileURL == "" && token == "" {
		writeError(w, http.StatusBadRequest, "invalid_attachment_preview", "url or token is required")
		return
	}
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}
	body, err := json.Marshal(protocol.AttachmentReadRequest{SessionID: sessionID, URL: fileURL, Token: token})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "attachment_preview_failed", "could not prepare attachment preview")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: "/cm/attachments/read", Body: body, Target: protocol.RouteTargetOpencode})
	if err != nil {
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, err.Error())
		return
	}
	if !response.OK {
		status := response.Status
		if status == 0 {
			status = http.StatusBadGateway
		}
		writeError(w, status, "attachment_preview_failed", response.Error)
		return
	}
	var readResponse protocol.AttachmentReadResponse
	if err := json.Unmarshal(response.Body, &readResponse); err != nil {
		writeError(w, http.StatusBadGateway, "attachment_preview_failed", "invalid attachment preview response")
		return
	}
	if !isAllowedImageAttachmentMIME(readResponse.MIME) {
		writeError(w, http.StatusBadGateway, "attachment_preview_failed", "unsupported attachment type for preview")
		return
	}
	data, err := base64.StdEncoding.DecodeString(readResponse.DataBase64)
	if err != nil {
		writeError(w, http.StatusBadGateway, "attachment_preview_failed", "invalid attachment data")
		return
	}
	w.Header().Set("Content-Type", readResponse.MIME)
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (s *Server) handleDeviceAttachmentDownload(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// Authorization and device visibility are checked before the backend
	// capability gate so an unauthorized/invisible caller never learns whether
	// the device supports OpenCode (non-disclosing 401/404/403 first).
	sessionID := strings.TrimSpace(r.URL.Query().Get("sessionId"))
	accessRequest := protocol.Envelope{Method: http.MethodGet, Path: "/session/" + sessionID}
	if ok, _ := s.canAccessOpencodeResource(user, deviceID, accessRequest, resourceRoleViewer); !ok {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusForbidden, "opencode_not_supported", "device backend does not support opencode")
		return
	}
	token := strings.TrimSpace(r.URL.Query().Get("token"))
	if sessionID == "" {
		writeError(w, http.StatusBadRequest, "invalid_attachment_download", "sessionId is required")
		return
	}
	if token == "" {
		writeError(w, http.StatusBadRequest, "invalid_attachment_download", "token is required")
		return
	}
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}
	body, err := json.Marshal(protocol.AttachmentDownloadRequest{SessionID: sessionID, Token: token})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "attachment_download_failed", "could not prepare attachment download")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: "/cm/attachments/download", Body: body, Target: protocol.RouteTargetOpencode})
	if err != nil {
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, err.Error())
		return
	}
	if !response.OK {
		status := response.Status
		if status == 0 {
			status = http.StatusBadGateway
		}
		writeError(w, status, "attachment_download_failed", response.Error)
		return
	}
	var dlResponse protocol.AttachmentDownloadResponse
	if err := json.Unmarshal(response.Body, &dlResponse); err != nil {
		writeError(w, http.StatusBadGateway, "attachment_download_failed", "invalid attachment download response")
		return
	}
	if !isAllowedAttachmentMIME(dlResponse.MIME) {
		writeError(w, http.StatusBadGateway, "attachment_download_failed", "unsupported attachment type")
		return
	}
	data, err := base64.StdEncoding.DecodeString(dlResponse.DataBase64)
	if err != nil {
		writeError(w, http.StatusBadGateway, "attachment_download_failed", "invalid attachment data")
		return
	}
	filename := sanitizeDownloadFilename(dlResponse.Name)
	w.Header().Set("Content-Type", dlResponse.MIME)
	w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func sanitizeDownloadFilename(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return "attachment"
	}
	name = strings.ReplaceAll(name, "\"", "_")
	name = strings.ReplaceAll(name, "\r", "_")
	name = strings.ReplaceAll(name, "\n", "_")
	if len(name) > 255 {
		name = name[:255]
	}
	return name
}

func isAllowedAttachmentMIME(mime string) bool {
	return isAllowedImageAttachmentMIME(mime) || isAllowedDownloadAttachmentMIME(mime)
}

func isAllowedImageAttachmentMIME(mime string) bool {
	switch strings.ToLower(strings.TrimSpace(mime)) {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return true
	default:
		return false
	}
}

func isAllowedDownloadAttachmentMIME(mime string) bool {
	switch strings.ToLower(strings.TrimSpace(mime)) {
	case "application/pdf", "text/plain", "text/csv", "application/json", "application/zip":
		return true
	default:
		return false
	}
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

type opencodeQuestionMutation struct {
	QuestionID string
	SessionID  string
	Valid      bool
}

func opencodeQuestionMutationTarget(request protocol.Envelope) (opencodeQuestionMutation, bool) {
	if request.Method != http.MethodPost || (!strings.HasSuffix(request.Path, "/reply") && !strings.HasSuffix(request.Path, "/reject")) {
		return opencodeQuestionMutation{}, false
	}
	parts := strings.Split(strings.Trim(request.Path, "/"), "/")
	if len(parts) != 3 || parts[0] != "question" || parts[1] == "" {
		return opencodeQuestionMutation{}, false
	}
	target := opencodeQuestionMutation{QuestionID: parts[1]}
	query, err := url.ParseQuery(request.Query)
	if err != nil {
		return target, true
	}
	if len(query) == 0 {
		target.Valid = true
		return target, true
	}
	for key, values := range query {
		if (key != "sessionId" && key != "directory") || len(values) != 1 || values[0] == "" {
			return target, true
		}
	}
	if directory := query.Get("directory"); directory != "" && directory != request.ProjectPath {
		return target, true
	}
	target.SessionID = query.Get("sessionId")
	target.Valid = true
	return target, true
}

func validateOpencodeQuestionMutation(ctx context.Context, tunnel *agentTunnel, projectPath, questionID, sessionID string) bool {
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodGet, Path: "/question", ProjectPath: projectPath, Target: protocol.RouteTargetOpencode})
	if err != nil || !response.OK {
		return false
	}
	var questions []map[string]any
	if json.Unmarshal(response.Body, &questions) != nil {
		return false
	}
	for _, question := range questions {
		id := consistentStringAliases(question, "id", "requestID", "questionID")
		candidateSessionID := consistentStringAliases(question, "sessionID", "sessionId")
		if id == questionID && candidateSessionID != "" && (sessionID == "" || candidateSessionID == sessionID) {
			return true
		}
	}
	return false
}

func (s *Server) canAccessOpencodeResource(user User, deviceID string, request protocol.Envelope, requiredRole string) (bool, bool) {
	if !s.devices.active(deviceID) {
		return false, false
	}
	if request.Method == http.MethodGet && request.Path == "/project" {
		if s.canAccessDevice(user, deviceID, requiredRole) || s.resources.visibleDeviceRoles(user.ID)[deviceID] != "" {
			return true, false
		}
		return false, false
	}
	if question, ok := opencodeQuestionMutationTarget(request); ok {
		if !question.Valid {
			return false, false
		}
		if session, err := s.resources.sessionByID(question.SessionID); question.SessionID != "" && err == nil {
			if session.DeviceID != deviceID || (request.ProjectPath != "" && session.Directory != request.ProjectPath) {
				return false, false
			}
			if s.canAccessSession(user, question.SessionID, requiredRole) {
				return true, false
			}
			if requiredRole == resourceRoleOperator && s.canAccessSession(user, question.SessionID, resourceRoleViewer) {
				return false, true
			}
			return false, false
		}
		if request.ProjectPath != "" {
			project, err := s.resources.projectByDirectory(deviceID, string(s.devices.backendKind(deviceID)), string(protocol.BackendKindOpencode), request.ProjectPath)
			if err == nil {
				if s.canAccessProject(user, project.ID, requiredRole) {
					return true, false
				}
				if requiredRole == resourceRoleOperator && s.canAccessProject(user, project.ID, resourceRoleViewer) {
					return false, true
				}
				return false, false
			}
		}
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
		if project, err := s.resources.projectByDirectory(deviceID, string(s.devices.backendKind(deviceID)), string(protocol.BackendKindOpencode), directory); err == nil {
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
	if len(response.Body) == 0 {
		return response
	}
	// 项目删除墓碑必须对设备所有者同样生效：否则 Agent 的 /project 列表会
	// 让已经删除的项目立即回到 Web 列表。无设备访问权时，额外按资源授权
	// 过滤，保持原有的共享可见性边界。
	if request.Method == http.MethodGet && request.Path == "/project" {
		response.Body = s.filterProjectResponse(user, deviceID, response.Body, !hasDeviceAccess)
		return response
	}
	if hasDeviceAccess {
		return response
	}
	if request.Method == http.MethodGet && request.Path == "/session" {
		directory := request.ProjectPath
		if query, err := url.ParseQuery(request.Query); err == nil && query.Get("directory") != "" {
			directory = query.Get("directory")
		}
		if project, err := s.resources.projectByDirectory(deviceID, string(s.devices.backendKind(deviceID)), string(protocol.BackendKindOpencode), directory); err == nil {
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

func (s *Server) filterProjectResponse(user User, deviceID string, body json.RawMessage, restrictVisibility bool) json.RawMessage {
	var projects []map[string]any
	if err := json.Unmarshal(body, &projects); err != nil {
		return body
	}
	deleted, err := s.resources.deletedProjectDirectories(deviceID)
	if err != nil {
		zap.L().Warn("could not load deleted project directories",
			zap.String("deviceID", deviceID),
			zap.Error(err),
		)
		deleted = map[string]struct{}{}
	}
	visible := map[string]bool{}
	if restrictVisibility {
		resources, err := s.resources.listProjects()
		if err != nil {
			return body
		}
		for _, project := range resources {
			// Pi backend projects are owned by the dedicated Pi project API; never
			// authorize or reveal OpenCode project metadata via a same-cwd Pi
			// project grant. Only OpenCode-backed projects contribute visibility.
			if project.BackendKind != string(protocol.BackendKindOpencode) {
				continue
			}
			if project.DeviceID == deviceID && s.projectAccessRole(user, project) != "" {
				visible[project.Directory] = true
			}
		}
	}
	filtered := make([]map[string]any, 0, len(projects))
	for _, project := range projects {
		worktree, _ := project["worktree"].(string)
		directory := cleanDirectory(worktree)
		if _, removed := deleted[directory]; removed {
			continue
		}
		if restrictVisibility && !visible[directory] {
			continue
		}
		filtered = append(filtered, project)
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
	if len(parts) >= 2 && parts[0] == "session" {
		id, err := url.PathUnescape(parts[1])
		if err != nil || id == "" || strings.ContainsAny(id, "/\x00") || !strings.HasPrefix(id, "ses") {
			return ""
		}
		return id
	}
	return ""
}

// isSessionRootPath matches `/session/{id}` (and nothing else, like
// `/session/{id}/message`) so the generic opencode handler can explicitly
// reject Session DELETE without affecting unrelated Session subroutes.
func isSessionRootPath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 2 && parts[0] == "session" && parts[1] != ""
}

func (s *Server) cacheOpencodeMetadata(ownerUserID string, deviceID string, request protocol.Envelope, response protocol.Envelope) {
	// Best-effort catalog path runs on a background context: cancelation of
	// the original HTTP request must not interrupt non-essential metadata
	// persistence. Callers that do not record the request send time pass the
	// zero time, which keeps tombstones blocking stale upserts.
	_ = s.cacheOpencodeMetadataForTunnelAt(context.Background(), ownerUserID, deviceID, nil, request, response, time.Time{})
}

// cacheOpencodeMetadataForTunnel persists successful OpenCode metadata
// responses under the per-device lifecycle lock. For /project/current it
// returns a non-nil error when persistence fails, becomes stale, or the device
// is no longer active, so the caller can surface a deterministic HTTP failure
// rather than reporting an upstream success without a durable resource. Other
// metadata requests preserve their existing best-effort behavior and return
// nil regardless of ctx state.
//
// /project/current uses lockContext(ctx) so a canceled RPC deadline aborts the
// lock wait instead of blocking on an unrelated device lifecycle operation.
// Non-current paths use the original lock() (backed by context.Background())
// to preserve their fire-and-forget semantics.
func (s *Server) cacheOpencodeMetadataForTunnel(ctx context.Context, ownerUserID string, deviceID string, tunnel *agentTunnel, request protocol.Envelope, response protocol.Envelope) error {
	return s.cacheOpencodeMetadataForTunnelAt(ctx, ownerUserID, deviceID, tunnel, request, response, time.Time{})
}

// cacheOpencodeMetadataForTunnelAt is cacheOpencodeMetadataForTunnel with the
// request send time. A non-zero requestStartedAt lets an authoritative listing
// sent after a deletion lift a stale session tombstone; callers without that
// information pass the zero time and keep tombstones blocking upserts.
func (s *Server) cacheOpencodeMetadataForTunnelAt(ctx context.Context, ownerUserID string, deviceID string, tunnel *agentTunnel, request protocol.Envelope, response protocol.Envelope, requestStartedAt time.Time) error {
	if s.resources == nil {
		return nil
	}
	// /project/current requires an explicit body: empty or malformed payloads
	// must surface as failures so we never report success without a durable
	// resource. Other paths keep their best-effort silent-skip behavior.
	if isCurrentProjectRequest(request) {
		if len(response.Body) == 0 {
			return errors.New("current project response body is empty")
		}
	}
	// The per-device lifecycle lock keeps metadata persistence atomic with
	// tunnel replacement and device deletion for this device only, so a stale
	// tunnel can never recreate metadata for a replaced or deleted device while
	// unrelated devices keep operating concurrently.
	var unlock func()
	if isCurrentProjectRequest(request) {
		var lockErr error
		unlock, lockErr = s.deviceLocks.lockContext(ctx, deviceID)
		if lockErr != nil {
			return lockErr
		}
	} else {
		unlock = s.deviceLocks.lock(deviceID)
	}
	defer unlock()
	if !s.devices.active(deviceID) {
		if isCurrentProjectRequest(request) {
			return errCurrentProjectLifecycleLost
		}
		return nil
	}
	if tunnel != nil && s.tunnels.get(deviceID) != tunnel {
		if isCurrentProjectRequest(request) {
			return errCurrentProjectTunnelStale
		}
		return nil
	}
	if !isCurrentProjectRequest(request) && len(response.Body) == 0 {
		return nil
	}
	if isCurrentProjectRequest(request) {
		if err := s.resources.upsertCurrentProject(ctx, ownerUserID, deviceID, string(s.devices.backendKind(deviceID)), response.Body); err != nil {
			zap.L().Warn("could not persist current project metadata",
				zap.String("deviceID", deviceID),
				zap.Error(err),
			)
			return err
		}
		return nil
	}
	if request.Method == http.MethodGet && request.Path == "/project" {
		s.resources.upsertProjects(ownerUserID, deviceID, string(s.devices.backendKind(deviceID)), response.Body)
		// 全量项目目录是权威列表。目录里不再出现的项目行必须删除，否则账号
		// 交互快照会一直轮询必然失败的路径，每 2 秒重连一次（ADR-0112）。
		// 项目级请求携带 ProjectPath，不能当作全量目录。
		if response.OK && request.ProjectPath == "" {
			s.resources.pruneProjectsFromCatalog(context.WithoutCancel(ctx), deviceID, response.Body)
		}
		return nil
	}
	if request.Method == http.MethodPost && request.Path == "/session" {
		s.resources.upsertSessions(ownerUserID, deviceID, string(s.devices.backendKind(deviceID)), request.ProjectPath, response.Body)
		return nil
	}
	if request.Method == http.MethodPost && protocol.IsSessionTitleRegenerationPath(request.Path) {
		s.resources.upsertSessions(ownerUserID, deviceID, string(s.devices.backendKind(deviceID)), request.ProjectPath, response.Body)
		return nil
	}
	if request.Method != http.MethodGet {
		return nil
	}
	if request.Path == "/session" || (strings.HasPrefix(request.Path, "/session/") && !strings.HasSuffix(request.Path, "/message")) {
		s.resources.upsertSessionsAt(ownerUserID, deviceID, string(s.devices.backendKind(deviceID)), request.ProjectPath, response.Body, request.Path == "/session", requestStartedAt)
	}
	return nil
}

func isCurrentProjectRequest(request protocol.Envelope) bool {
	return request.Method == http.MethodGet && request.Path == "/project/current"
}

// errCurrentProjectTunnelStale is returned when the tunnel that delivered a
// /project/current response is no longer the device's current tunnel by the
// time persistence runs. It is internal to the opencode package.
var errCurrentProjectTunnelStale = errors.New("current project tunnel became stale")

// errCurrentProjectLifecycleLost is returned when the device backing a
// /project/current response is no longer active (deleted, revoked, or
// rotated) by the time persistence runs.
var errCurrentProjectLifecycleLost = errors.New("current project device lifecycle lost")

// writeCurrentProjectError maps a /project/current persistence error to a
// deterministic HTTP failure response. It is extracted from handleDeviceOpencode
// so the mapping can be exercised without racing the per-device lifecycle
// lock or tunnel replacement. The error code is never derived from the
// underlying error message to avoid leaking internal paths or messages.
func writeCurrentProjectError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, errCurrentProjectTunnelStale) {
		writeError(w, http.StatusBadGateway, "current_project_tunnel_stale", "current project response became stale before persistence")
		return
	}
	if errors.Is(err, errCurrentProjectLifecycleLost) {
		writeError(w, http.StatusBadGateway, "current_project_device_inactive", "device is no longer active for current project persistence")
		return
	}
	writeError(w, http.StatusBadGateway, "current_project_persistence_failed", "could not persist current project metadata")
}
