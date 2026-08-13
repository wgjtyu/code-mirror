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

// IsAllowedDirectReadRequest is the narrower browser-direct subset of the
// Opencode allowlist. Direct peers never receive metadata or control routes.
func IsAllowedDirectReadRequest(method string, path string) bool {
	if method != "GET" || !canonicalDirectPath(path) {
		return false
	}
	switch path {
	case "/global/health", "/cm/models", "/cm/model-limits", "/agent", "/config", "/command", "/lsp", "/mcp", "/path", "/permission", "/question", "/vcs", "/vcs/diff", "/file/status", "/file", "/file/content", "/session/status":
		return true
	}
	parts := strings.Split(path, "/")
	if len(parts) < 4 || parts[1] != "session" || !safeSessionID(parts[2]) {
		return false
	}
	// Session metadata, list children, and the event relay are intentionally
	// excluded. Only content endpoints with fixed route shapes cross directly.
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
