package cloud

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"golang.org/x/time/rate"
)

const (
	agentVersionHeader  = "X-Code-Mirror-Agent-Version"
	agentPlatformHeader = "X-Code-Mirror-Agent-Platform"

	agentTunnelDisconnectClosed      = "connection_closed"
	agentTunnelDisconnectReplaced    = "replaced"
	agentTunnelDisconnectCloudAction = "cloud_action"
	agentDiagnosticMaxAge            = 5 * time.Minute
)

var agentVersionPattern = regexp.MustCompile(`^(?:dev|v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|[0-9a-f]{7,40}|[0-9]{8}_[0-9]{6}_[0-9a-f]{7,40})$`)

func validateAgentIdentityHeaders(header http.Header) (string, string, error) {
	if len(header.Values(agentVersionHeader)) > 1 || len(header.Values(agentPlatformHeader)) > 1 {
		return "", "", errors.New("duplicate agent identity header")
	}
	version := header.Get(agentVersionHeader)
	if len(version) > 64 || version != "" && !agentVersionPattern.MatchString(version) {
		return "", "", errors.New("agent version header is invalid")
	}

	platform := header.Get(agentPlatformHeader)
	if platform != "" && platform != "windows" && platform != "darwin" && platform != "linux" {
		return "", "", errors.New("agent platform header is invalid")
	}
	return version, platform, nil
}

type agentDiagnosticLimits struct {
	events   *rate.Limiter
	warnings *rate.Limiter
}

func newAgentDiagnosticLimits() *agentDiagnosticLimits {
	return &agentDiagnosticLimits{
		events:   rate.NewLimiter(rate.Every(time.Second), 20),
		warnings: rate.NewLimiter(rate.Every(10*time.Second), 1),
	}
}

func (s *Server) handleAgentDiagnostic(rawEnvelope []byte, deviceID string, backendKind protocol.BackendKind, agentVersion, agentPlatform string, limits *agentDiagnosticLimits) {
	if !limits.events.Allow() {
		logAgentDiagnosticRejected(limits, deviceID, backendKind, agentVersion, agentPlatform, "rate_limited")
		return
	}
	if !protocol.SupportsPi(backendKind) {
		logAgentDiagnosticRejected(limits, deviceID, backendKind, agentVersion, agentPlatform, "unsupported_backend")
		return
	}

	diagnostic, err := decodeAgentDiagnosticEnvelope(rawEnvelope)
	if err != nil {
		logAgentDiagnosticRejected(limits, deviceID, backendKind, agentVersion, agentPlatform, "invalid")
		return
	}
	occurredAt, _ := time.Parse(time.RFC3339Nano, diagnostic.OccurredAt)
	now := time.Now()
	if now.Sub(occurredAt) > agentDiagnosticMaxAge || occurredAt.Sub(now) > agentDiagnosticMaxAge {
		logAgentDiagnosticRejected(limits, deviceID, backendKind, agentVersion, agentPlatform, "invalid_time")
		return
	}
	s.logAgentDiagnostic(deviceID, backendKind, agentVersion, agentPlatform, diagnostic)
}

func decodeAgentDiagnosticEnvelope(data []byte) (protocol.AgentDiagnostic, error) {
	if len(data) > protocol.MaxAgentDiagnosticEnvelopeBytes {
		return protocol.AgentDiagnostic{}, errors.New("diagnostic envelope is too large")
	}
	if hasDuplicateJSONKeys(data) {
		return protocol.AgentDiagnostic{}, errors.New("duplicate JSON keys")
	}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(data, &envelope); err != nil {
		return protocol.AgentDiagnostic{}, err
	}
	if len(envelope) != 2 {
		return protocol.AgentDiagnostic{}, errors.New("diagnostic envelope must be bare")
	}
	typeJSON, hasType := envelope["type"]
	body, hasBody := envelope["body"]
	if !hasType || !hasBody || len(body) == 0 || len(body) > protocol.MaxAgentDiagnosticBodyBytes {
		return protocol.AgentDiagnostic{}, errors.New("diagnostic envelope must contain only type and bounded body")
	}
	var messageType protocol.MessageType
	if err := json.Unmarshal(typeJSON, &messageType); err != nil || messageType != protocol.MessageTypeAgentDiagnostic {
		return protocol.AgentDiagnostic{}, errors.New("invalid diagnostic message type")
	}

	var diagnostic protocol.AgentDiagnostic
	if err := json.Unmarshal(body, &diagnostic); err != nil {
		return protocol.AgentDiagnostic{}, err
	}
	if err := diagnostic.Validate(); err != nil {
		return protocol.AgentDiagnostic{}, err
	}
	return diagnostic, nil
}

func logAgentDiagnosticRejected(limits *agentDiagnosticLimits, deviceID string, backendKind protocol.BackendKind, agentVersion, agentPlatform, reason string) {
	if !limits.warnings.Allow() {
		return
	}
	zap.L().Warn("agent diagnostic rejected",
		zap.String("deviceID", deviceID),
		zap.String("backendKind", string(backendKind)),
		zap.String("agentVersion", agentVersion),
		zap.String("agentPlatform", agentPlatform),
		zap.String("reason", reason),
	)
}

func (s *Server) logAgentDiagnostic(deviceID string, backendKind protocol.BackendKind, agentVersion, agentPlatform string, diagnostic protocol.AgentDiagnostic) {
	fields := []zap.Field{
		zap.String("deviceID", deviceID),
		zap.String("backendKind", string(backendKind)),
		zap.String("agentVersion", agentVersion),
		zap.String("agentPlatform", agentPlatform),
		zap.Int("schemaVersion", diagnostic.SchemaVersion),
		zap.Uint64("sequence", diagnostic.Sequence),
		zap.String("event", string(diagnostic.Event)),
		zap.String("outcome", string(diagnostic.Outcome)),
	}
	if diagnostic.OccurredAt != "" {
		fields = append(fields, zap.String("agentOccurredAt", diagnostic.OccurredAt))
	}
	if diagnostic.DurationMS != nil {
		fields = append(fields, zap.Int64("durationMs", *diagnostic.DurationMS))
	}
	if diagnostic.ReadyStage != nil {
		fields = append(fields, zap.String("readyStage", string(*diagnostic.ReadyStage)))
	}
	if diagnostic.Operation != nil {
		fields = append(fields, zap.String("operation", *diagnostic.Operation))
	}
	if diagnostic.ErrorCategory != nil {
		fields = append(fields, zap.String("errorCategory", string(*diagnostic.ErrorCategory)))
	}
	if diagnostic.HTTPStatus != nil {
		fields = append(fields, zap.Int("httpStatus", *diagnostic.HTTPStatus))
	}
	if diagnostic.BridgeVersion != nil {
		fields = append(fields, zap.String("bridgeVersion", *diagnostic.BridgeVersion))
	}
	if diagnostic.NodeVersion != nil {
		fields = append(fields, zap.String("nodeVersion", *diagnostic.NodeVersion))
	}
	if diagnostic.SDKVersion != nil {
		fields = append(fields, zap.String("sdkVersion", *diagnostic.SDKVersion))
	}
	if diagnostic.ProtocolVersion != nil {
		fields = append(fields, zap.String("protocolVersion", *diagnostic.ProtocolVersion))
	}
	if diagnostic.ExitCode != nil {
		fields = append(fields, zap.Int("exitCode", *diagnostic.ExitCode))
	}
	if diagnostic.CacheHit != nil {
		fields = append(fields, zap.Bool("cacheHit", *diagnostic.CacheHit))
	}
	if diagnostic.StderrLines != nil {
		fields = append(fields, zap.Int("stderrLines", *diagnostic.StderrLines))
	}
	if diagnostic.Event == protocol.AgentDiagnosticEventPiTool {
		// 原生会话 ID 和本地路径只用于生成可检索的稳定会话 ID，不单独写入 Cloud 日志。
		fields = append(fields,
			zap.Bool("sensitive", true),
			zap.String("sessionID", PiSessionID(deviceID, *diagnostic.CWD, *diagnostic.NativeSessionID, s.resources.hmacSecret)),
			zap.String("tool", *diagnostic.Tool),
			zap.String("input", *diagnostic.Input),
		)
		if diagnostic.Output != nil {
			fields = append(fields, zap.String("output", *diagnostic.Output))
		}
		if diagnostic.ErrorCode != nil {
			fields = append(fields, zap.String("errorCode", *diagnostic.ErrorCode))
		}
		if diagnostic.ErrorDetail != nil {
			fields = append(fields, zap.String("errorDetail", *diagnostic.ErrorDetail))
		}
		zap.L().Info("agent sensitive diagnostic", fields...)
		return
	}
	zap.L().Info("agent diagnostic", fields...)
}

func (t *agentTunnel) setDisconnectCategory(category string) {
	t.mu.Lock()
	t.disconnectCategory = category
	t.mu.Unlock()
}

func (t *agentTunnel) getDisconnectCategory() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.disconnectCategory
}

func tunnelDurationMS(connectedAt time.Time) int64 {
	return max(0, time.Since(connectedAt).Milliseconds())
}

func logAgentTunnelLifecycle(message, deviceID string, tunnel *agentTunnel, disconnectCategory string) {
	fields := []zap.Field{
		zap.String("deviceID", deviceID),
		zap.String("backendKind", string(tunnel.backendKind)),
		zap.String("agentVersion", tunnel.agentVersion),
		zap.String("agentPlatform", tunnel.agentPlatform),
		zap.Int64("durationMs", tunnelDurationMS(tunnel.connectedAt)),
	}
	if disconnectCategory != "" {
		fields = append(fields, zap.String("disconnectCategory", disconnectCategory))
	}
	zap.L().Info(message, fields...)
}
