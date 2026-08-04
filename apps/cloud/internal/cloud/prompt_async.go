package cloud

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

const promptWatchTTL = 7 * 24 * time.Hour

func promptAsyncSessionID(method string, path string) string {
	if method != http.MethodPost {
		return ""
	}
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) != 3 || parts[0] != "session" || parts[2] != "prompt_async" {
		return ""
	}
	return sessionIDFromPath(path)
}

func (s *Server) beginPromptAsyncWatch(ctx context.Context, user User, authSessionToken, deviceID string, request protocol.Envelope, tunnel *agentTunnel) (promptWatch, error) {
	sessionID := promptAsyncSessionID(request.Method, request.Path)
	if sessionID == "" || s == nil || s.promptWatchStore == nil || s.promptWatchCoordinator == nil {
		return promptWatch{}, errors.New("idle watch unavailable")
	}
	if !validPromptWatchScope(sessionID, request.ProjectPath) {
		return promptWatch{}, errors.New("idle watch scope is invalid")
	}
	if !s.watchNavigationScopeAllowed(user, deviceID, sessionID, request.ProjectPath) {
		return promptWatch{}, errors.New("idle watch scope is not allowed")
	}
	token, err := randomToken()
	if err != nil {
		return promptWatch{}, err
	}
	now := time.Now().UTC()
	watch := promptWatch{
		ID:                "watch_" + token[:16],
		UserID:            user.ID,
		AuthSessionID:     authSessionToken,
		DeviceID:          deviceID,
		ProjectID:         strings.TrimSpace(request.ProjectPath),
		SessionID:         sessionID,
		OpencodeSessionID: sessionID,
		CreatedAt:         now,
		ExpiresAt:         now.Add(promptWatchTTL),
		SourceKey:         "task:watch_" + token[:16],
	}
	if err := s.insertWatchValidatingSession(watch); err != nil {
		return promptWatch{}, err
	}
	if err := s.promptWatchCoordinator.ensureDevice(ctx, deviceID, tunnel); err != nil {
		_ = s.promptWatchStore.deleteUnconfirmed(watch.ID)
		return promptWatch{}, err
	}
	return watch, nil
}

// validPromptWatchScope bounds the session and project navigation scope of a
// watch so the completion title and notification target stay within the
// existing notification validation limits.
func validPromptWatchScope(sessionID, projectPath string) bool {
	if len(sessionID) > 256 || strings.ContainsAny(sessionID, "\x00\r\n/") {
		return false
	}
	if len(projectPath) > 1024 || strings.ContainsAny(projectPath, "\x00\r\n") {
		return false
	}
	return true
}

// watchNavigationScopeAllowed verifies the watched session and project are
// reachable by the initiating user on the target device. The handler already
// enforced operator access for the prompt; this re-checks the navigation scope
// that will be recorded on the notification target.
func (s *Server) watchNavigationScopeAllowed(user User, deviceID, sessionID, projectPath string) bool {
	if s == nil || s.resources == nil {
		return false
	}
	if session, err := s.resources.sessionByID(sessionID); err == nil {
		if session.DeviceID != deviceID {
			return false
		}
		return s.canAccessSession(user, sessionID, resourceRoleViewer)
	}
	return s.canAccessDevice(user, deviceID, resourceRoleOperator)
}

func (s *Server) confirmPromptAsyncWatch(watch promptWatch, response protocol.Envelope) {
	if s == nil || s.promptWatchStore == nil || watch.ID == "" {
		return
	}
	if !response.OK {
		s.cancelPromptAsyncWatch(watch)
		return
	}
	if err := s.promptWatchStore.confirm(watch.ID); err != nil {
		s.cancelPromptAsyncWatch(watch)
		return
	}
	s.promptWatchCoordinator.scheduleReconciliation(watch.DeviceID)
}

func (s *Server) cancelPromptAsyncWatch(watch promptWatch) {
	if s == nil || s.promptWatchStore == nil || watch.ID == "" {
		return
	}
	_ = s.promptWatchStore.deleteUnconfirmed(watch.ID)
	if s.promptWatchCoordinator != nil {
		s.promptWatchCoordinator.releaseIfUnused(watch.DeviceID)
	}
}
