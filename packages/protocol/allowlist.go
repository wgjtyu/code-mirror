package protocol

import "strings"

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
			(strings.HasPrefix(path, "/session/") &&
				(strings.HasSuffix(path, "/message") || strings.HasSuffix(path, "/prompt_async") || strings.HasSuffix(path, "/abort") || isPermissionResponsePath(path))) ||
			isQuestionResponsePath(path)
	}
	return false
}

func isPermissionResponsePath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 4 && parts[0] == "session" && strings.HasPrefix(parts[1], "ses") && parts[2] == "permissions" && strings.HasPrefix(parts[3], "per")
}

func isQuestionResponsePath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 3 && parts[0] == "question" && strings.HasPrefix(parts[1], "que") && (parts[2] == "reply" || parts[2] == "reject")
}
