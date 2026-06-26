package protocol

import "encoding/json"

type MessageType string

const (
	MessageTypeRequest      MessageType = "opencode.request"
	MessageTypeResponse     MessageType = "opencode.response"
	MessageTypeEvent        MessageType = "opencode.event"
	MessageTypeHeartbeat    MessageType = "heartbeat"
	MessageTypeHeartbeatAck MessageType = "heartbeat.ack"
	MessageTypeError        MessageType = "error"
	TunnelReadLimit                     = 64 << 20
)

type Envelope struct {
	ID             string            `json:"id,omitempty"`
	Type           MessageType       `json:"type"`
	Method         string            `json:"method,omitempty"`
	Path           string            `json:"path,omitempty"`
	Query          string            `json:"query,omitempty"`
	ProjectID      string            `json:"projectId,omitempty"`
	ProjectPath    string            `json:"projectPath,omitempty"`
	SubscriptionID string            `json:"subscriptionId,omitempty"`
	Event          string            `json:"event,omitempty"`
	Body           json.RawMessage   `json:"body,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	Status         int               `json:"status,omitempty"`
	OK             bool              `json:"ok,omitempty"`
	Error          string            `json:"error,omitempty"`
}
