package protocol

import "encoding/json"

type MessageType string

const (
	MessageTypeRequest      MessageType = "opencode.request"
	MessageTypeCancel       MessageType = "opencode.cancel"
	MessageTypeResponse     MessageType = "opencode.response"
	MessageTypeEvent        MessageType = "opencode.event"
	MessageTypeHeartbeat    MessageType = "heartbeat"
	MessageTypeHeartbeatAck MessageType = "heartbeat.ack"
	MessageTypeError        MessageType = "error"
	TunnelReadLimit                     = 64 << 20
	MaxSerializedEnvelope               = 60 << 20
	MaxResponseBody                     = 48 << 20
	// MaxSessionCatalogBodyBytes bounds one catalog body. Agent output and Cloud
	// input share this limit so Cloud never rejects a catalog the Agent built;
	// it is deliberately below the general 48 MiB response limit.
	MaxSessionCatalogBodyBytes = 8 << 20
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
	// TimeoutMS is a cloud-stamped relative budget. Older peers ignore it.
	TimeoutMS   int64 `json:"timeoutMs,omitempty"`
	CloudOrigin bool  `json:"cloudOrigin,omitempty"`
}
