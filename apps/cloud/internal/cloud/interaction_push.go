package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"code-mirror/packages/protocol"
)

// This file makes Cloud the delivery source for Inbox interaction pushes
// (ADR-0082). While any user has phone push enabled, Cloud keeps its own Agent
// event subscription open, so approvals and questions reach ServerChan³ even
// when no browser page is connected. Notification source keys mirror the
// browser keys, so an open page and Cloud converge on one durable row and one
// phone push per interaction.

const serverChanInteractionReconcileInterval = 30 * time.Second

// jsURIComponentUnescaped mirrors the characters JavaScript encodeURIComponent
// leaves untouched.
const jsURIComponentUnescaped = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()"

// jsEncodeURIComponent mirrors JavaScript encodeURIComponent, including its
// UTF-8 percent escapes, so Cloud-built keys match the browser keys.
func jsEncodeURIComponent(value string) string {
	var builder strings.Builder
	builder.Grow(len(value))
	for index := 0; index < len(value); index++ {
		char := value[index]
		if strings.IndexByte(jsURIComponentUnescaped, char) >= 0 {
			builder.WriteByte(char)
			continue
		}
		builder.WriteByte('%')
		builder.WriteByte("0123456789ABCDEF"[char>>4])
		builder.WriteByte("0123456789ABCDEF"[char&0x0f])
	}
	return builder.String()
}

// interactionPushCompositeKey mirrors interactionCompositeKey() from the web
// client's interactionIdentity module.
func interactionPushCompositeKey(backend, deviceID, projectPath, sessionID, kind, id string) string {
	parts := []string{backend, deviceID, projectPath, sessionID, kind, id}
	encoded := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			part = "_"
		}
		encoded = append(encoded, jsEncodeURIComponent(part))
	}
	return strings.Join(encoded, ":")
}

// interactionPushSourceKey mirrors notificationSourceKey() from the web
// client's useNotifications module.
func interactionPushSourceKey(parts ...string) string {
	filtered := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			filtered = append(filtered, part)
		}
	}
	raw := strings.Join(filtered, ":")
	if notificationKeyPattern.MatchString(raw) {
		return raw
	}
	normalized := sanitizeInteractionPushSourceKey(raw)
	suffix := "-" + stableInteractionPushHash(raw)
	limit := 128 - len(suffix)
	if limit < 0 {
		limit = 0
	}
	if len(normalized) > limit {
		normalized = normalized[:limit]
	}
	return normalized + suffix
}

// sanitizeInteractionPushSourceKey mirrors the client-side replacement of
// characters outside [A-Za-z0-9._:-]. Iteration is per UTF-16 code unit so an
// astral character produces the same two replacement characters as JavaScript.
func sanitizeInteractionPushSourceKey(value string) string {
	const allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-"
	var builder strings.Builder
	builder.Grow(len(value))
	for _, unit := range utf16.Encode([]rune(value)) {
		if unit < 128 && strings.IndexByte(allowed, byte(unit)) >= 0 {
			builder.WriteByte(byte(unit))
			continue
		}
		builder.WriteByte('_')
	}
	return builder.String()
}

// stableInteractionPushHash mirrors the client-side FNV-1a 32-bit hash over
// UTF-16 code units, rendered as a zero-padded base36 string.
func stableInteractionPushHash(value string) string {
	hash := uint32(0x811c9dc5)
	for _, unit := range utf16.Encode([]rune(value)) {
		hash ^= uint32(unit)
		hash *= 0x01000193
	}
	encoded := strconv.FormatUint(uint64(hash), 36)
	for len(encoded) < 7 {
		encoded = "0" + encoded
	}
	return encoded
}

func (s *Server) interactionObservedUserIDs() ([]string, error) {
	if s == nil || s.pushDB == nil {
		return nil, errors.New("push store unavailable")
	}
	rows, err := s.pushDB.Query(`SELECT user_id FROM serverchan_push_configs WHERE enabled = 1 UNION SELECT user_id FROM web_push_subscriptions ORDER BY user_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	userIDs := make([]string, 0)
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			return nil, err
		}
		userIDs = append(userIDs, userID)
	}
	return userIDs, rows.Err()
}

func (s *Server) piApprovalListForPush(ctx context.Context, user User, deviceID, sessionID string) ([]protocol.PiApproval, bool) {
	body, err := json.Marshal(map[string]string{"operation": protocol.PiOpApprovalList, "sessionId": sessionID})
	if err != nil {
		return nil, false
	}
	authCtx, err := s.authorizeAndResolve(user, deviceID, protocol.PiOpApprovalList, body)
	if err != nil {
		return nil, false
	}
	command, err := s.buildAgentCommand(protocol.PiOpApprovalList, authCtx, body)
	if err != nil {
		return nil, false
	}
	commandBody, err := json.Marshal(command)
	if err != nil {
		return nil, false
	}
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		return nil, false
	}
	response, err := tunnel.request(ctx, protocol.Envelope{
		Type:        protocol.MessageTypeRequest,
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Target:      protocol.RouteTargetPi,
		ProjectPath: authCtx.projectPath,
		ProjectID:   authCtx.projectID,
		Body:        commandBody,
		TimeoutMS:   30000,
	})
	if err != nil || !response.OK || response.Status < 200 || response.Status >= 300 {
		return nil, false
	}
	var result protocol.PiApprovalListResult
	if decodeSidecarResponse(&result, response.Body) != nil || result.Validate(authCtx.nativeID) != nil {
		return nil, false
	}
	approvals := make([]protocol.PiApproval, 0, len(result.Approvals))
	for _, approval := range result.Approvals {
		approval.SessionID = sessionID
		approvals = append(approvals, approval)
	}
	return approvals, true
}

// interactionNotificationSubject mirrors the browser notification subject:
// "<project title> / <session title>" with the same fallbacks.
func (s *Server) interactionNotificationSubject(sessionID, projectPath string) string {
	parts := make([]string, 0, 2)
	if projectName := s.interactionNotificationProjectName(projectPath); projectName != "" {
		parts = append(parts, projectName)
	}
	parts = append(parts, s.interactionNotificationSessionName(sessionID))
	return strings.Join(parts, " / ")
}

func (s *Server) interactionNotificationSessionName(sessionID string) string {
	if s.resources != nil {
		if session, err := s.resources.sessionByID(sessionID); err == nil {
			if title := strings.TrimSpace(session.Title); title != "" {
				return title
			}
		}
	}
	return "Session " + shortSessionIDJS(sessionID)
}

func (s *Server) interactionNotificationProjectName(projectPath string) string {
	projectPath = strings.TrimSpace(projectPath)
	if projectPath == "" || projectPath == "pi-project:" {
		return ""
	}
	if s.resources != nil {
		if projects, err := s.resources.listProjects(); err == nil {
			for _, project := range projects {
				if strings.TrimSpace(project.Directory) == projectPath {
					if title := strings.TrimSpace(project.Title); title != "" {
						return title
					}
					break
				}
			}
		}
	}
	segments := strings.Split(projectPath, "/")
	for index := len(segments) - 1; index >= 0; index-- {
		if segment := strings.TrimSpace(segments[index]); segment != "" {
			return segment
		}
	}
	return projectPath
}

// piInteractionPushProjectPath mirrors the browser fallback for Pi approvals:
// a canonical "pi-project:<id>" path when the session has a project.
func (s *Server) piInteractionPushProjectPath(sessionID string) string {
	if s.resources != nil {
		if meta, err := s.piSessionByID(sessionID); err == nil && meta.ProjectID != "" {
			return "pi-project:" + meta.ProjectID
		}
	}
	return ""
}

func shortSessionIDJS(sessionID string) string {
	if sessionID == "" {
		return "unknown"
	}
	runes := []rune(sessionID)
	if len(runes) > 12 {
		return string(runes[:8]) + "..." + string(runes[len(runes)-4:])
	}
	return sessionID
}
