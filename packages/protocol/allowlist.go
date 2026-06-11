package protocol

import "strings"

func IsAllowedOpencodeRequest(method string, path string) bool {
	switch method {
	case "GET":
		return path == "/global/health" ||
			path == "/project/current" ||
			path == "/session" ||
			path == "/file/status" ||
			path == "/event" ||
			strings.HasPrefix(path, "/session/") ||
			path == "/file" ||
			path == "/file/content"
	case "POST":
		return strings.HasPrefix(path, "/session/") &&
			(strings.HasSuffix(path, "/message") || strings.HasSuffix(path, "/prompt_async") || strings.HasSuffix(path, "/abort") || isPermissionResponsePath(path))
	}
	return false
}

func isPermissionResponsePath(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) == 4 && parts[0] == "session" && strings.HasPrefix(parts[1], "ses") && parts[2] == "permissions" && strings.HasPrefix(parts[3], "per")
}
