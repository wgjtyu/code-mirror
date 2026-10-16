package protocol

import "encoding/json"

type MessageType string

const (
	MessageTypeRequest         MessageType = "opencode.request"
	MessageTypeCancel          MessageType = "opencode.cancel"
	MessageTypeResponse        MessageType = "opencode.response"
	MessageTypeEvent           MessageType = "opencode.event"
	MessageTypeHeartbeat       MessageType = "heartbeat"
	MessageTypeHeartbeatAck    MessageType = "heartbeat.ack"
	MessageTypeAgentDiagnostic MessageType = "agent.diagnostic"
	// MessageTypeAgentPiNotify 是 Agent 主动上报的 Pi 通知事件（ADR-0099），
	// 不依赖事件订阅。Cloud 用它做 presence 判定与推送决策。
	MessageTypeAgentPiNotify MessageType = "agent.pi_notify"
	MessageTypeError           MessageType = "error"
	TunnelReadLimit                        = 64 << 20
	MaxSerializedEnvelope                  = 60 << 20
	MaxResponseBody                        = 48 << 20
	// MaxSessionCatalogBodyBytes bounds one catalog body. Agent output and Cloud
	// input share this limit so Cloud never rejects a catalog the Agent built;
	// it is deliberately below the general 48 MiB response limit.
	MaxSessionCatalogBodyBytes = 8 << 20
)

// RouteTarget is the internal Cloud-stamped destination of an envelope within a
// single Agent process. It is set by Cloud to route a request to the correct
// in-Agent receiver (the agent framework itself, the OpenCode runtime, or the
// Pi runtime). The protocol package defines the type and its valid values, but
// the trust boundary — that only Cloud may set this field — is enforced by the
// Cloud layer, which strips or overwrites Target on any envelope that originated
// from a public peer. Public callers must not be trusted to set it.
type RouteTarget string

const (
	RouteTargetAgent    RouteTarget = "agent"
	RouteTargetOpencode RouteTarget = "opencode"
	RouteTargetPi       RouteTarget = "pi"
)

// IsValidRouteTarget reports whether r is a valid RouteTarget constant.
func IsValidRouteTarget(r RouteTarget) bool {
	switch r {
	case RouteTargetAgent, RouteTargetOpencode, RouteTargetPi:
		return true
	}
	return false
}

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
	TimeoutMS int64 `json:"timeoutMs,omitempty"`
	// CloudOrigin marks envelopes originated by Cloud. Public peers cannot set it.
	CloudOrigin bool `json:"cloudOrigin,omitempty"`
	// Target is the internal Cloud-stamped route destination within the Agent
	// process. Valid values are RouteTargetAgent, RouteTargetOpencode,
	// RouteTargetPi. It is omitted from JSON when empty. Only Cloud may set it;
	// the trust boundary is enforced by Cloud, not by this package.
	Target RouteTarget `json:"target,omitempty"`
}
