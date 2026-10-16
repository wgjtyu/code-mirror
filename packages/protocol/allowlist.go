package protocol

import (
	"net/url"
	pathutil "path"
	"strings"
)

func IsAllowedOpencodeRequest(method string, path string) bool {
	switch method {
	case "GET":
		return path == "/global/health" ||
			path == "/cm/models" ||
			path == "/cm/model-limits" ||
			path == "/agent" ||
			path == "/config" ||
			path == "/command" ||
			path == "/lsp" ||
			path == "/mcp" ||
			path == "/path" ||
			path == "/project" ||
			path == "/project/current" ||
			path == "/session" ||
			path == "/permission" ||
			path == "/question" ||
			path == "/vcs" ||
			path == "/vcs/diff" ||
			path == "/file/status" ||
			path == "/event" ||
			strings.HasPrefix(path, "/session/") ||
			path == "/file" ||
			path == "/file/content"
	case "POST":
		return path == "/cm/restart" ||
			path == "/session" ||
			IsSessionTitleRegenerationPath(path) ||
			(strings.HasPrefix(path, "/session/") &&
				(strings.HasSuffix(path, "/message") || strings.HasSuffix(path, "/prompt_async") || strings.HasSuffix(path, "/abort") || isPermissionResponsePath(path))) ||
			isQuestionResponsePath(path)
	case "DELETE":
		_, ok := IsCanonicalSessionDeletePath(path)
		return ok
	}
	return false
}

// IsAllowedDirectRequest is the browser-direct surface of the relay allowlist.
// It accepts the same protocol shape as the relay for the target backend, minus
// the requests Cloud must observe or authorize itself (ADR-0028, ADR-0094),
// the event relay (which uses the direct subscribe control), and every non-read
// request when the lease scope is read-only.
//
// The direct channel reaches the Agent without a Cloud hop, so a direct request
// may never carry identity, project, or session claims. Callers must keep the
// envelope bare and let the Agent derive scope from its own configuration.
func IsAllowedDirectRequest(target RouteTarget, method string, path string, readOnly bool) bool {
	switch target {
	case RouteTargetOpencode:
		if !canonicalDirectPath(path) || path == "/event" {
			return false
		}
		if readOnly && method != "GET" {
			return false
		}
		if method == "GET" {
			return isAllowedDirectReadPath(path)
		}
		return IsAllowedOpencodeRequest(method, path) && !isRelayOnlyWrite(method, path)
	case RouteTargetPi:
		if method != "POST" || path != PiCodingAgentPath {
			return false
		}
		// The Pi runtime validates the operation union. The level check needs the
		// decoded operation, so callers use IsPiReadOperation for a read-only
		// lease.
		return true
	default:
		return false
	}
}

// isAllowedDirectReadPath is the narrow direct read surface. It deliberately
// stays smaller than the relay read allowlist: every OpenCode read that Cloud
// persists as project or session metadata must keep crossing the relay, because
// the Agent has no metadata push and a stale resource row could authorize a
// later share (ADR-0028). Only content endpoints with fixed route shapes cross
// directly.
func isAllowedDirectReadPath(path string) bool {
	switch path {
	case "/global/health", "/cm/models", "/cm/model-limits", "/agent", "/config", "/command", "/lsp", "/mcp", "/path", "/permission", "/question", "/vcs", "/vcs/diff", "/file/status", "/file", "/file/content", "/session/status":
		return true
	}
	parts := strings.Split(path, "/")
	if len(parts) < 4 || parts[1] != "session" || !safeSessionID(parts[2]) {
		return false
	}
	switch parts[3] {
	case "message":
		if len(parts) == 4 {
			return true
		}
		if len(parts) == 5 && safeDirectSegment(parts[4]) {
			return true
		}
		if len(parts) == 8 && safeDirectSegment(parts[4]) && parts[5] == "part" && safeDirectSegment(parts[6]) && parts[7] == "blob" {
			return true
		}
		return len(parts) == 9 && safeDirectSegment(parts[4]) && parts[5] == "part" && safeDirectSegment(parts[6]) && parts[7] == "blob" && safeDirectSegment(parts[8])
	case "todo", "diff":
		return len(parts) == 4
	}
	return false
}

// isDirectMetadataWrite reports whether a non-read request makes Cloud persist
// project or session metadata. Session creation and title regeneration return
// the session record that Cloud stores, so they stay on the relay.
func isDirectMetadataWrite(method string, path string) bool {
	if method != "POST" {
		return false
	}
	return path == "/session" || IsSessionTitleRegenerationPath(path)
}

// isRelayOnlyWrite reports the non-read requests that must keep crossing Cloud
// even on a writable direct lease:
//
//   - Session creation and title regeneration, because Cloud persists their
//     responses as project or session metadata (ADR-0028).
//   - prompt_async, because Cloud arms a fail-closed completion watch on it and
//     refuses the prompt when that watch is unavailable.
//   - The blocking message send, because it starts an agent turn that Cloud must
//     observe for the same completion watch.
//   - Session deletion, because Cloud owns authorization, the audience
//     snapshot, and the durable tombstone on its dedicated resource route.
//   - Question replies, because Cloud validates the question, session, and
//     directory relationship before it forwards the mutation.
//
// What remains is the write surface Cloud does not need to observe: abort,
// permission responses, and the serve restart. Cloud authorizes the device at
// lease time, and the Agent enforces the same request allowlist.
func isRelayOnlyWrite(method string, path string) bool {
	if isDirectMetadataWrite(method, path) {
		return true
	}
	if method == "POST" {
		return isPromptStartPath(path) || isQuestionResponsePath(path)
	}
	if method == "DELETE" {
		_, ok := IsCanonicalSessionDeletePath(path)
		return ok
	}
	return false
}

// isPromptStartPath matches /session/{id}/prompt_async and the blocking
// /session/{id}/message, the two requests that start an agent turn.
func isPromptStartPath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 3 && parts[0] == "session" && parts[1] != "" && (parts[2] == "prompt_async" || parts[2] == "message")
}

// PiReadOperations is the subset of the Pi coding-agent operation union that
// only reads. A read-only direct lease admits exactly these operations.
var PiReadOperations = map[string]struct{}{
	PiOpProjectList:     {},
	PiOpSessionList:     {},
	PiOpSessionGet:      {},
	PiOpChatHistory:     {},
	PiOpModelList:       {},
	PiOpApprovalList:    {},
	PiOpApprovalHistory: {},
}

// IsPiReadOperation reports whether a Pi coding-agent operation only reads.
func IsPiReadOperation(operation string) bool {
	_, ok := PiReadOperations[operation]
	return ok
}

// PiDirectReadOperations is the subset of the Pi read operations that a direct
// request may carry. Catalog operations stay on the relay because Cloud
// persists or reconciles its session and project rows from their responses
// (ADR-0028, ADR-0097).
var PiDirectReadOperations = map[string]struct{}{
	PiOpChatHistory:     {},
	PiOpModelList:       {},
	PiOpApprovalList:    {},
	PiOpApprovalHistory: {},
}

// PiDirectWriteOperations is the subset of the Pi write operations that a
// writable direct lease may carry. Everything Cloud must observe or persist
// (session lifecycle) stays on the relay (ADR-0097). Prompt start and cancel
// joined the direct set when completion notifications moved from Cloud prompt
// watches to agent-driven events (ADR-0099).
var PiDirectWriteOperations = map[string]struct{}{
	PiOpChatPrompt:      {},
	PiOpChatCancel:      {},
	PiOpModelSet:        {},
	PiOpApprovalRespond: {},
	PiOpApprovalClear:   {},
}

// IsAllowedDirectPiOperation reports whether a Pi operation may cross the
// direct data plane at the given lease level.
func IsAllowedDirectPiOperation(operation string, readOnly bool) bool {
	if _, ok := PiDirectReadOperations[operation]; ok {
		return true
	}
	if readOnly {
		return false
	}
	_, ok := PiDirectWriteOperations[operation]
	return ok
}

func canonicalDirectPath(value string) bool {
	if value == "" || !strings.HasPrefix(value, "/") || strings.ContainsAny(value, "\\?#%") || strings.Contains(value, "//") || pathutil.Clean(value) != value {
		return false
	}
	for _, part := range strings.Split(value, "/") {
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

func safeDirectSegment(value string) bool {
	if value == "" || len(value) > 256 {
		return false
	}
	for _, r := range value {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			continue
		}
		return false
	}
	return true
}

func IsSessionTitleRegenerationPath(path string) bool {
	parts := strings.Split(path, "/")
	if len(parts) != 5 || parts[0] != "" || parts[1] != "session" || parts[3] != "title" || parts[4] != "regenerate" {
		return false
	}
	if parts[2] == "" || !strings.HasPrefix(parts[2], "ses") {
		return false
	}
	decoded, err := url.PathUnescape(parts[2])
	if err != nil || decoded != parts[2] || !safeSessionID(decoded) {
		return false
	}
	return true
}

func ExactMessagePathIDs(method, path string) (string, string, bool) {
	if method != "GET" {
		return "", "", false
	}
	parts := strings.Split(path, "/")
	if len(parts) != 5 || parts[0] != "" || parts[1] != "session" || parts[3] != "message" {
		return "", "", false
	}
	session, ok := canonicalMessagePathSegment(parts[2], "ses_")
	if !ok {
		return "", "", false
	}
	message, ok := canonicalMessagePathSegment(parts[4], "msg_")
	if !ok {
		return "", "", false
	}
	return session, message, true
}

func canonicalMessagePathSegment(value, prefix string) (string, bool) {
	decoded, err := url.PathUnescape(value)
	if err != nil || decoded != value || !strings.HasPrefix(decoded, prefix) || len(decoded) > 256 {
		return "", false
	}
	for _, r := range decoded {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			continue
		}
		return "", false
	}
	return decoded, true
}

func safeSessionID(value string) bool {
	if !strings.HasPrefix(value, "ses") {
		return false
	}
	for _, r := range value {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			continue
		}
		return false
	}
	return true
}

// IsCanonicalSessionDeletePath returns the parsed session id only when the
// path is the exact canonical DELETE /session/{id} route. The id must start
// with "ses_", have a nonempty suffix, expose only ASCII letters/digits/_/-,
// stay within 256 bytes, and not carry encoded aliases, query strings,
// fragments, trailing characters, or extra path segments.
func IsCanonicalSessionDeletePath(path string) (string, bool) {
	if path == "" || !strings.HasPrefix(path, "/") {
		return "", false
	}
	if strings.ContainsAny(path, "\\?#%") {
		return "", false
	}
	if strings.Contains(path, "//") {
		return "", false
	}
	if pathutil.Clean(path) != path {
		return "", false
	}
	parts := strings.Split(path, "/")
	if len(parts) != 3 || parts[0] != "" || parts[1] != "session" || parts[2] == "" {
		return "", false
	}
	for _, part := range parts {
		if part == "." || part == ".." {
			return "", false
		}
	}
	decoded, err := url.PathUnescape(parts[2])
	if err != nil || decoded != parts[2] || !strings.HasPrefix(decoded, "ses_") || len(parts[2]) <= len("ses_") || len(parts[2]) > 256 {
		return "", false
	}
	for _, r := range decoded {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			continue
		}
		return "", false
	}
	return decoded, true
}

func isPermissionResponsePath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 4 && parts[0] == "session" && strings.HasPrefix(parts[1], "ses") && parts[2] == "permissions" && strings.HasPrefix(parts[3], "per")
}

func isQuestionResponsePath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 3 && parts[0] == "question" && strings.HasPrefix(parts[1], "que") && (parts[2] == "reply" || parts[2] == "reject")
}
