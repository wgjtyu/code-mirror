package protocol

type MessageType string

const (
	MessageTypeRequest      MessageType = "opencode.request"
	MessageTypeResponse     MessageType = "opencode.response"
	MessageTypeEvent        MessageType = "opencode.event"
	MessageTypeHeartbeat    MessageType = "heartbeat"
	MessageTypeHeartbeatAck MessageType = "heartbeat.ack"
	MessageTypeError        MessageType = "error"
)

type Envelope struct {
	ID   string      `json:"id,omitempty"`
	Type MessageType `json:"type"`
}
