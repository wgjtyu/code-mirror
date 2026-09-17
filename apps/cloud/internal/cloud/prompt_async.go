package cloud

import (
	"context"
	"database/sql"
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
	// The navigation scope check resolves the durable Cloud session resource
	// once and both authorizes the watch and captures the sanitized title
	// snapshot (ADR-0041). A resource on another device is never authorized;
	// a missing resource falls back to device access with an empty snapshot.
	allowed, snapshotTitle := s.watchNavigationScope(user, deviceID, sessionID, request.ProjectPath)
	if !allowed {
		return promptWatch{}, errors.New("idle watch scope is not allowed")
	}
	token, err := randomToken()
	if err != nil {
		return promptWatch{}, err
	}
	now := time.Now().UTC()
	watch := promptWatch{
		ID:                 "watch_" + token[:16],
		UserID:             user.ID,
		AuthSessionID:      authSessionToken,
		DeviceID:           deviceID,
		ProjectID:          strings.TrimSpace(request.ProjectPath),
		SessionID:          sessionID,
		OpencodeSessionID:  sessionID,
		BackendKind:        protocol.BackendKindOpencode,
		RuntimeProjectPath: strings.TrimSpace(request.ProjectPath),
		SessionTitle:       snapshotTitle,
		CreatedAt:          now,
		ExpiresAt:          now.Add(promptWatchTTL),
		SourceKey:          "task:watch_" + token[:16],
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

// watchNavigationScope verifies the watched session and project are reachable
// by the initiating user on the target device and returns the bounded title
// snapshot for the watch. The handler already enforced operator access for the
// prompt; this re-checks the navigation scope that will be recorded on the
// notification target. The durable Cloud session resource is fetched once and
// used for both the authorization decision and the title snapshot: a resource
// on the watched device that passes the existing viewer check yields its
// sanitized, bounded title, while a missing resource (only a real
// sql.ErrNoRows) falls back to device access and an empty snapshot. Any other
// resource-store error fails closed.
func (s *Server) watchNavigationScope(user User, deviceID, sessionID, projectPath string) (bool, string) {
	if s == nil || s.resources == nil {
		return false, ""
	}
	session, err := s.resources.sessionByID(sessionID)
	if err == nil {
		if session.DeviceID != deviceID {
			return false, ""
		}
		if !s.canAccessSessionResource(user, session, resourceRoleViewer) {
			return false, ""
		}
		return true, boundedTitleSnapshot(session.Title)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return false, ""
	}
	if !s.canAccessDevice(user, deviceID, resourceRoleOperator) {
		return false, ""
	}
	return true, ""
}

func (s *Server) beginPiPromptWatch(ctx context.Context, user User, authSessionToken, deviceID string, authCtx piAuthContext, tunnel *agentTunnel) (promptWatch, error) {
	if s == nil || s.promptWatchStore == nil || s.promptWatchCoordinator == nil || authCtx.canonicalID == "" || authCtx.nativeID == "" || authCtx.projectPath == "" {
		return promptWatch{}, errors.New("Pi idle watch unavailable")
	}
	projectPath := "pi-project:" + authCtx.projectID
	if !validPromptWatchScope(authCtx.canonicalID, projectPath) {
		return promptWatch{}, errors.New("Pi idle watch scope is invalid")
	}
	allowed, snapshotTitle := s.watchNavigationScope(user, deviceID, authCtx.canonicalID, projectPath)
	if !allowed {
		return promptWatch{}, errors.New("Pi idle watch scope is not allowed")
	}
	// Establish observation before persisting and forwarding the prompt. A new
	// Pi subscription emits an authoritative baseline status index; the watch
	// still requires a subsequent observed busy state before an unconfirmed
	// idle can be retained as completion.
	if err := s.promptWatchCoordinator.ensurePiDevice(ctx, deviceID, tunnel); err != nil {
		return promptWatch{}, err
	}
	token, err := randomToken()
	if err != nil {
		s.promptWatchCoordinator.releaseIfUnused(deviceID)
		return promptWatch{}, err
	}
	now := time.Now().UTC()
	watch := promptWatch{
		ID:                 "watch_" + token[:16],
		UserID:             user.ID,
		AuthSessionID:      authSessionToken,
		DeviceID:           deviceID,
		ProjectID:          projectPath,
		SessionID:          authCtx.canonicalID,
		OpencodeSessionID:  authCtx.nativeID,
		BackendKind:        protocol.BackendKindPi,
		RuntimeProjectPath: authCtx.projectPath,
		SessionTitle:       snapshotTitle,
		CreatedAt:          now,
		ExpiresAt:          now.Add(promptWatchTTL),
		SourceKey:          "task:watch_" + token[:16],
	}
	// The Pi subscription can deliver its initial idle replacement after the
	// prompt RPC has already been accepted. Arm the watch before insertion so
	// that delayed baseline cannot be mistaken for this prompt's completion.
	s.promptWatchCoordinator.armPiWatchBaseline(watch.ID)
	if err := s.insertWatchValidatingSessionLocked(watch); err != nil {
		s.promptWatchCoordinator.clearPiWatchBaseline(watch.ID)
		s.promptWatchCoordinator.releaseIfUnused(deviceID)
		return promptWatch{}, err
	}
	return watch, nil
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
		s.promptWatchCoordinator.clearPiWatchBaseline(watch.ID)
		s.promptWatchCoordinator.releaseIfUnused(watch.DeviceID)
	}
}
