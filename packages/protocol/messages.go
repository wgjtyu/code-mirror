package protocol

type MessageType string

const (
	MessageTypeRequest  MessageType = "opencode.request"
	MessageTypeResponse MessageType = "opencode.response"
	MessageTypeEvent    MessageType = "opencode.event"
	MessageTypeError    MessageType = "error"
)
