package agent

import (
	"encoding/json"
	"path/filepath"
)

func (m *OpencodeManager) RememberSessions(requestDirectory string, body json.RawMessage) {
	absolutePath, err := filepath.Abs(requestDirectory)
	if err != nil || absolutePath == "" {
		return
	}
	var sessions []struct {
		ID        string `json:"id"`
		Directory string `json:"directory"`
	}
	if err := json.Unmarshal(body, &sessions); err == nil {
		m.mu.Lock()
		for _, session := range sessions {
			if session.ID == "" {
				continue
			}
			mappedPath := absolutePath
			if session.Directory != "" {
				if sessionPath, err := filepath.Abs(session.Directory); err == nil && m.isWorkspaceAllowed(sessionPath) {
					mappedPath = sessionPath
				}
			}
			m.sessionProjects[session.ID] = mappedPath
		}
		m.mu.Unlock()
		return
	}
	var session struct {
		ID        string `json:"id"`
		Directory string `json:"directory"`
	}
	if err := json.Unmarshal(body, &session); err != nil || session.ID == "" {
		return
	}
	mappedPath := absolutePath
	if session.Directory != "" {
		if sessionPath, err := filepath.Abs(session.Directory); err == nil && m.isWorkspaceAllowed(sessionPath) {
			mappedPath = sessionPath
		}
	}
	m.mu.Lock()
	m.sessionProjects[session.ID] = mappedPath
	m.mu.Unlock()
}

func (m *OpencodeManager) ServeRootForEvent(fallbackDirectory string, body json.RawMessage) string {
	normalized := normalizeOpencodeEvent(body)
	if eventDirectory := m.validatedEventDirectory(normalized.Directory); eventDirectory != "" {
		return eventDirectory
	}
	sessionID := normalized.SessionID
	m.mu.Lock()
	mappedPath := m.sessionProjects[sessionID]
	m.mu.Unlock()
	if mappedPath != "" {
		return mappedPath
	}
	if sessionID != "" {
		if fallbackDirectory != "" {
			if serveRoot, err := m.serveRoot(); err != nil || fallbackDirectory != serveRoot {
				return fallbackDirectory
			}
		}
		return ""
	}
	if fallbackDirectory != "" {
		return fallbackDirectory
	}
	if serveRoot, err := m.serveRoot(); err == nil {
		return serveRoot
	}
	return fallbackDirectory
}

func eventSessionID(body json.RawMessage) string {
	return normalizeOpencodeEvent(body).SessionID
}

func findSessionID(value any) string {
	switch typed := value.(type) {
	case map[string]any:
		for _, key := range []string{"sessionID", "sessionId"} {
			if raw, ok := typed[key].(string); ok && raw != "" {
				return raw
			}
		}
		for _, key := range []string{"body", "properties", "permission", "question"} {
			if nested, ok := typed[key]; ok {
				if sessionID := findSessionID(nested); sessionID != "" {
					return sessionID
				}
			}
		}
	case []any:
		for _, item := range typed {
			if sessionID := findSessionID(item); sessionID != "" {
				return sessionID
			}
		}
	}
	return ""
}
