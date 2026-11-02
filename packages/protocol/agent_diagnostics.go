package protocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	AgentDiagnosticLegacySchemaVersion    = 1
	AgentDiagnosticSchemaVersion          = 2
	AgentDiagnosticSensitiveSchemaVersion = 3
	MaxAgentDiagnosticBodyBytes           = 24 << 10
	MaxAgentDiagnosticEnvelopeBytes       = 28 << 10
	MaxAgentDiagnosticDurationMS          = 86_400_000
	MaxAgentDiagnosticInputBytes          = 8 << 10
	MaxAgentDiagnosticOutputBytes         = 8 << 10
	MaxAgentDiagnosticErrorBytes          = 2 << 10
	MaxAgentDiagnosticErrorCodeBytes      = 128
)

type AgentDiagnosticEvent string

const (
	AgentDiagnosticEventPiMaterialize  AgentDiagnosticEvent = "pi.materialize"
	AgentDiagnosticEventPiProcessStart AgentDiagnosticEvent = "pi.process_start"
	AgentDiagnosticEventPiReady        AgentDiagnosticEvent = "pi.ready"
	AgentDiagnosticEventPiReadyStage   AgentDiagnosticEvent = "pi.ready_stage"
	AgentDiagnosticEventPiProcessExit  AgentDiagnosticEvent = "pi.process_exit"
	AgentDiagnosticEventPiOperation    AgentDiagnosticEvent = "pi.operation"
	AgentDiagnosticEventPiTool         AgentDiagnosticEvent = "pi.tool"
)

type AgentDiagnosticReadyStage string

const (
	AgentDiagnosticReadyStageSDKImport          AgentDiagnosticReadyStage = "sdk_import"
	AgentDiagnosticReadyStageSDKValidate        AgentDiagnosticReadyStage = "sdk_validate"
	AgentDiagnosticReadyStageModelRuntimeCreate AgentDiagnosticReadyStage = "model_runtime_create"
	AgentDiagnosticReadyStageReadyWrite         AgentDiagnosticReadyStage = "ready_write"
)

type AgentDiagnosticOutcome string

const (
	AgentDiagnosticOutcomeStarted     AgentDiagnosticOutcome = "started"
	AgentDiagnosticOutcomeCacheHit    AgentDiagnosticOutcome = "cache_hit"
	AgentDiagnosticOutcomeSucceeded   AgentDiagnosticOutcome = "succeeded"
	AgentDiagnosticOutcomeFailed      AgentDiagnosticOutcome = "failed"
	AgentDiagnosticOutcomeTimedOut    AgentDiagnosticOutcome = "timed_out"
	AgentDiagnosticOutcomeCanceled    AgentDiagnosticOutcome = "canceled"
	AgentDiagnosticOutcomeUnavailable AgentDiagnosticOutcome = "unavailable"
	AgentDiagnosticOutcomeRejected    AgentDiagnosticOutcome = "rejected"
	AgentDiagnosticOutcomeExpected    AgentDiagnosticOutcome = "expected"
	AgentDiagnosticOutcomeUnexpected  AgentDiagnosticOutcome = "unexpected"
)

type AgentDiagnosticErrorCategory string

const (
	AgentDiagnosticErrorNotConfigured      AgentDiagnosticErrorCategory = "not_configured"
	AgentDiagnosticErrorStartFailed        AgentDiagnosticErrorCategory = "start_failed"
	AgentDiagnosticErrorReadyTimeout       AgentDiagnosticErrorCategory = "ready_timeout"
	AgentDiagnosticErrorReadyInvalid       AgentDiagnosticErrorCategory = "ready_invalid"
	AgentDiagnosticErrorStartExpired       AgentDiagnosticErrorCategory = "start_expired"
	AgentDiagnosticErrorUnavailable        AgentDiagnosticErrorCategory = "unavailable"
	AgentDiagnosticErrorNodeNotFound       AgentDiagnosticErrorCategory = "node_not_found"
	AgentDiagnosticErrorNPMNotFound        AgentDiagnosticErrorCategory = "npm_not_found"
	AgentDiagnosticErrorNPMInstallFailed   AgentDiagnosticErrorCategory = "npm_install_failed"
	AgentDiagnosticErrorNPMDNS             AgentDiagnosticErrorCategory = "npm_dns"
	AgentDiagnosticErrorNPMTLS             AgentDiagnosticErrorCategory = "npm_tls"
	AgentDiagnosticErrorNPMAuth            AgentDiagnosticErrorCategory = "npm_auth"
	AgentDiagnosticErrorPermission         AgentDiagnosticErrorCategory = "permission"
	AgentDiagnosticErrorPackageIntegrity   AgentDiagnosticErrorCategory = "package_integrity"
	AgentDiagnosticErrorCacheIO            AgentDiagnosticErrorCategory = "cache_io"
	AgentDiagnosticErrorEmbeddedAssets     AgentDiagnosticErrorCategory = "embedded_assets_unavailable"
	AgentDiagnosticErrorProcessStartFailed AgentDiagnosticErrorCategory = "process_start_failed"
	AgentDiagnosticErrorRejected           AgentDiagnosticErrorCategory = "rejected"
	AgentDiagnosticErrorTimedOut           AgentDiagnosticErrorCategory = "timed_out"
	AgentDiagnosticErrorCanceled           AgentDiagnosticErrorCategory = "canceled"
	AgentDiagnosticErrorFailed             AgentDiagnosticErrorCategory = "failed"
)

// AgentDiagnostic contains only bounded, operational metadata. Free-form data
// and error text are deliberately not part of this wire contract.
type AgentDiagnostic struct {
	SchemaVersion   int                           `json:"schemaVersion"`
	Sequence        uint64                        `json:"sequence"`
	OccurredAt      string                        `json:"occurredAt"`
	Event           AgentDiagnosticEvent          `json:"event"`
	Outcome         AgentDiagnosticOutcome        `json:"outcome"`
	ReadyStage      *AgentDiagnosticReadyStage    `json:"readyStage,omitempty"`
	DurationMS      *int64                        `json:"durationMs,omitempty"`
	Operation       *string                       `json:"operation,omitempty"`
	ErrorCategory   *AgentDiagnosticErrorCategory `json:"errorCategory,omitempty"`
	HTTPStatus      *int                          `json:"httpStatus,omitempty"`
	BridgeVersion   *string                       `json:"bridgeVersion,omitempty"`
	NodeVersion     *string                       `json:"nodeVersion,omitempty"`
	SDKVersion      *string                       `json:"sdkVersion,omitempty"`
	ProtocolVersion *string                       `json:"protocolVersion,omitempty"`
	ExitCode        *int                          `json:"exitCode,omitempty"`
	CacheHit        *bool                         `json:"cacheHit,omitempty"`
	StderrLines     *int                          `json:"stderrLines,omitempty"`
	NativeSessionID *string                       `json:"nativeSessionId,omitempty"`
	CWD             *string                       `json:"cwd,omitempty"`
	Tool            *string                       `json:"tool,omitempty"`
	Input           *string                       `json:"input,omitempty"`
	Output          *string                       `json:"output,omitempty"`
	ErrorCode       *string                       `json:"errorCode,omitempty"`
	ErrorDetail     *string                       `json:"errorDetail,omitempty"`
}

var agentDiagnosticFieldNames = map[string]bool{
	"schemaVersion":   true,
	"sequence":        true,
	"occurredAt":      true,
	"event":           true,
	"outcome":         true,
	"readyStage":      true,
	"durationMs":      true,
	"operation":       true,
	"errorCategory":   true,
	"httpStatus":      true,
	"bridgeVersion":   true,
	"nodeVersion":     true,
	"sdkVersion":      true,
	"protocolVersion": true,
	"exitCode":        true,
	"cacheHit":        true,
	"stderrLines":     true,
	"nativeSessionId": true,
	"cwd":             true,
	"tool":            true,
	"input":           true,
	"output":          true,
	"errorCode":       true,
	"errorDetail":     true,
}

type agentDiagnosticJSON AgentDiagnostic

func (d *AgentDiagnostic) UnmarshalJSON(data []byte) error {
	if len(data) > MaxAgentDiagnosticBodyBytes {
		return fmt.Errorf("AgentDiagnostic body exceeds %d bytes", MaxAgentDiagnosticBodyBytes)
	}
	if err := checkExactObjectKeys(data, "AgentDiagnostic", agentDiagnosticFieldNames); err != nil {
		return err
	}

	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, name := range []string{"schemaVersion", "sequence", "occurredAt", "event", "outcome"} {
		value, ok := fields[name]
		if !ok || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return fmt.Errorf("AgentDiagnostic missing or null required field %q", name)
		}
	}
	for name, value := range fields {
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return fmt.Errorf("AgentDiagnostic field %q must not be null", name)
		}
	}

	var decoded agentDiagnosticJSON
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	*d = AgentDiagnostic(decoded)
	return nil
}

func (d AgentDiagnostic) Validate() error {
	if d.SchemaVersion != AgentDiagnosticLegacySchemaVersion && d.SchemaVersion != AgentDiagnosticSchemaVersion && d.SchemaVersion != AgentDiagnosticSensitiveSchemaVersion {
		return fmt.Errorf("unsupported schemaVersion")
	}
	if d.SchemaVersion == AgentDiagnosticLegacySchemaVersion && (d.Event == AgentDiagnosticEventPiReadyStage || d.ReadyStage != nil) {
		return fmt.Errorf("schemaVersion 1 does not support ready stages")
	}
	if d.SchemaVersion == AgentDiagnosticSchemaVersion && d.Event != AgentDiagnosticEventPiReadyStage {
		return fmt.Errorf("schemaVersion 2 is reserved for ready stages")
	}
	if d.SchemaVersion == AgentDiagnosticSensitiveSchemaVersion && d.Event != AgentDiagnosticEventPiTool {
		return fmt.Errorf("schemaVersion 3 is reserved for sensitive diagnostics")
	}
	if d.Event == AgentDiagnosticEventPiTool && d.SchemaVersion != AgentDiagnosticSensitiveSchemaVersion {
		return fmt.Errorf("pi.tool requires schemaVersion 3")
	}
	if d.Sequence == 0 {
		return fmt.Errorf("sequence must be positive")
	}
	if len(d.OccurredAt) > 64 || strings.ContainsAny(d.OccurredAt, "\x00\n\r\t") {
		return fmt.Errorf("invalid occurredAt")
	}
	if _, err := time.Parse(time.RFC3339Nano, d.OccurredAt); err != nil {
		return fmt.Errorf("invalid occurredAt")
	}
	if !validAgentDiagnosticEvent(d.Event) {
		return fmt.Errorf("invalid diagnostic event")
	}
	if !validAgentDiagnosticOutcome(d.Outcome) {
		return fmt.Errorf("invalid diagnostic outcome")
	}
	if d.DurationMS != nil && (*d.DurationMS < 0 || *d.DurationMS > MaxAgentDiagnosticDurationMS) {
		return fmt.Errorf("durationMs out of range")
	}
	if d.Operation != nil && !isPiCodingAgentOperation(*d.Operation) {
		return fmt.Errorf("invalid operation")
	}
	if d.ReadyStage != nil && !validAgentDiagnosticReadyStage(*d.ReadyStage) {
		return fmt.Errorf("invalid readyStage")
	}
	if d.ErrorCategory != nil && !validAgentDiagnosticErrorCategory(*d.ErrorCategory) {
		return fmt.Errorf("invalid errorCategory")
	}
	if d.HTTPStatus != nil && (*d.HTTPStatus < 100 || *d.HTTPStatus > 599) {
		return fmt.Errorf("httpStatus out of range")
	}
	for name, field := range map[string]struct {
		value   *string
		pattern *regexp.Regexp
	}{
		"bridgeVersion":   {d.BridgeVersion, diagnosticBridgeVersionPattern},
		"nodeVersion":     {d.NodeVersion, diagnosticSemverPattern},
		"sdkVersion":      {d.SDKVersion, diagnosticSemverPattern},
		"protocolVersion": {d.ProtocolVersion, diagnosticProtocolVersionPattern},
	} {
		if field.value != nil && !field.pattern.MatchString(*field.value) {
			return fmt.Errorf("invalid %s", name)
		}
	}
	if d.ExitCode != nil && (*d.ExitCode < -1 || *d.ExitCode > 255) {
		return fmt.Errorf("exitCode out of range")
	}
	if d.StderrLines != nil && (*d.StderrLines < 0 || *d.StderrLines > 100_000) {
		return fmt.Errorf("stderrLines out of range")
	}
	for name, field := range map[string]struct {
		value *string
		max   int
	}{
		"input":       {d.Input, MaxAgentDiagnosticInputBytes},
		"output":      {d.Output, MaxAgentDiagnosticOutputBytes},
		"errorCode":   {d.ErrorCode, MaxAgentDiagnosticErrorCodeBytes},
		"errorDetail": {d.ErrorDetail, MaxAgentDiagnosticErrorBytes},
	} {
		if field.value != nil && (len(*field.value) > field.max || !utf8.ValidString(*field.value) || strings.ContainsRune(*field.value, '\x00')) {
			return fmt.Errorf("invalid %s", name)
		}
	}
	if d.NativeSessionID != nil && (*d.NativeSessionID == "" || len(*d.NativeSessionID) > MaxPiNativeIDBytes || strings.ContainsAny(*d.NativeSessionID, "\x00\n\r\t /\\")) {
		return fmt.Errorf("invalid nativeSessionId")
	}
	if d.CWD != nil && (*d.CWD == "" || len(*d.CWD) > MaxPiApprovalIndexCWDBytes || !utf8.ValidString(*d.CWD) || strings.ContainsRune(*d.CWD, '\x00') || !isCleanWirePath(*d.CWD)) {
		return fmt.Errorf("invalid cwd")
	}
	if d.Tool != nil && !validPiApprovalTool(*d.Tool) {
		return fmt.Errorf("invalid tool")
	}

	return d.validateEventShape()
}

func (d AgentDiagnostic) validateEventShape() error {
	unexpected := func(fields ...bool) bool {
		for _, set := range fields {
			if set {
				return true
			}
		}
		return false
	}
	sensitiveFields := d.NativeSessionID != nil || d.CWD != nil || d.Tool != nil || d.Input != nil || d.Output != nil || d.ErrorCode != nil || d.ErrorDetail != nil
	if d.Event != AgentDiagnosticEventPiTool && sensitiveFields {
		return fmt.Errorf("non-sensitive diagnostic contains sensitive fields")
	}

	switch d.Event {
	case AgentDiagnosticEventPiMaterialize:
		if !oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeStarted, AgentDiagnosticOutcomeCacheHit, AgentDiagnosticOutcomeSucceeded, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeCanceled) {
			return fmt.Errorf("invalid pi.materialize outcome")
		}
		if unexpected(d.ReadyStage != nil, d.Operation != nil, d.HTTPStatus != nil, d.NodeVersion != nil, d.SDKVersion != nil, d.ProtocolVersion != nil, d.ExitCode != nil, d.StderrLines != nil) {
			return fmt.Errorf("pi.materialize contains irrelevant fields")
		}
	case AgentDiagnosticEventPiProcessStart:
		if !oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeStarted, AgentDiagnosticOutcomeSucceeded, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeCanceled) {
			return fmt.Errorf("invalid pi.process_start outcome")
		}
		if unexpected(d.ReadyStage != nil, d.Operation != nil, d.HTTPStatus != nil, d.BridgeVersion != nil, d.NodeVersion != nil, d.SDKVersion != nil, d.ProtocolVersion != nil, d.ExitCode != nil, d.CacheHit != nil, d.StderrLines != nil) {
			return fmt.Errorf("pi.process_start contains irrelevant fields")
		}
	case AgentDiagnosticEventPiReady:
		if !oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeStarted, AgentDiagnosticOutcomeSucceeded, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeTimedOut, AgentDiagnosticOutcomeCanceled) {
			return fmt.Errorf("invalid pi.ready outcome")
		}
		if unexpected(d.ReadyStage != nil, d.Operation != nil, d.HTTPStatus != nil, d.ExitCode != nil, d.CacheHit != nil, d.StderrLines != nil) {
			return fmt.Errorf("pi.ready contains irrelevant fields")
		}
		if d.Outcome == AgentDiagnosticOutcomeSucceeded && (d.NodeVersion == nil || d.SDKVersion == nil || d.ProtocolVersion == nil) {
			return fmt.Errorf("successful pi.ready requires nodeVersion, sdkVersion, and protocolVersion")
		}
	case AgentDiagnosticEventPiReadyStage:
		if !oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeStarted, AgentDiagnosticOutcomeSucceeded, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeTimedOut) {
			return fmt.Errorf("invalid pi.ready_stage outcome")
		}
		if d.ReadyStage == nil {
			return fmt.Errorf("pi.ready_stage requires readyStage")
		}
		if d.Outcome == AgentDiagnosticOutcomeStarted && d.DurationMS != nil {
			return fmt.Errorf("started pi.ready_stage must not contain durationMs")
		}
		if d.Outcome != AgentDiagnosticOutcomeStarted && d.DurationMS == nil {
			return fmt.Errorf("terminal pi.ready_stage requires durationMs")
		}
		if d.Outcome == AgentDiagnosticOutcomeFailed && (d.ErrorCategory == nil || *d.ErrorCategory != AgentDiagnosticErrorFailed) {
			return fmt.Errorf("failed pi.ready_stage requires failed category")
		}
		if d.Outcome == AgentDiagnosticOutcomeTimedOut && (d.ErrorCategory == nil || *d.ErrorCategory != AgentDiagnosticErrorReadyTimeout) {
			return fmt.Errorf("timed out pi.ready_stage requires ready_timeout category")
		}
		if unexpected(d.Operation != nil, d.HTTPStatus != nil, d.BridgeVersion != nil, d.NodeVersion != nil, d.SDKVersion != nil, d.ProtocolVersion != nil, d.ExitCode != nil, d.CacheHit != nil, d.StderrLines != nil) {
			return fmt.Errorf("pi.ready_stage contains irrelevant fields")
		}
	case AgentDiagnosticEventPiProcessExit:
		if !oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeExpected, AgentDiagnosticOutcomeUnexpected) {
			return fmt.Errorf("invalid pi.process_exit outcome")
		}
		if unexpected(d.ReadyStage != nil, d.Operation != nil, d.HTTPStatus != nil, d.BridgeVersion != nil, d.NodeVersion != nil, d.SDKVersion != nil, d.ProtocolVersion != nil, d.CacheHit != nil) {
			return fmt.Errorf("pi.process_exit contains irrelevant fields")
		}
	case AgentDiagnosticEventPiOperation:
		if !oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeSucceeded, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeTimedOut, AgentDiagnosticOutcomeCanceled, AgentDiagnosticOutcomeUnavailable, AgentDiagnosticOutcomeRejected) {
			return fmt.Errorf("invalid pi.operation outcome")
		}
		if d.Operation == nil || d.HTTPStatus == nil || d.DurationMS == nil {
			return fmt.Errorf("pi.operation requires operation, httpStatus, and durationMs")
		}
		if unexpected(d.ReadyStage != nil, d.BridgeVersion != nil, d.NodeVersion != nil, d.SDKVersion != nil, d.ProtocolVersion != nil, d.ExitCode != nil, d.CacheHit != nil, d.StderrLines != nil) {
			return fmt.Errorf("pi.operation contains irrelevant fields")
		}
	case AgentDiagnosticEventPiTool:
		if !oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeSucceeded, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeTimedOut, AgentDiagnosticOutcomeCanceled, AgentDiagnosticOutcomeUnavailable, AgentDiagnosticOutcomeRejected) {
			return fmt.Errorf("invalid pi.tool outcome")
		}
		if d.NativeSessionID == nil || d.CWD == nil || d.Tool == nil || d.Input == nil || d.DurationMS == nil {
			return fmt.Errorf("pi.tool requires session, cwd, tool, input, and durationMs")
		}
		if unexpected(d.ReadyStage != nil, d.Operation != nil, d.HTTPStatus != nil, d.BridgeVersion != nil, d.NodeVersion != nil, d.SDKVersion != nil, d.ProtocolVersion != nil, d.ExitCode != nil, d.CacheHit != nil, d.StderrLines != nil) {
			return fmt.Errorf("pi.tool contains irrelevant fields")
		}
		failed := d.Outcome != AgentDiagnosticOutcomeSucceeded
		if failed != (d.ErrorCode != nil) {
			return fmt.Errorf("errorCode must be present only for unsuccessful tool outcomes")
		}
	}
	failed := oneOfDiagnosticOutcomes(d.Outcome, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeTimedOut, AgentDiagnosticOutcomeCanceled, AgentDiagnosticOutcomeUnavailable, AgentDiagnosticOutcomeRejected)
	if failed != (d.ErrorCategory != nil) {
		return fmt.Errorf("errorCategory must be present only for unsuccessful outcomes")
	}
	return nil
}

func oneOfDiagnosticOutcomes(got AgentDiagnosticOutcome, allowed ...AgentDiagnosticOutcome) bool {
	for _, outcome := range allowed {
		if got == outcome {
			return true
		}
	}
	return false
}

func validAgentDiagnosticEvent(event AgentDiagnosticEvent) bool {
	switch event {
	case AgentDiagnosticEventPiMaterialize, AgentDiagnosticEventPiProcessStart, AgentDiagnosticEventPiReady, AgentDiagnosticEventPiReadyStage, AgentDiagnosticEventPiProcessExit, AgentDiagnosticEventPiOperation, AgentDiagnosticEventPiTool:
		return true
	}
	return false
}

func validPiApprovalTool(tool string) bool {
	switch tool {
	case PiApprovalToolRead, PiApprovalToolWrite, PiApprovalToolEdit, PiApprovalToolBash:
		return true
	}
	return false
}

func validAgentDiagnosticReadyStage(stage AgentDiagnosticReadyStage) bool {
	switch stage {
	case AgentDiagnosticReadyStageSDKImport, AgentDiagnosticReadyStageSDKValidate, AgentDiagnosticReadyStageModelRuntimeCreate, AgentDiagnosticReadyStageReadyWrite:
		return true
	}
	return false
}

func validAgentDiagnosticOutcome(outcome AgentDiagnosticOutcome) bool {
	switch outcome {
	case AgentDiagnosticOutcomeStarted, AgentDiagnosticOutcomeCacheHit, AgentDiagnosticOutcomeSucceeded, AgentDiagnosticOutcomeFailed, AgentDiagnosticOutcomeTimedOut, AgentDiagnosticOutcomeCanceled, AgentDiagnosticOutcomeUnavailable, AgentDiagnosticOutcomeRejected, AgentDiagnosticOutcomeExpected, AgentDiagnosticOutcomeUnexpected:
		return true
	}
	return false
}

func validAgentDiagnosticErrorCategory(category AgentDiagnosticErrorCategory) bool {
	switch category {
	case AgentDiagnosticErrorNotConfigured, AgentDiagnosticErrorStartFailed, AgentDiagnosticErrorReadyTimeout, AgentDiagnosticErrorReadyInvalid, AgentDiagnosticErrorStartExpired, AgentDiagnosticErrorUnavailable,
		AgentDiagnosticErrorNodeNotFound, AgentDiagnosticErrorNPMNotFound, AgentDiagnosticErrorNPMInstallFailed, AgentDiagnosticErrorNPMDNS, AgentDiagnosticErrorNPMTLS, AgentDiagnosticErrorNPMAuth, AgentDiagnosticErrorPermission, AgentDiagnosticErrorPackageIntegrity, AgentDiagnosticErrorCacheIO, AgentDiagnosticErrorEmbeddedAssets, AgentDiagnosticErrorProcessStartFailed,
		AgentDiagnosticErrorRejected, AgentDiagnosticErrorTimedOut, AgentDiagnosticErrorCanceled, AgentDiagnosticErrorFailed:
		return true
	}
	return false
}

func isPiCodingAgentOperation(operation string) bool {
	switch operation {
	case PiOpProjectList, PiOpSessionList, PiOpSessionCreate, PiOpSessionGet, PiOpSessionClose, PiOpSessionDelete, PiOpSessionFork, PiOpSessionClone, PiOpSessionNameRegenerate, PiOpChatHistory, PiOpChatPrompt, PiOpChatCancel, PiOpModelList, PiOpModelSet, PiOpApprovalList, PiOpApprovalRespond, PiOpApprovalClear, PiOpApprovalHistory:
		return true
	}
	return false
}

var (
	diagnosticBridgeVersionPattern   = regexp.MustCompile(`^[0-9a-f]{16}$`)
	diagnosticSemverPattern          = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)
	diagnosticProtocolVersionPattern = regexp.MustCompile(`^pi-bridge\.v[0-9]+$`)
)
