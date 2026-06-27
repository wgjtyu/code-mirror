package agent

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

type opencodeRuntimeState struct {
	Status       string
	BusySessions map[string]bool
	LastRequest  time.Time
	LastEvent    time.Time
	StatusError  string
}

type opencodeSessionRuntimeStatus struct {
	Type string `json:"type"`
}

type opencodeEventPayload struct {
	Type      string                `json:"type"`
	SessionID string                `json:"sessionID"`
	Status    string                `json:"status"`
	Body      *opencodeEventPayload `json:"body"`
}

func (m *OpencodeManager) MarkRequest(requestDirectory string, method string, path string) {
	if !isTaskStartRequest(method, path) {
		return
	}
	absolutePath, err := filepath.Abs(requestDirectory)
	if err != nil {
		absolutePath = requestDirectory
	}
	sessionID := sessionIDFromPath(path)

	m.mu.Lock()
	state := m.runtimeStateLocked(absolutePath)
	state.Status = "busy"
	state.LastRequest = time.Now()
	state.StatusError = ""
	if sessionID != "" {
		state.BusySessions[sessionID] = true
	}
	m.runtime[absolutePath] = state
	m.mu.Unlock()
	m.notifyStatusChange()
}

func (m *OpencodeManager) ApplyEvent(requestDirectory string, body json.RawMessage) {
	absolutePath, err := filepath.Abs(requestDirectory)
	if err != nil {
		absolutePath = requestDirectory
	}
	var event opencodeEventPayload
	if err := json.Unmarshal(body, &event); err != nil {
		return
	}
	if event.Body != nil {
		event = *event.Body
	}
	if event.Type == "" {
		return
	}

	m.mu.Lock()
	state := m.runtimeStateLocked(absolutePath)
	state.LastEvent = time.Now()
	state.StatusError = ""
	switch event.Type {
	case "session.status":
		if event.Status == "busy" {
			state.Status = "busy"
			if event.SessionID != "" {
				state.BusySessions[event.SessionID] = true
			}
		} else if event.Status == "idle" {
			if event.SessionID != "" {
				delete(state.BusySessions, event.SessionID)
			} else {
				state.BusySessions = map[string]bool{}
			}
			if len(state.BusySessions) == 0 {
				state.Status = "idle"
			}
		} else if event.Status == "retry" {
			state.Status = "retry"
		}
	case "session.idle":
		if event.SessionID != "" {
			delete(state.BusySessions, event.SessionID)
		} else {
			state.BusySessions = map[string]bool{}
		}
		if len(state.BusySessions) == 0 {
			state.Status = "idle"
		}
	}
	m.runtime[absolutePath] = state
	m.mu.Unlock()
	m.notifyStatusChange()
}

func (m *OpencodeManager) MarkRuntimeError(requestDirectory string, err error) {
	if err == nil {
		return
	}
	absolutePath, absErr := filepath.Abs(requestDirectory)
	if absErr != nil {
		absolutePath = requestDirectory
	}
	m.mu.Lock()
	state := m.runtimeStateLocked(absolutePath)
	state.Status = "error"
	state.StatusError = err.Error()
	m.runtime[absolutePath] = state
	m.mu.Unlock()
	m.notifyStatusChange()
}

func (m *OpencodeManager) SessionRuntimeStatuses(requestDirectory string, sessionIDs []string) map[string]opencodeSessionRuntimeStatus {
	statuses := map[string]opencodeSessionRuntimeStatus{}
	if len(sessionIDs) == 0 {
		return statuses
	}
	absolutePath, err := filepath.Abs(requestDirectory)
	if err != nil {
		absolutePath = requestDirectory
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, sessionID := range sessionIDs {
		if sessionID == "" {
			continue
		}
		statusPath := absolutePath
		if mappedPath := m.sessionProjects[sessionID]; mappedPath != "" {
			statusPath = mappedPath
		}
		state := m.runtimeStateLocked(statusPath)
		if state.BusySessions[sessionID] {
			statuses[sessionID] = opencodeSessionRuntimeStatus{Type: "busy"}
			continue
		}
		if state.Status == "idle" || state.Status == "retry" || state.Status == "error" {
			statuses[sessionID] = opencodeSessionRuntimeStatus{Type: state.Status}
		}
	}
	return statuses
}

func (m *OpencodeManager) runtimeStateLocked(requestDirectory string) opencodeRuntimeState {
	state := m.runtime[requestDirectory]
	if state.Status == "" {
		state.Status = "unknown"
	}
	if state.BusySessions == nil {
		state.BusySessions = map[string]bool{}
	}
	return state
}

func isTaskStartRequest(method string, path string) bool {
	if method != http.MethodPost || !strings.HasPrefix(path, "/session/") {
		return false
	}
	return strings.HasSuffix(path, "/prompt_async") || strings.HasSuffix(path, "/message")
}

func sessionIDFromPath(path string) string {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) >= 2 && parts[0] == "session" {
		return parts[1]
	}
	return ""
}
