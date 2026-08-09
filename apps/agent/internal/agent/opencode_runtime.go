package agent

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

type opencodeRuntimeState struct {
	Status        string
	BusySessions  map[string]bool
	RetrySessions map[string]bool
	UnscopedRetry bool
	LastRequest   time.Time
	LastEvent     time.Time
	StatusError   string
}

type opencodeSessionRuntimeStatus struct {
	Type string `json:"type"`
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
	state.UnscopedRetry = false
	if sessionID != "" {
		state.BusySessions[sessionID] = true
		delete(state.RetrySessions, sessionID)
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
	event := normalizeOpencodeEvent(body)
	if event.Type == "" {
		return
	}

	m.mu.Lock()
	state := m.runtimeStateLocked(absolutePath)
	state.LastEvent = time.Now()
	state.StatusError = ""
	switch event.Type {
	case "session.status":
		if event.StatusType == "busy" {
			state.Status = "busy"
			state.UnscopedRetry = false
			if event.SessionID != "" {
				state.BusySessions[event.SessionID] = true
				delete(state.RetrySessions, event.SessionID)
			}
		} else if event.StatusType == "idle" {
			if event.SessionID != "" {
				delete(state.BusySessions, event.SessionID)
				delete(state.RetrySessions, event.SessionID)
			} else {
				state.BusySessions = map[string]bool{}
				state.RetrySessions = map[string]bool{}
				state.UnscopedRetry = false
			}
			state.Status = runtimeActivityStatus(state)
		} else if event.StatusType == "retry" {
			if event.SessionID != "" {
				delete(state.BusySessions, event.SessionID)
				state.RetrySessions[event.SessionID] = true
				state.Status = runtimeActivityStatus(state)
			} else {
				if len(state.BusySessions) > 0 {
					state.Status = "busy"
				} else {
					state.Status = "retry"
				}
				state.UnscopedRetry = true
			}
		}
	case "session.idle":
		if event.SessionID != "" {
			delete(state.BusySessions, event.SessionID)
			delete(state.RetrySessions, event.SessionID)
		} else {
			state.BusySessions = map[string]bool{}
			state.RetrySessions = map[string]bool{}
			state.UnscopedRetry = false
		}
		state.Status = runtimeActivityStatus(state)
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
		if state.RetrySessions[sessionID] {
			statuses[sessionID] = opencodeSessionRuntimeStatus{Type: "retry"}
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
	if state.RetrySessions == nil {
		state.RetrySessions = map[string]bool{}
	}
	return state
}

func runtimeActivityStatus(state opencodeRuntimeState) string {
	if len(state.BusySessions) > 0 {
		return "busy"
	}
	if len(state.RetrySessions) > 0 {
		return "retry"
	}
	if state.UnscopedRetry {
		return "retry"
	}
	return "idle"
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
