package protocol

import (
	"net/url"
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
	}
	return false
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

func isPermissionResponsePath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 4 && parts[0] == "session" && strings.HasPrefix(parts[1], "ses") && parts[2] == "permissions" && strings.HasPrefix(parts[3], "per")
}

func isQuestionResponsePath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 3 && parts[0] == "question" && strings.HasPrefix(parts[1], "que") && (parts[2] == "reply" || parts[2] == "reject")
}
