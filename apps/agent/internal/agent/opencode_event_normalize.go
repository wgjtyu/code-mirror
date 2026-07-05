package agent

import (
	"encoding/json"
	"path/filepath"
)

type normalizedOpencodeEvent struct {
	Body       json.RawMessage
	Directory  string
	ProjectID  string
	Type       string
	SessionID  string
	StatusType string
	value      any
}

func normalizeOpencodeEvent(body json.RawMessage) normalizedOpencodeEvent {
	info := normalizedOpencodeEvent{Body: body}
	var value any
	if len(body) == 0 || json.Unmarshal(body, &value) != nil {
		return info
	}
	info.value = value

	eventValue := value
	if payload := objectAtAny(value, "payload"); payload != nil {
		info.Directory = stringFromAny(value, "directory")
		info.ProjectID = firstStringFromAny(value, []string{"project"}, []string{"projectID"}, []string{"projectId"})
		eventValue = payload
		if encoded, err := json.Marshal(payload); err == nil {
			info.Body = encoded
		}
	} else if stringFromAny(value, "type") == "" {
		if nestedBody := objectAtAny(value, "body"); nestedBody != nil {
			eventValue = nestedBody
			if encoded, err := json.Marshal(nestedBody); err == nil {
				info.Body = encoded
			}
		}
	}

	info.Type = stringFromAny(eventValue, "type")
	info.SessionID = findSessionID(eventValue)
	info.StatusType = eventStatusType(eventValue)
	return info
}

func (m *OpencodeManager) validatedEventDirectory(directory string) string {
	if directory == "" {
		return ""
	}
	absolutePath, err := filepath.Abs(directory)
	if err != nil || !m.isWorkspaceAllowed(absolutePath) {
		return ""
	}
	return absolutePath
}

func eventStatusType(value any) string {
	if status := stringFromAny(value, "status"); status != "" {
		return status
	}
	if status := stringFromAny(value, "properties", "status"); status != "" {
		return status
	}
	return stringFromAny(value, "properties", "status", "type")
}
