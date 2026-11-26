package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"code-mirror/apps/agent/internal/pibridgeembed"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	piProtocolVersion                = "pi-bridge.v12"
	piTokenSpeedProtocolVersion      = "pi-bridge.v11"
	piContextUsageProtocolVersion    = "pi-bridge.v10"
	piModelInvocationProtocolVersion = "pi-bridge.v9"
	piBrokerProtocolVersion          = "pi-bridge.v8"
	piDiagnosticsProtocolVersion     = "pi-bridge.v7"
	piReadOnlyToolsProtocolVersion   = "pi-bridge.v6"
	piModelProtocolVersion           = "pi-bridge.v5"
	piLegacyChatProtocolVersion      = "pi-bridge.v4"
	piExpectedSDKVersion             = "0.84.1"
	piSDKPackage                     = "@earendil-works/pi-coding-agent"
	// piNodeVersionMajor/Minor is the minimum supported Node version for the
	// sidecar. The ready handshake rejects bridges reporting an older
	// process.version. Aligned with package.json engines (>=22.19).
	piNodeVersionMajor = 22
	piNodeVersionMinor = 19
	// piMaxLineBytes bounds the stdout scanner. It is aligned with
	// protocol.MaxSessionCatalogBodyBytes plus bounded frame overhead so a full
	// catalog result frame is not rejected as oversized.
	piMaxLineBytes   = protocol.MaxSessionCatalogBodyBytes + 64<<10
	piReadyTimeout   = 45 * time.Second
	piRequestTimeout = 30 * time.Second
	// piStopGrace bounds how long Stop waits for the child to exit naturally
	// after stdin EOF before killing it, so the sidecar's finally {disposeAll}
	// has a bounded window to run cleanup.
	piStopGrace             = 10 * time.Second
	piModelCatalogOperation = "model.catalog"
	// piSideOperationLimitsOperation reconfigures the sidecar slot pool for
	// approval.review and model.catalog. It exists from pi-bridge.v10 onward.
	piSideOperationLimitsOperation = "limits.set"
	// piLimitsApplyTimeout bounds one best-effort limits.set round trip. The
	// sidecar answers it immediately, so a short deadline keeps a busy or hung
	// sidecar from blocking runtime startup or a settings save.
	piLimitsApplyTimeout = 5 * time.Second
	// piStopTimeout bounds how long Stop waits for reap after a kill.
	piStopTimeout = 5 * time.Second
	// piHungGrace bounds how long the supervisor waits after a request is
	// cancelled/timed out for the sidecar to finish (reap) before terminating
	// it as hung. Kept short and fail-closed: a hung SDK promise that never
	// resolves must not block later requests forever.
	piHungGrace = 5 * time.Second
)

type PiErrorCategory string

const (
	PiErrNone          PiErrorCategory = ""
	PiErrNotConfigured PiErrorCategory = "not_configured"
	PiErrStartFailed   PiErrorCategory = "start_failed"
	PiErrReadyTimeout  PiErrorCategory = "ready_timeout"
	PiErrReadyInvalid  PiErrorCategory = "ready_invalid"
	PiErrStartExpired  PiErrorCategory = "start_expired"
	PiErrUnavailable   PiErrorCategory = "unavailable"
)

type PiRuntimeState string

const (
	PiStateStarting      PiRuntimeState = "starting"
	PiStateReady         PiRuntimeState = "ready"
	PiStateUnhealthy     PiRuntimeState = "unhealthy"
	PiStateStopped       PiRuntimeState = "stopped"
	PiStateNotConfigured PiRuntimeState = "not_configured"
)

type PiRuntimeCapabilities struct {
	Health                 bool   `json:"health"`
	Chat                   bool   `json:"chat"`
	Events                 bool   `json:"events"`
	Direct                 bool   `json:"direct"`
	ModelCatalog           bool   `json:"modelCatalog"`
	ModelSelection         bool   `json:"modelSelection"`
	ModelInvocation        bool   `json:"modelInvocation"`
	ReadOnlyTools          bool   `json:"readOnlyTools"`
	WorkspaceMutationTools bool   `json:"workspaceMutationTools"`
	ToolApprovals          bool   `json:"toolApprovals"`
	Projects               bool   `json:"projects"`
	SessionCatalog         bool   `json:"sessionCatalog"`
	SessionCreate          bool   `json:"sessionCreate"`
	SessionClose           bool   `json:"sessionClose"`
	MultiProject           bool   `json:"multiProject"`
	SDKPackage             string `json:"sdkPackage"`
	SDKVersion             string `json:"sdkVersion"`
	ProtocolVersion        string `json:"protocolVersion"`
}

type PiRuntimeStatus struct {
	State           PiRuntimeState         `json:"state"`
	SDKVersion      string                 `json:"sdkVersion,omitempty"`
	ProtocolVersion string                 `json:"protocolVersion,omitempty"`
	PID             int                    `json:"pid,omitempty"`
	Configured      bool                   `json:"configured"`
	Capabilities    *PiRuntimeCapabilities `json:"capabilities,omitempty"`
	ErrorCategory   PiErrorCategory        `json:"errorCategory,omitempty"`
}

type piFrame struct {
	Kind            string                             `json:"kind"`
	ID              string                             `json:"id,omitempty"`
	Version         string                             `json:"version,omitempty"`
	ProtocolVersion string                             `json:"protocolVersion,omitempty"`
	SDKVersion      string                             `json:"sdkVersion,omitempty"`
	Capabilities    *PiRuntimeCapabilities             `json:"capabilities,omitempty"`
	Operation       string                             `json:"operation,omitempty"`
	Params          json.RawMessage                    `json:"params,omitempty"`
	Ok              bool                               `json:"ok,omitempty"`
	Status          int                                `json:"status,omitempty"`
	Body            json.RawMessage                    `json:"body,omitempty"`
	Error           string                             `json:"error,omitempty"`
	Event           string                             `json:"event,omitempty"`
	ReadyStage      protocol.AgentDiagnosticReadyStage `json:"readyStage,omitempty"`
	Outcome         protocol.AgentDiagnosticOutcome    `json:"outcome,omitempty"`
	ToolRequest     *piToolRequest                     `json:"-"`
}

// piReadyCapabilities mirrors PiRuntimeCapabilities but with pointer fields so
// that the ready handshake can require exact presence AND type of every
// advertised capability: an omitted boolean (e.g. "chat") decodes to nil rather
// than silently to false, and is rejected. Strings are also pointer-checked.
type piReadyCapabilities struct {
	Health                 *bool   `json:"health"`
	Chat                   *bool   `json:"chat"`
	Events                 *bool   `json:"events"`
	Direct                 *bool   `json:"direct"`
	ModelCatalog           *bool   `json:"modelCatalog"`
	ModelSelection         *bool   `json:"modelSelection"`
	ModelInvocation        *bool   `json:"modelInvocation"`
	ReadOnlyTools          *bool   `json:"readOnlyTools"`
	WorkspaceMutationTools *bool   `json:"workspaceMutationTools"`
	ToolApprovals          *bool   `json:"toolApprovals"`
	Projects               *bool   `json:"projects"`
	SessionCatalog         *bool   `json:"sessionCatalog"`
	SessionCreate          *bool   `json:"sessionCreate"`
	SessionClose           *bool   `json:"sessionClose"`
	MultiProject           *bool   `json:"multiProject"`
	SDKPackage             *string `json:"sdkPackage"`
	SDKVersion             *string `json:"sdkVersion"`
	ProtocolVersion        *string `json:"protocolVersion"`
}

// Strict per-kind frame shapes used by decodeFrameStrict. Each is decoded with
// DisallowUnknownFields so unknown or mixed fields are rejected, and required
// fields are validated explicitly. Pointers on Ok/Status mark presence so a
// result missing ok/status is rejected even when the zero value is valid.
type piReadyFrame struct {
	Version         string               `json:"version"`
	Kind            string               `json:"kind"`
	ProtocolVersion string               `json:"protocolVersion"`
	SDKVersion      string               `json:"sdkVersion"`
	Capabilities    *piReadyCapabilities `json:"capabilities"`
}

type piResultFrame struct {
	Kind   string          `json:"kind"`
	ID     string          `json:"id"`
	Ok     *bool           `json:"ok"`
	Status *int            `json:"status"`
	Body   json.RawMessage `json:"body,omitempty"`
	Error  string          `json:"error,omitempty"`
}

type piErrorFrame struct {
	Kind  string `json:"kind"`
	ID    string `json:"id,omitempty"`
	Error string `json:"error"`
}

type piEventFrame struct {
	Kind  string          `json:"kind"`
	Event string          `json:"event"`
	Body  json.RawMessage `json:"body"`
}

type piDiagnosticFrame struct {
	Kind       string                             `json:"kind"`
	Event      string                             `json:"event"`
	ReadyStage protocol.AgentDiagnosticReadyStage `json:"readyStage"`
	Outcome    protocol.AgentDiagnosticOutcome    `json:"outcome"`
}

// decodeFrameStrict decodes a frame line with strict per-kind rules (E12):
// duplicate keys are rejected, unknown/mixed fields are rejected via
// DisallowUnknownFields, ready requires all capability keys present with exact
// values (enforced by validateReadyLocked), and result requires id, ok, status.
func decodeFrameStrict(data []byte) (piFrame, error) {
	if hasDuplicateJSONKeys(data) {
		return piFrame{}, errors.New("duplicate JSON keys in frame")
	}
	if frame, handled, err := decodeReverseToolFrame(data); handled {
		return frame, err
	}
	var kindOnly struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(data, &kindOnly); err != nil {
		return piFrame{}, fmt.Errorf("frame kind: %w", err)
	}
	switch kindOnly.Kind {
	case "ready":
		var f piReadyFrame
		if err := decodeJSONExact(&f, data); err != nil {
			return piFrame{}, fmt.Errorf("ready frame: %w", err)
		}
		caps, err := readyCapsToStrict(f.Capabilities, f.ProtocolVersion)
		if err != nil {
			return piFrame{}, fmt.Errorf("ready frame capabilities: %w", err)
		}
		return piFrame{
			Kind:            f.Kind,
			Version:         f.Version,
			ProtocolVersion: f.ProtocolVersion,
			SDKVersion:      f.SDKVersion,
			Capabilities:    caps,
		}, nil
	case "result":
		var f piResultFrame
		if err := decodeJSONExact(&f, data); err != nil {
			return piFrame{}, fmt.Errorf("result frame: %w", err)
		}
		if f.ID == "" || f.Ok == nil || f.Status == nil {
			return piFrame{}, errors.New("result frame missing id/ok/status")
		}
		return piFrame{
			Kind:   f.Kind,
			ID:     f.ID,
			Ok:     *f.Ok,
			Status: *f.Status,
			Body:   f.Body,
			Error:  f.Error,
		}, nil
	case "error":
		var f piErrorFrame
		if err := decodeJSONExact(&f, data); err != nil {
			return piFrame{}, fmt.Errorf("error frame: %w", err)
		}
		return piFrame{Kind: f.Kind, ID: f.ID, Error: f.Error}, nil
	case "event":
		var f piEventFrame
		if err := decodeJSONExact(&f, data); err != nil {
			return piFrame{}, fmt.Errorf("event frame: %w", err)
		}
		if (f.Event != "pi" && f.Event != "pi-session-status-index" && f.Event != "pi.reset") || len(f.Body) == 0 {
			return piFrame{}, errors.New("invalid event frame")
		}
		return piFrame{Kind: f.Kind, Event: f.Event, Body: f.Body}, nil
	case "diagnostic":
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(data, &fields); err != nil || expectSingleKey(fields, "kind", "event", "readyStage", "outcome") != nil {
			return piFrame{}, errors.New("invalid diagnostic frame shape")
		}
		var f piDiagnosticFrame
		if err := decodeJSONExact(&f, data); err != nil {
			return piFrame{}, fmt.Errorf("diagnostic frame: %w", err)
		}
		if f.Event != "ready_stage" || !validPiReadyStage(f.ReadyStage) {
			return piFrame{}, errors.New("invalid diagnostic frame")
		}
		switch f.Outcome {
		case protocol.AgentDiagnosticOutcomeStarted:
		case protocol.AgentDiagnosticOutcomeSucceeded, protocol.AgentDiagnosticOutcomeFailed:
		default:
			return piFrame{}, errors.New("invalid diagnostic frame outcome")
		}
		return piFrame{Kind: f.Kind, Event: f.Event, ReadyStage: f.ReadyStage, Outcome: f.Outcome}, nil
	default:
		return piFrame{}, fmt.Errorf("unknown frame kind %q", kindOnly.Kind)
	}
}

func validPiReadyStage(stage protocol.AgentDiagnosticReadyStage) bool {
	switch stage {
	case protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticReadyStageSDKValidate, protocol.AgentDiagnosticReadyStageModelRuntimeCreate, protocol.AgentDiagnosticReadyStageReadyWrite:
		return true
	}
	return false
}

type piPending struct {
	ch  chan piFrame
	gen int64
}

type piEventSubscriber struct {
	token     uint64
	sidecarID string
	// baseline 是订阅者提供的增量起点，只在订阅生命周期内保存。
	baseline piEventBaseline
	events   chan protocol.Envelope
	index    chan protocol.Envelope
	status   chan protocol.Envelope
	reset    chan struct{}
}

// piGen binds a readLoop to the exact process generation it was launched for.
// All terminal paths (handleFrame, EOF, reap) use these captured values instead
// of reading r.procGen/r.proc/r.doneCh/r.reapedCh, so a frame or reap from a
// superseded generation can never mutate the new generation's state, deliver a
// stale result, close the new doneCh, or kill the new process.
type piGen struct {
	gen  int64
	proc *exec.Cmd
	ch   *genChannels // the generation's channels + terminal result
	// reapedCloser closes the captured generation's reaped channel exactly once.
	// These channels belong to this generation and can always be closed safely.
	reapedCloser func()
}

type PiRuntime struct {
	config      Config
	logger      *zap.Logger
	diagnostics *DiagnosticEmitter
	// piNotify 是进程级的通知上报器（ADR-0099）。runtime 检测到 busy→idle
	// 跳变或新待审批时向它上报。可以为空。
	piNotify     *PiNotifyEmitter
	readyTimeout time.Duration

	// workspaceRoots are the canonical (symlink-resolved) configured roots,
	// pinned once at construction so authority is bound to resolved targets for
	// the runtime lifetime. A configured symlink retargeted after construction
	// cannot expand authority. workspaceErr records a resolution failure so
	// requests fail closed with a stable error.
	workspaceRoots     []string
	workspaceRootInfos map[string]os.FileInfo
	workspaceErr       error

	mu sync.Mutex
	// launchMu is the launch barrier: it serializes the critical section in
	// which a generation checks stopped/generation, starts the child, and either
	// installs it under r.mu or kills + reaps it. Stop crosses this barrier
	// (after setting stopped) before determining the owned process, so an
	// in-flight launch can never orphan a child that Stop doesn't know about.
	// Lock order: launchMu is always acquired before r.mu (never the reverse) to
	// avoid deadlock.
	launchMu   sync.Mutex
	procGen    int64
	state      PiRuntimeState
	errCat     PiErrorCategory
	proc       *exec.Cmd
	stdin      io.WriteCloser
	writeMu    sync.Mutex
	pending    map[string]*piPending
	caps       *PiRuntimeCapabilities
	sdkVersion string
	// gen holds the current generation's identity and its exactly-once-closable
	// done/reaped channels (heap-allocated so pointers taken at launch remain
	// stable across later generation reassignments).
	gen      *genChannels
	stopped  atomic.Bool
	startErr error

	// canceled holds request IDs whose context was cancelled/timed out while the
	// bridge was still working. The bridge is expected to emit a correlated
	// terminal frame (result/error) once the queued operation settles; when it
	// arrives we clear the ID and, once the set is empty, clear hang suspicion.
	// This is the settlement bookkeeping that lets a normal cancel avoid a
	// hung-supervisor kill: only IDs still pending settlement at grace expiry
	// are treated as a true hang. Guarded by mu.
	canceled map[string]struct{}
	// Pi events are delivered only to explicit tunnel subscriptions.
	eventSubscribers    map[string]piEventSubscriber
	eventRestoring      map[string]uint64
	nextEventSubscriber uint64
	nextEventRequest    uint64
	nextLocalRequest    uint64

	// Reverse tool requests and approval state are generation-scoped and guarded
	// by mu. Durable session rules are intentionally not generation-scoped.
	toolRequests          map[string]*piToolExecution
	sessionScopes         map[piApprovalSessionKey]piToolSessionScope
	approvals             map[string]*piPendingApproval
	approvalCursors       map[piApprovalSessionKey]*piApprovalCursorState
	approvalIndexCursor   *piApprovalCursorState
	approvalDecisions     map[string]piApprovalDecisionTombstone
	approvalDecisionOrder []string
	approvalStoreMu       sync.Mutex
	approvalStore         *PiApprovalStore
	approvalStoreOpened   bool
	approvalStoreErr      error

	// reviewer is the live Pi approval reviewer configuration. It is mutable
	// after construction (guarded by reviewerMu) because it is read for each
	// approval, so Agent settings can change it without restarting the tunnel or
	// this sidecar.
	reviewerMu sync.RWMutex
	reviewer   piApprovalReviewerSettings

	// launchFn starts the sidecar child with explicit paths. Per-instance and
	// overridable so tests inject a controllable fake (e.g. a blocking launch)
	// without global mutation.
	launchFn func(nodePath, bridgePath string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error)

	// piSupervisor fields implement the bounded fail-closed strategy for a hung
	// sidecar. When a request's context is cancelled/timed out before the
	// bridge responds, the sidecar is marked potentially-hung and a bounded
	// grace begins. If the bridge does not finish (reap) within the grace, the
	// supervisor terminates the sidecar so later requests can restart it.
	// hungGrace is the bounded supervisor grace; overridable for tests.
	hungGrace time.Duration
	// restartAfterHung is set by the hung supervisor just before it terminates a
	// hung sidecar. When that generation subsequently reaps, the runtime
	// restarts itself on the same config (unless Stop was requested) so later
	// requests work without production callers manually calling Start. It is
	// ONLY set by the hung supervisor, never by ordinary startup failures
	// (ready-timeout, early exit, malformed frame), which avoids restart loops.
	restartAfterHung atomic.Bool
	// hungSince is non-zero while a hang is suspected; cleared on reap,
	// successful delivery, or full settlement of all canceled IDs. guarded by
	// mu.
	hungSince time.Time
	// supervisorGen is bumped whenever a new hang-watch begins so a stale
	// supervisor goroutine no-ops instead of killing a recovered bridge.
	supervisorGen atomic.Int64
}

func NewPiRuntime(config Config, logger *zap.Logger) *PiRuntime {
	return NewPiRuntimeWithDiagnostics(config, logger, nil)
}

func NewPiRuntimeWithDiagnostics(config Config, logger *zap.Logger, diagnostics *DiagnosticEmitter) *PiRuntime {
	return NewPiRuntimeWithObservability(config, logger, diagnostics, nil)
}

// NewPiRuntimeWithObservability 构建 runtime，并可选绑定通知上报器（ADR-0099）。
func NewPiRuntimeWithObservability(config Config, logger *zap.Logger, diagnostics *DiagnosticEmitter, piNotify *PiNotifyEmitter) *PiRuntime {
	if logger == nil {
		logger = zap.L()
	}
	reviewerTimeoutSeconds, err := normalizePiApprovalReviewerTimeoutSeconds(config.PiApprovalReviewerTimeoutSeconds)
	if err != nil {
		// Runtime construction normally receives validated config. Keep direct
		// library/test callers fail-closed with the default rather than creating
		// a non-positive or unbounded review context.
		reviewerTimeoutSeconds = DefaultPiApprovalReviewerTimeoutSeconds
	}
	reviewerMaxConcurrent, err := normalizePiApprovalReviewerMaxConcurrent(config.PiApprovalReviewerMaxConcurrent)
	if err != nil {
		reviewerMaxConcurrent = DefaultPiApprovalReviewerMaxConcurrent
	}
	reviewerMaxQueued, err := normalizePiApprovalReviewerMaxQueued(config.PiApprovalReviewerMaxQueued)
	if err != nil {
		reviewerMaxQueued = DefaultPiApprovalReviewerMaxQueued
	}
	rt := &PiRuntime{
		config:             config,
		logger:             logger,
		diagnostics:        diagnostics,
		piNotify:           piNotify,
		readyTimeout:       piReadyTimeout,
		state:              PiStateStopped,
		pending:            make(map[string]*piPending),
		canceled:           make(map[string]struct{}),
		eventSubscribers:   make(map[string]piEventSubscriber),
		eventRestoring:     make(map[string]uint64),
		toolRequests:       make(map[string]*piToolExecution),
		sessionScopes:      make(map[piApprovalSessionKey]piToolSessionScope),
		approvals:          make(map[string]*piPendingApproval),
		approvalCursors:    make(map[piApprovalSessionKey]*piApprovalCursorState),
		approvalDecisions:  make(map[string]piApprovalDecisionTombstone),
		workspaceRootInfos: make(map[string]os.FileInfo),
		hungGrace:          piHungGrace,
		reviewer: piApprovalReviewerSettings{
			Enabled:       config.PiApprovalReviewerEnabled,
			ProviderID:    config.PiApprovalReviewerProviderID,
			ModelID:       config.PiApprovalReviewerModelID,
			Timeout:       time.Duration(reviewerTimeoutSeconds) * time.Second,
			MaxConcurrent: reviewerMaxConcurrent,
			MaxQueued:     reviewerMaxQueued,
		},
	}
	// Launch hook. Per-instance and overridable for tests.
	rt.launchFn = realLaunchProcessPaths
	// Resolve configured roots once and pin the canonical targets. A resolution
	// failure is recorded (not fatal): requests fail closed via workspaceErr.
	rootConfig := config.WorkspaceRoots
	if len(rootConfig) > 0 {
		resolved, err := PiWorkspaceRoots(rootConfig)
		if err != nil {
			rt.workspaceErr = err
			rt.logger.Warn("pi workspace roots invalid; coding-agent requests will fail closed")
		} else {
			rt.workspaceRoots = resolved
			for _, root := range resolved {
				info, statErr := os.Stat(root)
				if statErr != nil {
					rt.workspaceErr = statErr
					break
				}
				rt.workspaceRootInfos[root] = info
			}
		}
	}
	logger.Info("pi runtime configured",
		zap.Int("workspaceRootCount", len(rt.workspaceRoots)),
		zap.Bool("workspaceRootsValid", rt.workspaceErr == nil),
	)
	return rt
}

func NewPiRuntimeWithTimeout(config Config, logger *zap.Logger, readyTimeout time.Duration) *PiRuntime {
	rt := NewPiRuntime(config, logger)
	if readyTimeout > 0 {
		rt.readyTimeout = readyTimeout
	}
	return rt
}

// NewPiRuntimeWithGrace overrides the hung-supervisor grace for deterministic
// tests of cancel-settlement and restart-generation behavior.
func NewPiRuntimeWithGrace(config Config, logger *zap.Logger, grace time.Duration) *PiRuntime {
	rt := NewPiRuntime(config, logger)
	if grace > 0 {
		rt.hungGrace = grace
	}
	return rt
}

func (r *PiRuntime) emitMaterializeObservation(observation pibridgeembed.Observation) {
	outcome := protocol.AgentDiagnosticOutcome(observation.Outcome)
	bridgeVersion := observation.BridgeVersion
	diagnostic := protocol.AgentDiagnostic{
		Event:   protocol.AgentDiagnosticEventPiMaterialize,
		Outcome: outcome,
	}
	if bridgeVersion != "" {
		diagnostic.BridgeVersion = &bridgeVersion
	}
	if outcome != protocol.AgentDiagnosticOutcomeStarted {
		cacheHit := observation.CacheHit
		diagnostic.DurationMS = diagnosticDurationValue(observation.Duration)
		diagnostic.CacheHit = &cacheHit
		diagnostic.ErrorCategory = diagnosticCategory(protocol.AgentDiagnosticErrorCategory(observation.Category))
	}
	r.diagnostics.Emit(diagnostic)
}

func (r *PiRuntime) emitProcessStartTerminal(ch *genChannels, outcome protocol.AgentDiagnosticOutcome, category protocol.AgentDiagnosticErrorCategory) {
	ch.processStartOnce.Do(func() {
		r.diagnostics.Emit(protocol.AgentDiagnostic{
			Event:         protocol.AgentDiagnosticEventPiProcessStart,
			Outcome:       outcome,
			DurationMS:    diagnosticDuration(ch.startedAt),
			ErrorCategory: diagnosticCategory(category),
		})
	})
}

func (r *PiRuntime) emitReadyTerminal(ch *genChannels, outcome protocol.AgentDiagnosticOutcome, category protocol.AgentDiagnosticErrorCategory, frame *piFrame) {
	ch.readyOnce.Do(func() {
		ch.mu.Lock()
		readyStartedAt := ch.readyStartedAt
		ch.mu.Unlock()
		diagnostic := protocol.AgentDiagnostic{
			Event:         protocol.AgentDiagnosticEventPiReady,
			Outcome:       outcome,
			DurationMS:    diagnosticDuration(readyStartedAt),
			ErrorCategory: diagnosticCategory(category),
		}
		if outcome == protocol.AgentDiagnosticOutcomeSucceeded && frame != nil {
			nodeVersion := frame.Version
			sdkVersion := frame.SDKVersion
			protocolVersion := frame.ProtocolVersion
			diagnostic.NodeVersion = &nodeVersion
			diagnostic.SDKVersion = &sdkVersion
			diagnostic.ProtocolVersion = &protocolVersion
		}
		r.diagnostics.Emit(diagnostic)
	})
}

func (r *PiRuntime) emitReadyStageTimeout(ch *genChannels) {
	ch.readyStageEmitMu.Lock()
	defer ch.readyStageEmitMu.Unlock()
	stage, duration, ok := ch.timeoutReadyStage(time.Now())
	if !ok {
		return
	}
	category := protocol.AgentDiagnosticErrorReadyTimeout
	r.diagnostics.Emit(protocol.AgentDiagnostic{
		Event:         protocol.AgentDiagnosticEventPiReadyStage,
		Outcome:       protocol.AgentDiagnosticOutcomeTimedOut,
		ReadyStage:    &stage,
		DurationMS:    duration,
		ErrorCategory: &category,
	})
}

func (r *PiRuntime) emitProcessExit(ch *genChannels, expected bool, exitCode int) {
	ch.exitOnce.Do(func() {
		ch.mu.Lock()
		processStartedAt := ch.processStartedAt
		ch.mu.Unlock()
		outcome := protocol.AgentDiagnosticOutcomeUnexpected
		if expected {
			outcome = protocol.AgentDiagnosticOutcomeExpected
		}
		diagnostic := protocol.AgentDiagnostic{
			Event:      protocol.AgentDiagnosticEventPiProcessExit,
			Outcome:    outcome,
			DurationMS: diagnosticDuration(processStartedAt),
			ExitCode:   &exitCode,
		}
		if lines := int(ch.stderrLines.Load()); lines > 0 {
			diagnostic.StderrLines = &lines
		}
		r.diagnostics.Emit(diagnostic)
	})
}

// WorkspaceRoots returns the pinned, canonical workspace roots. The slice is
// shared for reads only; callers must not mutate it.
func (r *PiRuntime) WorkspaceRoots() []string {
	return r.workspaceRoots
}

// WorkspaceRootsErr records whether configured roots failed to resolve.
func (r *PiRuntime) WorkspaceRootsErr() error {
	return r.workspaceErr
}

func (r *PiRuntime) Status() PiRuntimeStatus {
	r.mu.Lock()
	defer r.mu.Unlock()
	status := PiRuntimeStatus{
		State:           r.state,
		SDKVersion:      r.sdkVersion,
		ProtocolVersion: piProtocolVersion,
		Configured:      true,
		ErrorCategory:   r.errCat,
	}
	if r.proc != nil && r.proc.Process != nil {
		status.PID = r.proc.Process.Pid
	}
	if r.caps != nil {
		status.Capabilities = r.caps
	}
	return status
}

func (r *PiRuntime) IsReady() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.state == PiStateReady
}

// Start launches the sidecar and blocks until ready, failed, or context cancel.
// Single-use: returns an error if called after Stop.
func (r *PiRuntime) Start(ctx context.Context) error {
	doneCh, gen, ch, err := r.startAsync(ctx)
	if err != nil {
		return err
	}
	select {
	case <-doneCh:
		// Read ONLY this generation's terminal result — never the global
		// r.state/r.startErr, so a failed gen1 can never observe gen2's ready.
		state, gerr := ch.result()
		if state == PiStateNotConfigured {
			return nil
		}
		if gerr != nil {
			return gerr
		}
		if state != PiStateReady {
			return fmt.Errorf("pi sidecar failed during startup: %s", state)
		}
		return nil
	case <-ctx.Done():
		// Terminate exactly the generation we started, never a newer one.
		r.cancelStartup(gen, ch)
		return fmt.Errorf("pi startup canceled: %w", ctx.Err())
	}
}

// genChannels holds the per-generation done/reaped channels and the generation's
// terminal result. Captured channels belong to their generation and can always be
// closed safely (they can never close a newer generation's different channels); the
// sync.Once guarantees no double-close panic. The terminal result (state + error)
// is set exactly once before doneCh closes, so Start can read ONLY this
// generation's result after its doneCh closes — never the global r.state/r.startErr
// of a replacement generation.
type genChannels struct {
	reapedOnce          sync.Once
	resultOnce          sync.Once
	processStartOnce    sync.Once
	readyOnce           sync.Once
	exitOnce            sync.Once
	expectedExit        atomic.Bool
	stderrLines         atomic.Int64
	doneCh              chan struct{}
	reapedCh            chan struct{}
	stderrDone          chan struct{}
	startedAt           time.Time
	processStartedAt    time.Time
	readyStartedAt      time.Time
	mu                  sync.Mutex
	state               PiRuntimeState
	err                 error
	readyStageIndex     int
	readyStageActive    bool
	readyStageFailed    bool
	readyStageSeen      bool
	readyStage          protocol.AgentDiagnosticReadyStage
	readyStageStartedAt time.Time
	readyStageEmitMu    sync.Mutex
}

var piReadyStageOrder = [...]protocol.AgentDiagnosticReadyStage{
	protocol.AgentDiagnosticReadyStageSDKImport,
	protocol.AgentDiagnosticReadyStageSDKValidate,
	protocol.AgentDiagnosticReadyStageModelRuntimeCreate,
	protocol.AgentDiagnosticReadyStageReadyWrite,
}

func (c *genChannels) closeReaped() {
	c.reapedOnce.Do(func() { close(c.reapedCh) })
}

func (c *genChannels) markProcessStarted() {
	startedAt := time.Now()
	c.mu.Lock()
	c.processStartedAt = startedAt
	c.readyStartedAt = startedAt
	c.mu.Unlock()
}

func (c *genChannels) acceptReadyStage(stage protocol.AgentDiagnosticReadyStage, outcome protocol.AgentDiagnosticOutcome, now time.Time) (*int64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.readyStageFailed || c.readyStageIndex >= len(piReadyStageOrder) || stage != piReadyStageOrder[c.readyStageIndex] {
		return nil, false
	}
	c.readyStageSeen = true
	if outcome == protocol.AgentDiagnosticOutcomeStarted {
		if c.readyStageActive {
			return nil, false
		}
		c.readyStageActive = true
		c.readyStage = stage
		c.readyStageStartedAt = now
		return nil, true
	}
	if !c.readyStageActive || c.readyStage != stage {
		return nil, false
	}
	duration := diagnosticDurationValue(now.Sub(c.readyStageStartedAt))
	c.readyStageActive = false
	if outcome == protocol.AgentDiagnosticOutcomeFailed {
		c.readyStageFailed = true
	} else {
		c.readyStageIndex++
	}
	return duration, true
}

func (c *genChannels) timeoutReadyStage(now time.Time) (protocol.AgentDiagnosticReadyStage, *int64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.readyStageActive {
		return "", nil, false
	}
	stage := c.readyStage
	duration := diagnosticDurationValue(now.Sub(c.readyStageStartedAt))
	c.readyStageActive = false
	c.readyStageFailed = true
	return stage, duration, true
}

func (c *genChannels) readyFrameAllowed(protocolVersion string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.readyStageSeen {
		return true
	}
	return (protocolVersion == piProtocolVersion || protocolVersion == piTokenSpeedProtocolVersion || protocolVersion == piContextUsageProtocolVersion || protocolVersion == piModelInvocationProtocolVersion || protocolVersion == piBrokerProtocolVersion || protocolVersion == piDiagnosticsProtocolVersion) && c.readyStageActive && c.readyStage == protocol.AgentDiagnosticReadyStageReadyWrite
}

// finish sets the generation's terminal result exactly once and closes doneCh.
// The first call wins; later calls (e.g. post-ready failures) are ignored so a
// finished Ready result is never overwritten. Closing doneCh after storing the
// result establishes happens-before for result() readers.
func (c *genChannels) finish(state PiRuntimeState, err error) {
	c.resultOnce.Do(func() {
		c.mu.Lock()
		c.state = state
		c.err = err
		c.mu.Unlock()
		close(c.doneCh)
	})
}

// result returns the generation's terminal state and error. Safe to call after
// doneCh closes; if finish has not yet been called, returns zero values.
func (c *genChannels) result() (PiRuntimeState, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state, c.err
}

// StartAsync launches the sidecar and returns immediately. The done channel
// closes on ready, failure, or ready-timeout. Single-use after Stop.
//
// Bundle resolution (~239 MB extraction) and child exec are heavy and run in a
// generation-scoped goroutine OUTSIDE the mutex. StartAsync itself only does
// state/generation/channel setup under lock and returns the captured doneCh, so
// it never blocks callers (or the DesktopApp mutex) on extraction or exec.
func (r *PiRuntime) StartAsync(ctx context.Context) (<-chan struct{}, error) {
	doneCh, _, _, err := r.startAsync(ctx)
	return doneCh, err
}

// startAsync is the internal implementation that also returns the generation and
// its genChannels, so callers (Start) can terminate exactly the generation they
// started and read only that generation's terminal result. The captured
// doneCh/reapedCh belong to that generation and are closed exactly once via
// genChannels.
func (r *PiRuntime) startAsync(ctx context.Context) (doneCh <-chan struct{}, gen int64, ch *genChannels, err error) {
	startedAt := time.Now()
	r.mu.Lock()
	if r.stopped.Load() {
		r.mu.Unlock()
		return nil, 0, nil, errors.New("pi runtime has been stopped and cannot be restarted")
	}
	if r.state == PiStateReady || r.state == PiStateStarting {
		doneCh = r.gen.doneCh
		r.mu.Unlock()
		return doneCh, r.procGen, r.gen, nil
	}
	r.setStateLocked(PiStateStarting, PiErrNone)
	r.procGen++
	gen = r.procGen
	// A new process generation starts: reset per-generation hang/cancel
	// bookkeeping so stale canceled IDs from a killed sidecar can't affect the
	// new one. Reset the global startErr/caps/version so a fresh generation
	// cannot inherit a previous generation's error or ready state.
	r.startErr = nil
	r.caps = nil
	r.sdkVersion = ""
	r.canceled = make(map[string]struct{})
	r.hungSince = time.Time{}
	r.supervisorGen.Add(1)
	ch = &genChannels{doneCh: make(chan struct{}), reapedCh: make(chan struct{}), stderrDone: make(chan struct{}), startedAt: startedAt}
	r.gen = ch
	doneCh = ch.doneCh
	r.mu.Unlock()

	r.diagnostics.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiProcessStart, Outcome: protocol.AgentDiagnosticOutcomeStarted})
	go r.startGen(ctx, gen, ch)
	return doneCh, gen, ch, nil
}

// startGen resolves the runtime paths and launches the child OUTSIDE the mutex,
// then installs the process under lock only if this generation is still current.
// Discovery and child exec can take longer than the ready timeout, so the ready
// timer only starts after the process is installed (it measures the child ready
// handshake, not discovery).
//
// The stopped/generation check, cmd.Start(), and the install-or-reap decision
// happen under the launch barrier (r.launchMu) so Stop — which crosses that
// barrier after setting stopped — can never observe a half-born child. A child
// killed after supersession is Wait-reaped exactly once before the barrier is
// released. Lock order: launchMu is acquired before r.mu, never the reverse, so
// no lock is held while waiting on the barrier. procGen/state are read only
// under r.mu (never unsynchronized) inside the barrier.
func (r *PiRuntime) startGen(ctx context.Context, gen int64, ch *genChannels) {
	var nodePath, bridgePath string
	if r.config.PiNodePath != "" && r.config.PiBridgePath != "" {
		nodePath, bridgePath = r.config.PiNodePath, r.config.PiBridgePath
	} else {
		startCategory := protocol.AgentDiagnosticErrorNotConfigured
		paths, err := discoverPiRuntime(ctx, func(observation pibridgeembed.Observation) {
			r.emitMaterializeObservation(observation)
			if observation.Category != "" {
				startCategory = protocol.AgentDiagnosticErrorCategory(observation.Category)
			}
		})
		if err != nil {
			if errors.Is(err, errPiNodeNotFound) {
				startCategory = protocol.AgentDiagnosticErrorNodeNotFound
			}
			r.abortGen(gen, ch, PiErrNotConfigured, startCategory, err)
			return
		}
		nodePath, bridgePath = paths.node, paths.bridge
	}

	// Re-check cancel/state after the (possibly long) resolver returns: a cancel
	// during resolution must prevent launch and settle the generation. We read
	// procGen/state under r.mu (never unsynchronized) and, since no child has
	// been started yet, it is safe to close both channels here.
	if ctx.Err() != nil {
		r.abortGen(gen, ch, PiErrStartExpired, protocol.AgentDiagnosticErrorCanceled, ctx.Err())
		return
	}
	r.mu.Lock()
	if r.procGen != gen || r.stopped.Load() || r.state != PiStateStarting {
		r.mu.Unlock()
		r.abortGen(gen, ch, PiErrStartExpired, protocol.AgentDiagnosticErrorStartExpired, errors.New("superseded during resolution"))
		return
	}
	r.mu.Unlock()

	// Launch barrier critical section: the stopped/generation check, cmd.Start(),
	// and the install-or-reap decision are atomic w.r.t. Stop, which crosses this
	// barrier after setting stopped. This closes the window where a child could
	// be started but not yet installed, which would otherwise orphan it.
	// launchAndInstall installs stdin and process paths exactly once under r.mu.
	r.launchMu.Lock()
	proc, stdout, stderr, ok := r.launchAndInstall(gen, nodePath, bridgePath, ch)
	if ok {
		r.emitProcessStartTerminal(ch, protocol.AgentDiagnosticOutcomeSucceeded, "")
		r.diagnostics.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiReady, Outcome: protocol.AgentDiagnosticOutcomeStarted})
	}
	r.launchMu.Unlock()
	if !ok {
		return // superseded or launch-failed: channels already settled
	}

	pgen := piGen{gen: gen, proc: proc, ch: ch, reapedCloser: ch.closeReaped}
	go r.readLoop(stdout, pgen)
	go r.discardStderr(stderr, ch)
	go r.waitLoop(pgen)
	r.runStartupTimer(gen, ch)
	r.runStartupCancelGuard(gen, ctx, ch)
}

// launchAndInstall performs the launch-barrier critical section: it checks
// stopped/generation/state under r.mu, starts the child OUTSIDE r.mu (never hold
// r.mu across cmd.Start), and either installs it under r.mu or kills + reaps it.
// The caller holds r.launchMu throughout to preserve the Stop barrier. On any
// supersession it settles the generation's channels. Returns ok=true only when
// the child was installed.
func (r *PiRuntime) launchAndInstall(gen int64, nodePath, bridgePath string, ch *genChannels) (proc *exec.Cmd, stdout io.ReadCloser, stderr io.ReadCloser, ok bool) {
	// Prelaunch check under r.mu.
	r.mu.Lock()
	if r.procGen != gen || r.state != PiStateStarting || r.stopped.Load() {
		r.mu.Unlock()
		r.abortGen(gen, ch, PiErrStartExpired, protocol.AgentDiagnosticErrorStartExpired, errors.New("superseded before launch"))
		return nil, nil, nil, false
	}
	r.mu.Unlock()

	// Start the child OUTSIDE r.mu (cmd.Start can block on process spawn).
	proc, stdin, stdout, stderr, err := r.launchFn(nodePath, bridgePath)
	if err != nil {
		r.abortGen(gen, ch, PiErrStartFailed, protocol.AgentDiagnosticErrorProcessStartFailed, err)
		return nil, nil, nil, false
	}
	ch.markProcessStarted()

	// Postlaunch check + install under r.mu. Cancellation may have mutated state
	// while launchFn was blocked; reject and reap if no longer current. stdin is
	// installed exactly once here under r.mu.
	r.mu.Lock()
	if r.procGen != gen || r.state != PiStateStarting || r.stopped.Load() {
		r.mu.Unlock()
		ch.expectedExit.Store(true)
		r.killProcess(proc)
		if stdin != nil {
			_ = stdin.Close()
		}
		_ = proc.Wait() // synchronous reap of the orphan; owned by this generation
		if stdout != nil {
			_ = stdout.Close()
		}
		if stderr != nil {
			_ = stderr.Close()
		}
		r.abortGen(gen, ch, PiErrStartExpired, protocol.AgentDiagnosticErrorStartExpired, errors.New("superseded after launch"))
		exitCode := -1
		if proc.ProcessState != nil {
			exitCode = proc.ProcessState.ExitCode()
			if exitCode < -1 || exitCode > 255 {
				exitCode = -1
			}
		}
		r.emitProcessExit(ch, true, exitCode)
		return nil, nil, nil, false
	}
	r.proc = proc
	r.stdin = stdin
	r.mu.Unlock()
	return proc, stdout, stderr, true
}

// abortGen records a startup failure: under a single r.mu acquisition it
// updates the current starting generation's state (only if gen is still current
// and starting) AND closes both captured channels exactly once. This atomicity
// prevents retry from advancing procGen between state exposure and channel
// closure. If the generation is already stale, its captured channels are still
// closed (they belong to that generation) but current state is never mutated.
func (r *PiRuntime) abortGen(gen int64, ch *genChannels, cat PiErrorCategory, diagnosticCat protocol.AgentDiagnosticErrorCategory, err error) {
	// Mirror to global state first (under r.mu) for the current generation so
	// Status() reflects it; then set the generation's terminal result, which
	// closes doneCh. Updating global state before the close establishes
	// happens-before: any observer of the closed doneCh sees the updated state.
	r.mu.Lock()
	if r.procGen == gen && r.state == PiStateStarting {
		r.startErr = err
		r.setStateLocked(PiStateUnhealthy, cat)
	}
	r.mu.Unlock()
	// Set the generation's terminal result exactly once (first winner), which
	// closes doneCh. Post-ready failures cannot overwrite a finished Ready.
	ch.finish(PiStateUnhealthy, err)
	ch.closeReaped()
	outcome := protocol.AgentDiagnosticOutcomeFailed
	if diagnosticCat == protocol.AgentDiagnosticErrorCanceled {
		outcome = protocol.AgentDiagnosticOutcomeCanceled
	}
	r.emitProcessStartTerminal(ch, outcome, diagnosticCat)
}

func (r *PiRuntime) runStartupCancelGuard(gen int64, ctx context.Context, ch *genChannels) {
	go func() {
		select {
		case <-ctx.Done():
			select {
			case <-ch.doneCh:
				return
			default:
			}
			r.cancelStartup(gen, ch)
		case <-ch.doneCh:
		}
	}()
}

func (r *PiRuntime) cancelStartup(gen int64, ch *genChannels) {
	r.emitReadyTerminal(ch, protocol.AgentDiagnosticOutcomeCanceled, protocol.AgentDiagnosticErrorCanceled, nil)
	r.terminateGen(gen)
}

// runStartupTimer bounds how long startup may take before the ready frame
// arrives. Generation-scoped: a timer belonging to a superseded generation
// must not mark the new child unhealthy or kill it.
func (r *PiRuntime) runStartupTimer(gen int64, ch *genChannels) {
	timer := time.NewTimer(r.readyTimeout)
	go func() {
		select {
		case <-ch.doneCh:
			timer.Stop()
		case <-timer.C:
			timeoutErr := errors.New("pi sidecar ready timeout")
			r.mu.Lock()
			if r.procGen == gen && r.state == PiStateStarting {
				r.startErr = timeoutErr
				r.setStateLocked(PiStateUnhealthy, PiErrReadyTimeout)
				proc := r.proc
				ch.expectedExit.Store(true)
				r.mu.Unlock()
				ch.finish(PiStateUnhealthy, timeoutErr)
				r.emitReadyStageTimeout(ch)
				r.emitReadyTerminal(ch, protocol.AgentDiagnosticOutcomeTimedOut, protocol.AgentDiagnosticErrorReadyTimeout, nil)
				r.killProcess(proc)
				return
			}
			r.mu.Unlock()
		}
	}()
}

// terminateGen terminates the child only if gen is still the current process
// generation. A cancel/timeout belonging to a superseded generation never
// touches the new child.
func (r *PiRuntime) terminateGen(gen int64) {
	r.mu.Lock()
	if r.procGen != gen {
		r.mu.Unlock()
		return
	}
	proc := r.proc
	if proc != nil && r.gen != nil {
		r.gen.expectedExit.Store(true)
	}
	r.failPendingLocked("pi terminated")
	r.mu.Unlock()
	r.killProcess(proc)
}

// realLaunchProcessPaths starts the sidecar child with explicit paths. It is
// the default implementation used by PiRuntime.launchFn.
func realLaunchProcessPaths(nodePath, bridgePath string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
	// Process lifetime is owned by PiRuntime, not a context. exec.Command
	// (not exec.CommandContext) so startup cancellation is handled explicitly
	// by runStartupCancelGuard rather than tying the long-lived child to the
	// short-lived startup context.
	//
	// Paths are passed explicitly (not read from r) so this runs outside the
	// mutex during startup.
	cmd := exec.Command(nodePath, bridgePath)
	cmd.Env = piChildEnv()
	cmd.WaitDelay = piStopTimeout
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("pi stdout pipe: %w", err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = stdout.Close()
		return nil, nil, nil, nil, fmt.Errorf("pi stdin pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdout.Close()
		_ = stdin.Close()
		return nil, nil, nil, nil, fmt.Errorf("pi stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		_ = stdin.Close()
		return nil, nil, nil, nil, fmt.Errorf("pi start: %w", err)
	}
	return cmd, stdin, stdout, stderr, nil
}

func piChildEnv() []string {
	env := os.Environ()
	filtered := make([]string, 0, len(env)+1)
	for _, e := range env {
		if strings.HasPrefix(e, "PI_OFFLINE=") {
			continue
		}
		filtered = append(filtered, e)
	}
	filtered = append(filtered, "PI_OFFLINE=1")
	return filtered
}

func (r *PiRuntime) readLoop(stdout io.ReadCloser, pgen piGen) {
	defer stdout.Close()
	scanner := bufio.NewScanner(stdout)
	buf := make([]byte, 0, 4096)
	scanner.Buffer(buf, piMaxLineBytes)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		r.handleFrame(line, pgen)
	}
	// readLoop is bound to pgen: the generation, process, and channels captured
	// under lock at launch. We never read r.procGen/r.proc/r.doneCh here, so a
	// reap or EOF from a superseded generation can never touch the new
	// generation's state or channels.
	if err := scanner.Err(); err != nil {
		// Scanner error (e.g. a line exceeded piMaxLineBytes) means the child's
		// output is unusable. Fail all pending, mark unhealthy, and kill/reap the
		// child so the process does not wedge (E11).
		r.logger.Warn("pi stdout read error")
		r.mu.Lock()
		startupFailure := false
		if r.procGen == pgen.gen {
			r.failPendingLocked("pi stdout read error")
			if r.state == PiStateReady {
				r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
			} else if r.state == PiStateStarting && r.startErr == nil {
				r.startErr = err
				r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
				startupFailure = true
			}
		}
		r.mu.Unlock()
		// Finish the generation's terminal result (unhealthy). If the generation
		// already finished (e.g. ready then scanner error), finish is a no-op
		// (resultOnce). If already Ready, calling finish(Unhealthy,...) is safe
		// because Ready already won.
		pgen.ch.finish(PiStateUnhealthy, err)
		if startupFailure {
			r.emitReadyTerminal(pgen.ch, protocol.AgentDiagnosticOutcomeFailed, protocol.AgentDiagnosticErrorReadyInvalid, nil)
		}
		// pgen.proc is the captured process for this generation; a scanner error
		// means this generation's output stream is corrupt, so kill it
		// unconditionally. It is never the replacement generation's process (a new
		// generation gets a fresh *exec.Cmd), so killing pgen.proc never touches
		// the successor generation. Removing the r.procGen == pgen.gen check
		// eliminates the unsynchronized read of r.procGen after unlock.
		pgen.ch.expectedExit.Store(true)
		r.killProcess(pgen.proc)
		return
	}
	r.mu.Lock()
	var startupErr error
	if r.procGen == pgen.gen {
		if r.state == PiStateReady {
			r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
		} else if r.state == PiStateStarting {
			if r.startErr == nil {
				r.startErr = errors.New("pi stdout closed during startup")
			}
			startupErr = r.startErr
			r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
		}
	}
	r.mu.Unlock()
	if startupErr != nil {
		// Finish the generation's terminal result (unhealthy). EOF during
		// startup: capture the exact startup error.
		pgen.ch.finish(PiStateUnhealthy, startupErr)
		r.emitReadyTerminal(pgen.ch, protocol.AgentDiagnosticOutcomeFailed, protocol.AgentDiagnosticErrorStartExpired, nil)
	}
}

// bridgeDiagStderrPrefix 标记 bridge 的结构化诊断行。Agent 把它们转发到自身日志，
// 其余 stderr 仍然丢弃，避免把第三方输出写进日志。
const (
	bridgeDiagStderrPrefix = "cmdiag "
	bridgeDiagMaxBytes     = 1024
	bridgeDiagForwardLimit = 5000
)

func (r *PiRuntime) discardStderr(stderr io.ReadCloser, ch *genChannels) {
	defer stderr.Close()
	defer close(ch.stderrDone)
	scanner := bufio.NewScanner(stderr)
	var count int
	forwarded := 0
	for scanner.Scan() {
		if count < 100_000 {
			count++
			ch.stderrLines.Store(int64(count))
		}
		if forwarded >= bridgeDiagForwardLimit {
			continue
		}
		line := scanner.Text()
		if len(line) > bridgeDiagMaxBytes || !strings.HasPrefix(line, bridgeDiagStderrPrefix) {
			continue
		}
		forwarded++
		r.logger.Info("pi bridge diagnostic", zap.String("detail", line[len(bridgeDiagStderrPrefix):]))
	}
	if count > 0 {
		r.logger.Debug("pi stderr discarded", zap.Int("lines", count), zap.Int("forwarded", forwarded))
	}
}

func (r *PiRuntime) handleFrame(data []byte, pgen piGen) {
	// Strict outer-frame decode (E12): rejects duplicate keys, unknown/mixed
	// fields, and per-kind missing required fields.
	frame, err := decodeFrameStrict(data)
	if err != nil {
		r.handleMalformedFrame(pgen)
		return
	}
	switch frame.Kind {
	case "ready":
		r.handleReady(frame, pgen)
	case "result", "error":
		r.deliverPending(frame.ID, frame, pgen.gen)
	case "event":
		r.broadcastEvent(frame, pgen.gen)
	case "diagnostic":
		r.handleReadyStageDiagnostic(frame, pgen)
	case "tool_request":
		r.handleToolRequest(*frame.ToolRequest, pgen)
	case "tool_cancel":
		r.handleToolCancel(frame.ID, pgen.gen)
	default:
		r.logger.Warn("pi unknown frame kind", zap.String("kind", frame.Kind))
	}
}

func (r *PiRuntime) handleMalformedFrame(pgen piGen) {
	// Decoder errors may contain attacker-controlled field names. Keep the local
	// log stable and never include the error or raw frame.
	r.logger.Warn("pi malformed frame")
	r.mu.Lock()
	if r.procGen != pgen.gen {
		r.mu.Unlock()
		return
	}
	if r.state == PiStateStarting {
		r.terminateStartupLocked(pgen.ch, errors.New("pi malformed frame during startup"), PiErrReadyInvalid)
		r.mu.Unlock()
		r.emitReadyTerminal(pgen.ch, protocol.AgentDiagnosticOutcomeFailed, protocol.AgentDiagnosticErrorReadyInvalid, nil)
		return
	}
	if r.state == PiStateReady {
		r.failPendingLocked("pi malformed frame")
		r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
		pgen.ch.expectedExit.Store(true)
		r.mu.Unlock()
		r.killProcess(pgen.proc)
		return
	}
	r.mu.Unlock()
}

func (r *PiRuntime) handleReadyStageDiagnostic(frame piFrame, pgen piGen) {
	pgen.ch.readyStageEmitMu.Lock()
	defer pgen.ch.readyStageEmitMu.Unlock()
	r.mu.Lock()
	state := r.state
	current := r.procGen == pgen.gen && (state == PiStateStarting || state == PiStateReady)
	if !current {
		r.mu.Unlock()
		return
	}
	if state == PiStateReady && (frame.ReadyStage != protocol.AgentDiagnosticReadyStageReadyWrite || frame.Outcome != protocol.AgentDiagnosticOutcomeSucceeded) {
		r.mu.Unlock()
		r.handleMalformedFrame(pgen)
		return
	}
	if state == PiStateStarting && frame.ReadyStage == protocol.AgentDiagnosticReadyStageReadyWrite && frame.Outcome == protocol.AgentDiagnosticOutcomeSucceeded {
		r.mu.Unlock()
		r.handleMalformedFrame(pgen)
		return
	}
	duration, accepted := pgen.ch.acceptReadyStage(frame.ReadyStage, frame.Outcome, time.Now())
	if !accepted {
		r.mu.Unlock()
		r.handleMalformedFrame(pgen)
		return
	}
	r.mu.Unlock()
	var category *protocol.AgentDiagnosticErrorCategory
	if frame.Outcome == protocol.AgentDiagnosticOutcomeFailed {
		failed := protocol.AgentDiagnosticErrorFailed
		category = &failed
	}
	stage := frame.ReadyStage
	r.diagnostics.Emit(protocol.AgentDiagnostic{
		Event:         protocol.AgentDiagnosticEventPiReadyStage,
		Outcome:       frame.Outcome,
		ReadyStage:    &stage,
		DurationMS:    duration,
		ErrorCategory: category,
	})
}

func (r *PiRuntime) handleReady(frame piFrame, pgen piGen) {
	r.mu.Lock()
	// Generation-scoped: a ready frame from a superseded generation must not
	// overwrite the new generation's caps/sdkVersion or close its doneCh.
	if r.procGen != pgen.gen {
		r.mu.Unlock()
		return
	}
	if r.state != PiStateStarting {
		r.mu.Unlock()
		return
	}
	if !pgen.ch.readyFrameAllowed(frame.ProtocolVersion) || !r.validateReadyLocked(frame) {
		r.terminateStartupLocked(pgen.ch, errors.New("pi ready frame invalid"), PiErrReadyInvalid)
		r.mu.Unlock()
		r.emitReadyTerminal(pgen.ch, protocol.AgentDiagnosticOutcomeFailed, protocol.AgentDiagnosticErrorReadyInvalid, nil)
		return
	}
	r.caps = frame.Capabilities
	r.sdkVersion = frame.SDKVersion
	r.startErr = nil
	r.setStateLocked(PiStateReady, PiErrNone)
	// Set the generation's terminal result (ready) exactly once and close doneCh.
	// A superseded generation's ready frame is ignored above (procGen check), so
	// it can never overwrite the new generation's result.
	pgen.ch.finish(PiStateReady, nil)
	r.logger.Info("pi sidecar ready", zap.String("sdkVersion", frame.SDKVersion))
	clear(r.eventRestoring)
	for subscriptionID, subscriber := range r.eventSubscribers {
		r.eventRestoring[subscriptionID] = subscriber.token
		go r.restoreSidecarEventSubscription(pgen.gen, subscriptionID, subscriber)
	}
	r.mu.Unlock()
	r.emitReadyTerminal(pgen.ch, protocol.AgentDiagnosticOutcomeSucceeded, "", &frame)
	// Apply the Agent-configured side-operation limits to this generation. The
	// call must not run on the read loop: writeRequest waits for a response that
	// this loop delivers.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), piLimitsApplyTimeout)
		defer cancel()
		if err := r.applySideOperationLimits(ctx); err != nil {
			r.logger.Warn("pi side operation limits apply failed", zap.Error(err))
		}
	}()
}

func (r *PiRuntime) broadcastEvent(frame piFrame, gen int64) {
	var eventEnvelope protocol.Envelope
	statusIndex := false
	resetEvent := false
	switch frame.Event {
	case "pi":
		var event protocol.PiChatEvent
		if err := decodeJSONExact(&event, frame.Body); err != nil || event.Validate() != nil || len(frame.Body) > protocol.MaxPiEventBytes {
			r.logger.Warn("pi event rejected")
			return
		}
		eventEnvelope = protocol.Envelope{Event: "pi", ProjectPath: event.Cwd, Body: frame.Body}
		// 状态跳变检测（ADR-0099）：busy→idle 生成一条完成通知事件。
		if r.piNotify != nil && event.Cwd != "" {
			r.piNotify.ObserveChatStatus(event.Cwd, event.SessionID, event.Status, event.Epoch, event.Sequence)
		}
	case "pi-session-status-index":
		var event protocol.PiSessionStatusIndexEvent
		if err := decodeJSONExact(&event, frame.Body); err != nil || event.Validate() != nil || len(frame.Body) > protocol.MaxPiStatusIndexBytes {
			r.logger.Warn("pi session status index rejected")
			r.signalPiEventResetForGeneration(gen)
			return
		}
		eventEnvelope = protocol.Envelope{Event: "pi-session-status-index", Body: frame.Body}
		statusIndex = true
	case "pi.reset":
		var body map[string]json.RawMessage
		if err := decodeJSONExact(&body, frame.Body); err != nil || body == nil || len(body) != 0 {
			r.logger.Warn("pi reset event rejected")
			return
		}
		eventEnvelope = protocol.Envelope{Event: "pi.reset"}
		resetEvent = true
		// runtime 重启后状态跟踪不可信（ADR-0099）。
		if r.piNotify != nil {
			r.piNotify.ResetChatStatus()
		}
	default:
		r.logger.Warn("pi event rejected")
		return
	}
	r.mu.Lock()
	if r.procGen != gen || r.state != PiStateReady {
		r.mu.Unlock()
		return
	}
	subscribers := r.piEventSubscribersLocked()
	r.mu.Unlock()
	if resetEvent {
		signalPiEventReset(subscribers)
		return
	}
	for _, subscriber := range subscribers {
		if statusIndex {
			enqueueLatestPiStatus(subscriber, eventEnvelope)
			continue
		}
		select {
		case subscriber.events <- eventEnvelope:
		default:
			// Keep the newest frame. The resulting sequence gap tells the Web
			// client to repair from an authoritative history snapshot.
			select {
			case <-subscriber.events:
			default:
			}
			select {
			case subscriber.events <- eventEnvelope:
			default:
			}
		}
	}
}

func (r *PiRuntime) signalPiEventResetForGeneration(gen int64) {
	r.mu.Lock()
	if r.procGen != gen || r.state != PiStateReady {
		r.mu.Unlock()
		return
	}
	subscribers := r.piEventSubscribersLocked()
	r.mu.Unlock()
	signalPiEventReset(subscribers)
}

func (r *PiRuntime) piEventSubscribersLocked() []piEventSubscriber {
	subscribers := make([]piEventSubscriber, 0, len(r.eventSubscribers))
	for _, subscriber := range r.eventSubscribers {
		subscribers = append(subscribers, subscriber)
	}
	return subscribers
}

func signalPiEventReset(subscribers []piEventSubscriber) {
	for _, subscriber := range subscribers {
		select {
		case subscriber.reset <- struct{}{}:
		default:
		}
	}
}

// readyCapsToStrict converts decoded ready capabilities into the concrete
// PiRuntimeCapabilities, requiring exact presence (non-nil) of every field and
// exact type. A nil pointer means the field was omitted or null; a non-bool
// value is rejected by the JSON decoder before we get here. This is what makes
// an omitted "chat":false fail the handshake rather than pass as the zero
// value.
func readyCapsToStrict(rc *piReadyCapabilities, protocolVersion string) (*PiRuntimeCapabilities, error) {
	if rc == nil {
		return nil, errors.New("capabilities missing")
	}
	b := func(name string, v *bool) (bool, error) {
		if v == nil {
			return false, fmt.Errorf("capability %s missing or null", name)
		}
		return *v, nil
	}
	s := func(name string, v *string) (string, error) {
		if v == nil {
			return "", fmt.Errorf("capability %s missing or null", name)
		}
		return *v, nil
	}
	health, err := b("health", rc.Health)
	if err != nil {
		return nil, err
	}
	chat, err := b("chat", rc.Chat)
	if err != nil {
		return nil, err
	}
	events, err := b("events", rc.Events)
	if err != nil {
		return nil, err
	}
	direct, err := b("direct", rc.Direct)
	if err != nil {
		return nil, err
	}
	modelCatalog := false
	modelSelection := false
	if protocolVersion == piProtocolVersion || protocolVersion == piTokenSpeedProtocolVersion || protocolVersion == piContextUsageProtocolVersion || protocolVersion == piModelInvocationProtocolVersion || protocolVersion == piBrokerProtocolVersion || protocolVersion == piDiagnosticsProtocolVersion || protocolVersion == piReadOnlyToolsProtocolVersion || protocolVersion == piModelProtocolVersion {
		modelCatalog, err = b("modelCatalog", rc.ModelCatalog)
		if err != nil {
			return nil, err
		}
		modelSelection, err = b("modelSelection", rc.ModelSelection)
		if err != nil {
			return nil, err
		}
	} else if protocolVersion != piLegacyChatProtocolVersion {
		return nil, fmt.Errorf("unsupported protocol version")
	} else {
		if rc.ModelCatalog != nil {
			modelCatalog = *rc.ModelCatalog
		}
		if rc.ModelSelection != nil {
			modelSelection = *rc.ModelSelection
		}
	}
	modelInvocation, err := b("modelInvocation", rc.ModelInvocation)
	if err != nil {
		return nil, err
	}
	readOnlyTools := false
	if protocolVersion == piProtocolVersion || protocolVersion == piTokenSpeedProtocolVersion || protocolVersion == piContextUsageProtocolVersion || protocolVersion == piModelInvocationProtocolVersion || protocolVersion == piBrokerProtocolVersion || protocolVersion == piDiagnosticsProtocolVersion || protocolVersion == piReadOnlyToolsProtocolVersion {
		readOnlyTools, err = b("readOnlyTools", rc.ReadOnlyTools)
		if err != nil {
			return nil, err
		}
	} else if rc.ReadOnlyTools != nil {
		readOnlyTools = *rc.ReadOnlyTools
	}
	workspaceMutationTools := false
	toolApprovals := false
	if protocolVersion == piProtocolVersion || protocolVersion == piTokenSpeedProtocolVersion || protocolVersion == piContextUsageProtocolVersion || protocolVersion == piModelInvocationProtocolVersion || protocolVersion == piBrokerProtocolVersion {
		workspaceMutationTools, err = b("workspaceMutationTools", rc.WorkspaceMutationTools)
		if err != nil {
			return nil, err
		}
		toolApprovals, err = b("toolApprovals", rc.ToolApprovals)
		if err != nil {
			return nil, err
		}
	}
	projects, err := b("projects", rc.Projects)
	if err != nil {
		return nil, err
	}
	sessionCatalog, err := b("sessionCatalog", rc.SessionCatalog)
	if err != nil {
		return nil, err
	}
	sessionCreate, err := b("sessionCreate", rc.SessionCreate)
	if err != nil {
		return nil, err
	}
	sessionClose, err := b("sessionClose", rc.SessionClose)
	if err != nil {
		return nil, err
	}
	multiProject, err := b("multiProject", rc.MultiProject)
	if err != nil {
		return nil, err
	}
	sdkPackage, err := s("sdkPackage", rc.SDKPackage)
	if err != nil {
		return nil, err
	}
	sdkVersion, err := s("sdkVersion", rc.SDKVersion)
	if err != nil {
		return nil, err
	}
	capProtocolVersion, err := s("protocolVersion", rc.ProtocolVersion)
	if err != nil {
		return nil, err
	}
	return &PiRuntimeCapabilities{
		Health:                 health,
		Chat:                   chat,
		Events:                 events,
		Direct:                 direct,
		ModelCatalog:           modelCatalog,
		ModelSelection:         modelSelection,
		ModelInvocation:        modelInvocation,
		ReadOnlyTools:          readOnlyTools,
		WorkspaceMutationTools: workspaceMutationTools,
		ToolApprovals:          toolApprovals,
		Projects:               projects,
		SessionCatalog:         sessionCatalog,
		SessionCreate:          sessionCreate,
		SessionClose:           sessionClose,
		MultiProject:           multiProject,
		SDKPackage:             sdkPackage,
		SDKVersion:             sdkVersion,
		ProtocolVersion:        capProtocolVersion,
	}, nil
}

func (r *PiRuntime) validateReadyLocked(frame piFrame) bool {
	caps := frame.Capabilities
	if caps == nil {
		return false
	}
	if !nodeVersionSupported(frame.Version) {
		return false
	}
	protocolOK := frame.ProtocolVersion == piProtocolVersion || frame.ProtocolVersion == piTokenSpeedProtocolVersion || frame.ProtocolVersion == piContextUsageProtocolVersion || frame.ProtocolVersion == piModelInvocationProtocolVersion || frame.ProtocolVersion == piBrokerProtocolVersion || frame.ProtocolVersion == piDiagnosticsProtocolVersion || frame.ProtocolVersion == piReadOnlyToolsProtocolVersion || frame.ProtocolVersion == piModelProtocolVersion || frame.ProtocolVersion == piLegacyChatProtocolVersion
	modelCapsOK := !caps.ModelCatalog && !caps.ModelSelection
	if frame.ProtocolVersion == piProtocolVersion || frame.ProtocolVersion == piTokenSpeedProtocolVersion || frame.ProtocolVersion == piContextUsageProtocolVersion || frame.ProtocolVersion == piModelInvocationProtocolVersion || frame.ProtocolVersion == piBrokerProtocolVersion || frame.ProtocolVersion == piDiagnosticsProtocolVersion || frame.ProtocolVersion == piReadOnlyToolsProtocolVersion || frame.ProtocolVersion == piModelProtocolVersion {
		modelCapsOK = caps.ModelCatalog && caps.ModelSelection
	}
	toolCapsOK := !caps.ReadOnlyTools
	if frame.ProtocolVersion == piProtocolVersion || frame.ProtocolVersion == piTokenSpeedProtocolVersion || frame.ProtocolVersion == piContextUsageProtocolVersion || frame.ProtocolVersion == piModelInvocationProtocolVersion || frame.ProtocolVersion == piBrokerProtocolVersion || frame.ProtocolVersion == piDiagnosticsProtocolVersion || frame.ProtocolVersion == piReadOnlyToolsProtocolVersion {
		toolCapsOK = caps.ReadOnlyTools
	}
	brokerCapsOK := !caps.WorkspaceMutationTools && !caps.ToolApprovals
	if frame.ProtocolVersion == piProtocolVersion || frame.ProtocolVersion == piTokenSpeedProtocolVersion || frame.ProtocolVersion == piContextUsageProtocolVersion || frame.ProtocolVersion == piModelInvocationProtocolVersion || frame.ProtocolVersion == piBrokerProtocolVersion {
		brokerCapsOK = caps.WorkspaceMutationTools && caps.ToolApprovals
	}
	// v9 introduced optional direct model invocation for the approval reviewer.
	// Keep accepting an older v9 bridge that advertises false; the broker will
	// then fail closed to human approval. Older protocol versions must never
	// advertise the capability because they do not define approval.review.
	modelInvocationOK := !caps.ModelInvocation || frame.ProtocolVersion == piProtocolVersion || frame.ProtocolVersion == piTokenSpeedProtocolVersion || frame.ProtocolVersion == piContextUsageProtocolVersion || frame.ProtocolVersion == piModelInvocationProtocolVersion
	return protocolOK &&
		frame.SDKVersion == piExpectedSDKVersion &&
		caps.Health == true && caps.Chat == true && caps.Events == true && caps.Direct == false &&
		modelCapsOK && modelInvocationOK && toolCapsOK && brokerCapsOK &&
		caps.Projects == true && caps.SessionCatalog == true && caps.SessionCreate == true && caps.SessionClose == true && caps.MultiProject == true &&
		caps.SDKPackage == piSDKPackage &&
		caps.SDKVersion == piExpectedSDKVersion &&
		caps.ProtocolVersion == frame.ProtocolVersion
}

// nodeVersionSupported reports whether a ready frame's Node version string is
// >= the minimum supported version (piNodeVersionMajor.piNodeVersionMinor). The
// version string is the bridge's process.version (e.g. "v22.19.0"). Non-numeric
// or missing versions are rejected so an outdated or misidentified runtime
// cannot pass the handshake.
func nodeVersionSupported(v string) bool {
	if v == "" {
		return false
	}
	v = strings.TrimPrefix(v, "v")
	parts := strings.SplitN(v, ".", 3)
	if len(parts) < 2 {
		return false
	}
	major, err := strconv.Atoi(parts[0])
	if err != nil {
		return false
	}
	minor, err := strconv.Atoi(parts[1])
	if err != nil {
		return false
	}
	if major > piNodeVersionMajor {
		return true
	}
	if major == piNodeVersionMajor && minor >= piNodeVersionMinor {
		return true
	}
	return false
}

func (r *PiRuntime) terminateStartupLocked(ch *genChannels, err error, cat PiErrorCategory) {
	// Set the generation's terminal result (unhealthy) exactly once and close
	// doneCh. Post-ready failures cannot overwrite a finished Ready.
	ch.finish(PiStateUnhealthy, err)
	// Mirror to global state for the current generation so Status() reflects it.
	r.startErr = err
	r.setStateLocked(PiStateUnhealthy, cat)
	ch.expectedExit.Store(true)
	r.killProcess(r.proc)
}

func (r *PiRuntime) deliverPending(id string, frame piFrame, gen int64) {
	if id == "" {
		return
	}
	r.mu.Lock()
	// Generation-scoped: only deliver to a pending entry that was registered by
	// this same generation. A result/error frame from a superseded generation
	// must never be handed to a new generation's caller, and must never touch
	// the new generation's canceled bookkeeping.
	pending := r.pending[id]
	if pending != nil && pending.gen != gen {
		pending = nil
	}
	if pending != nil {
		// Atomically claim ownership of this pending entry: remove it from
		// the map before unlocking and sending so a concurrent cancel cannot
		// both (a) see the entry present and register a spurious canceled
		// reservation and (b) send a cancel after the bridge already answered.
		// Whichever of deliverPending/cancel removes the entry first wins the
		// race; the loser sees an absent entry and no-ops.
		delete(r.pending, id)
		r.mu.Unlock()
		select {
		case pending.ch <- frame:
		default:
		}
		return
	}
	// No live pending entry (or stale generation): the caller already returned
	// (e.g. its context was cancelled). If this id is reserved in this
	// generation's canceled set, this terminal frame is the correlated
	// settlement the bridge emits after aborting the operation — clear the
	// reservation so a normal cancel does not trigger a hung-supervisor kill
	// (C6 settlement). IDs not in this gen's canceled set are ignored.
	if r.procGen == gen {
		r.settleLocked(id)
	}
	r.mu.Unlock()
}

func (r *PiRuntime) writeRequest(ctx context.Context, id string, operation string, params json.RawMessage) (piFrame, error) {
	if len(params) == 0 {
		params = []byte("{}")
	}
	payload := map[string]any{
		"type":      "request",
		"id":        id,
		"operation": operation,
		"params":    json.RawMessage(params),
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return piFrame{}, err
	}
	data = append(data, '\n')

	reqCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		reqCtx, cancel = context.WithTimeout(ctx, piRequestTimeout)
		defer cancel()
	}

	r.mu.Lock()
	if r.state != PiStateReady {
		state := r.state
		r.mu.Unlock()
		return piFrame{}, fmt.Errorf("pi not ready: %s", state)
	}
	pending := &piPending{ch: make(chan piFrame, 1), gen: r.procGen}
	r.pending[id] = pending
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		delete(r.pending, id)
		r.mu.Unlock()
	}()

	r.writeMu.Lock()
	writeErr := r.writePipeLocked(data)
	r.writeMu.Unlock()
	if writeErr != nil {
		return piFrame{}, writeErr
	}

	select {
	case frame := <-pending.ch:
		// Delivered: the bridge responded in time. If this request had been
		// marked canceled (cancel raced the delivery), settle it now.
		r.maybeSettleLocked(id)
		return frame, nil
	case <-reqCtx.Done():
		// The bridge did not respond before the request context was
		// cancelled/timed out. Under a single lock, atomically claim our pending
		// entry: only if the exact pending we registered is still in the map has a
		// terminal frame NOT yet been delivered. If deliverPending already removed
		// it (terminal won the race), the entry is gone and we must NOT register a
		// canceled reservation or send a cancel — the bridge already answered, so
		// reserving canceled would dangle until the supervisor kills the healthy
		// sidecar. This makes terminal delivery and cancellation mutually exclusive
		// transitions, so a normal result racing a cancel never produces a
		// spurious cancel + supervisor kill (select race where ctx and a buffered
		// frame are both ready resolves without killing the sidecar).
		r.mu.Lock()
		if r.pending[id] == pending {
			delete(r.pending, id)
			reapedCh, gen, start := r.noteCanceledAssumeLocked(id)
			r.mu.Unlock()
			if start {
				go r.hungSupervisor(gen, reapedCh)
			}
			r.writeCancel(id)
			return piFrame{}, fmt.Errorf("pi request canceled: %w", reqCtx.Err())
		}
		r.mu.Unlock()
		// Terminal delivery already won the race: deliverPending removed our
		// pending entry and placed the response frame on pending.ch. The bridge
		// already answered, so sending a cancel now would be a stale cancel
		// against a settled request. Do NOT call writeCancel. Return the
		// delivered frame if it is safely available.
		select {
		case frame := <-pending.ch:
			return frame, nil
		default:
		}
		return piFrame{}, fmt.Errorf("pi request canceled: %w", reqCtx.Err())
	}
}

// settleLocked removes id from the canceled set; if the set becomes empty it
// clears hang suspicion (the bridge settled everything we were waiting on).
// Must be called with r.mu held.
func (r *PiRuntime) settleLocked(id string) {
	if _, ok := r.canceled[id]; !ok {
		return
	}
	delete(r.canceled, id)
	if len(r.canceled) == 0 && !r.hungSince.IsZero() {
		r.hungSince = time.Time{}
		r.supervisorGen.Add(1)
	}
}

// maybeSettleLocked settles id if present in the canceled set.
func (r *PiRuntime) maybeSettleLocked(id string) {
	r.mu.Lock()
	r.settleLocked(id)
	r.mu.Unlock()
}

// hungLocked reports whether a hang is currently suspected.
func (r *PiRuntime) hungLocked() bool {
	return r.state == PiStateReady && !r.hungSince.IsZero()
}

// noteCanceledAssumeLocked reserves id in the canceled set and, if this is the
// first canceled request, returns the supervisor arguments so the caller can
// start a bounded fail-closed hang-watch. It must be called with r.mu held and
// returns (reapedCh, gen, start): the caller must start the supervisor after
// unlocking (the supervisor itself acquires r.mu). A truly hung SDK promise
// yields no terminal frame, so the set stays non-empty and the supervisor
// terminates the sidecar after grace.
func (r *PiRuntime) noteCanceledAssumeLocked(id string) (reapedCh chan struct{}, gen int64, start bool) {
	wasEmpty := len(r.canceled) == 0
	r.canceled[id] = struct{}{}
	if !wasEmpty {
		return nil, 0, false
	}
	// First canceled request begins the watch only if not already suspected.
	if !r.hungSince.IsZero() {
		return nil, 0, false
	}
	r.hungSince = time.Now()
	reapedCh = r.genReapedCh()
	gen = r.supervisorGen.Add(1)
	return reapedCh, gen, true
}

func (r *PiRuntime) hungSupervisor(gen int64, reapedCh <-chan struct{}) {
	timer := time.NewTimer(r.hungGrace)
	defer timer.Stop()
	select {
	case <-reapedCh:
		return
	case <-timer.C:
	}
	r.mu.Lock()
	// No-op if a newer watch began or the hang was cleared (delivered/reaped).
	if r.supervisorGen.Load() != gen {
		r.mu.Unlock()
		return
	}
	if r.hungSince.IsZero() {
		r.mu.Unlock()
		return
	}
	// A normal cancel settles: the bridge emits a correlated terminal frame for
	// each canceled id, and settleLocked empties the set and clears hungSince
	// before grace elapses. Only if canceled IDs are still pending (the SDK
	// promise truly never resolved) do we treat this as a hung sidecar and
	// terminate it.
	if len(r.canceled) == 0 {
		r.hungSince = time.Time{}
		r.supervisorGen.Add(1)
		r.mu.Unlock()
		return
	}
	r.logger.Warn("pi sidecar hung: canceled requests did not settle within grace", zap.Int("canceled", len(r.canceled)))
	proc := r.proc
	r.hungSince = time.Time{}
	r.canceled = make(map[string]struct{})
	r.supervisorGen.Add(1)
	// Request an automatic restart once this hung generation reaps, so the
	// same PiRuntime instance recovers for later requests without production
	// callers manually calling Start. Cleared again in markReapedGen. Only the
	// hung supervisor sets this (not ordinary startup failures), avoiding
	// restart loops.
	r.restartAfterHung.Store(true)
	r.failPendingLocked("pi sidecar hung: terminating after grace")
	if r.state == PiStateReady {
		r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
	}
	procKill := proc
	r.mu.Unlock()
	if procKill != nil {
		r.logger.Warn("pi sidecar did not finish within hang grace; terminating")
		r.killProcess(procKill)
	}
}

// writeCancel best-effort writes a stdio v2 cancel frame for id. It serializes
// with normal stdin writes via writeMu so concurrent cannot JSON lines cannot
// interleave; errors are swallowed since the request is being abandoned.
func (r *PiRuntime) writeCancel(id string) {
	payload := map[string]any{"type": "cancel", "id": id}
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	data = append(data, '\n')
	r.writeMu.Lock()
	_ = r.writePipeLocked(data)
	r.writeMu.Unlock()
}

func (r *PiRuntime) writePipeLocked(data []byte) error {
	if r.stdin == nil {
		return errors.New("pi stdin closed")
	}
	_, err := r.stdin.Write(data)
	if err != nil {
		return fmt.Errorf("pi write: %w", err)
	}
	return nil
}

func (r *PiRuntime) waitLoop(pgen piGen) {
	proc := pgen.proc
	err := proc.Wait()
	<-pgen.ch.stderrDone
	r.mu.Lock()
	// Only mutate shared generation state if this waitLoop still belongs to the
	// current process generation. After a restart the new generation owns
	// r.proc/r.state/r.pending; an old reap must not nil out the new proc or
	// mark it unhealthy.
	curr := r.procGen == pgen.gen
	procGone := curr && r.proc == proc
	if procGone {
		r.proc = nil
	}
	wasReady := r.state == PiStateReady
	expectedExit := pgen.ch.expectedExit.Load()
	var startupErr error
	if curr {
		if r.state == PiStateStarting && r.startErr == nil {
			r.startErr = errors.New("pi exited during startup")
			r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
			startupErr = r.startErr
		}
		r.failPendingLocked("pi process exited")
		if wasReady && r.state != PiStateStopped {
			r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
		}
	}
	r.mu.Unlock()
	if startupErr != nil {
		// Finish the generation's terminal result (unhealthy) with its exact
		// startup error. If the generation already finished (e.g. ready then
		// process exited), finish is a no-op (resultOnce).
		pgen.ch.finish(PiStateUnhealthy, startupErr)
		r.emitReadyTerminal(pgen.ch, protocol.AgentDiagnosticOutcomeFailed, protocol.AgentDiagnosticErrorStartExpired, nil)
	}
	exitCode := -1
	if proc.ProcessState != nil {
		exitCode = proc.ProcessState.ExitCode()
		if exitCode < -1 || exitCode > 255 {
			exitCode = -1
		}
	}
	r.emitProcessExit(pgen.ch, expectedExit, exitCode)
	// Release the stdin handle under writeMu so clear/write/close share one
	// discipline. Ordering here is writeMu only (r.mu already released). Only
	// the reap belonging to the current generation releases stdin.
	if procGone {
		r.writeMu.Lock()
		r.stdin = nil
		r.writeMu.Unlock()
	}
	r.markReapedGen(pgen)
	if err != nil && !strings.Contains(err.Error(), "signal: killed") {
		r.logger.Warn("pi process exited", zap.String("category", string(PiErrUnavailable)))
	}
}

// markReapedGen closes the captured reapedCh and clears hang suspicion, but
// only if gen is still the current process generation. An old reap must not
// close a new generation's reapedCh (which would make Stop think the new
// process already exited) nor clear hang suspicion the new generation set. If
// the hung supervisor requested an automatic restart for this generation and
// Stop was not requested, it restarts the same PiRuntime on its config so
// later requests recover without production callers manually calling Start.
func (r *PiRuntime) markReapedGen(pgen piGen) {
	restart := false
	r.mu.Lock()
	if r.procGen == pgen.gen {
		if !r.hungSince.IsZero() {
			r.hungSince = time.Time{}
			r.supervisorGen.Add(1)
		}
		// Only the hung generation's reap may clear restartAfterHung and act
		// on it; a newer generation must not clear a restart it didn't request.
		if r.restartAfterHung.Load() && !r.stopped.Load() {
			r.restartAfterHung.Store(false)
			restart = true
		}
	}
	r.mu.Unlock()
	pgen.reapedCloser()
	if restart {
		r.logger.Info("pi restarting after hung supervisor kill")
		go r.StartAsync(context.Background())
	}
}

// Stop terminates the sidecar gracefully. Idempotent.
//
// It marks the runtime stopped, fails pending requests, then closes stdin so the
// sidecar receives EOF; the sidecar's readLines loop ends and its finally block
// runs disposeAll. Stop waits up to piStopGrace for the child to exit naturally
// so that bounded cleanup can complete. Only if the grace period elapses without
// natural exit does it kill the process, then wait up to piStopTimeout for reap.
func (r *PiRuntime) Stop() {
	if r.stopped.Swap(true) {
		return
	}
	// Cross the launch barrier so any in-flight launch critical section
	// (stopped/generation check, cmd.Start, install-or-reap) completes before we
	// determine the owned process. This guarantees that after Stop returns no
	// in-flight startup can create a child we don't know about. We do NOT hold
	// r.mu while acquiring launchMu (lock order: launchMu before r.mu).
	r.launchMu.Lock()
	r.launchMu.Unlock()

	r.mu.Lock()
	r.failPendingLocked("pi stopped")
	r.canceled = make(map[string]struct{})
	r.hungSince = time.Time{}
	r.supervisorGen.Add(1)
	// If a generation is mid-startup, capture it and record the stop error so we
	// can finish its doneCh promptly below. Without this, a child installed but
	// not yet Ready leaves the generation permanently pending: once state becomes
	// Stopped, no later timeout/EOF/wait path calls genChannels.finish (they all
	// require PiStateStarting), so Start waiters on this generation hang.
	var startingGen *genChannels
	var stopErr error
	if r.gen != nil && r.proc != nil && (r.state == PiStateStarting || r.state == PiStateReady) {
		r.gen.expectedExit.Store(true)
	}
	if r.state == PiStateStarting {
		startingGen = r.gen
		stopErr = errors.New("pi stopped during startup")
		r.startErr = stopErr
	}
	r.setStateLocked(PiStateStopped, PiErrNone)
	proc := r.proc
	reapedCh := r.genReapedCh()
	r.closeStdinLocked()
	r.mu.Unlock()

	// Finish a captured starting generation promptly so synchronous/asynchronous
	// Start waiters unblock immediately, before any graceful-child wait. For an
	// installed process, waitLoop owns reaped (do not close reapedCh here). For a
	// resolving/no-process generation, abortGen closes reaped once the resolver
	// observes stopped.
	if startingGen != nil {
		startingGen.finish(PiStateStopped, stopErr)
		startingGen.mu.Lock()
		readyStarted := !startingGen.readyStartedAt.IsZero()
		startingGen.mu.Unlock()
		if readyStarted {
			r.emitReadyTerminal(startingGen, protocol.AgentDiagnosticOutcomeCanceled, protocol.AgentDiagnosticErrorCanceled, nil)
		}
	}

	// No live child (e.g. not configured, or already reaped).
	if proc == nil || proc.Process == nil {
		return
	}

	// Wait boundedly for natural exit after stdin EOF so the sidecar's finally
	// {disposeAll} can run cleanup.
	if reapedCh != nil {
		select {
		case <-reapedCh:
			return
		case <-time.After(piStopGrace):
			r.logger.Warn("pi process did not exit naturally after stdin EOF; killing")
		}
	}
	_ = proc.Process.Kill()
	if reapedCh != nil {
		select {
		case <-reapedCh:
		case <-time.After(piStopTimeout):
			r.logger.Warn("pi process did not exit in time after kill")
		}
	}
}

func (r *PiRuntime) killProcess(proc *exec.Cmd) {
	if proc == nil || proc.Process == nil {
		return
	}
	_ = proc.Process.Kill()
}

// closeStdinLocked closes the bridge stdin and clears the handle. It must be
// called with writeMu held so close/write/clear of the stdin pipe share one
// synchronization discipline and never race. Callers already hold r.mu (Stop,
// waitLoop) and acquire writeMu here (ordering r.mu -> writeMu, never
// reversed elsewhere) to avoid deadlock with writers that hold writeMu.
func (r *PiRuntime) closeStdinLocked() {
	r.writeMu.Lock()
	defer r.writeMu.Unlock()
	if r.stdin != nil {
		_ = r.stdin.Close()
		r.stdin = nil
	}
}

func (r *PiRuntime) failPendingLocked(reason string) {
	for id, pending := range r.pending {
		select {
		case pending.ch <- piFrame{Kind: "error", ID: id, Error: reason}:
		default:
		}
		delete(r.pending, id)
	}
	r.abortToolRequestsLocked()
}

// genReapedCh returns the current generation's reaped channel, or nil if no
// generation has been started (e.g. Stop before any StartAsync).
func (r *PiRuntime) genReapedCh() chan struct{} {
	if r.gen == nil {
		return nil
	}
	return r.gen.reapedCh
}

func (r *PiRuntime) setStateLocked(state PiRuntimeState, errCat PiErrorCategory) {
	if r.state == PiStateReady && state != PiStateReady {
		signalPiEventReset(r.piEventSubscribersLocked())
	}
	r.state = state
	if errCat == PiErrNone {
		r.errCat = PiErrNone
	} else {
		r.errCat = errCat
	}
}

func (r *PiRuntime) Handle(ctx context.Context, request protocol.Envelope) (response protocol.Envelope, responseErr error) {
	if request.Path == "/cm/coding-agent" {
		started := time.Now()
		operation, observed := diagnosticOperation(request.Body)
		if observed {
			defer func() {
				r.emitOperationDiagnostic(ctx, operation, started, response, responseErr)
			}()
		}
	}
	if bad := rejectClientEnvelopeClaim(request); bad != "" {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: bad}, nil
	}
	switch request.Method + " " + request.Path {
	case "POST /cm/coding-agent":
		return r.handleCodingAgent(ctx, request)
	case "GET /cm/backend-capabilities":
		return r.handleDiagnostics(ctx, request, protocol.PiOpDiagnosticsCapabilities)
	case "GET /global/health":
		return r.handleDiagnostics(ctx, request, protocol.PiOpDiagnosticsHealth)
	default:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "pi backend does not support this request"}, nil
	}
}

func diagnosticOperation(body json.RawMessage) (string, bool) {
	if len(body) == 0 || hasDuplicateJSONKeys(body) {
		return "", false
	}
	var command protocol.PiAgentCommand
	if err := decodeJSONExact(&command, body); err != nil || command.Validate() != nil {
		return "", false
	}
	return command.Operation, true
}

func (r *PiRuntime) emitOperationDiagnostic(ctx context.Context, operation string, started time.Time, response protocol.Envelope, responseErr error) {
	status := response.Status
	if status < 100 || status > 599 {
		status = http.StatusInternalServerError
	}
	outcome := protocol.AgentDiagnosticOutcomeFailed
	category := protocol.AgentDiagnosticErrorFailed
	switch {
	case responseErr == nil && response.OK && status >= 200 && status < 300:
		outcome = protocol.AgentDiagnosticOutcomeSucceeded
		category = ""
	case errors.Is(ctx.Err(), context.DeadlineExceeded) || status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout:
		outcome = protocol.AgentDiagnosticOutcomeTimedOut
		category = protocol.AgentDiagnosticErrorTimedOut
	case errors.Is(ctx.Err(), context.Canceled):
		outcome = protocol.AgentDiagnosticOutcomeCanceled
		category = protocol.AgentDiagnosticErrorCanceled
	case status == http.StatusServiceUnavailable:
		outcome = protocol.AgentDiagnosticOutcomeUnavailable
		category = protocol.AgentDiagnosticErrorUnavailable
	case status >= 400 && status < 500 || status == http.StatusNotImplemented:
		outcome = protocol.AgentDiagnosticOutcomeRejected
		category = protocol.AgentDiagnosticErrorRejected
	}
	r.diagnostics.Emit(protocol.AgentDiagnostic{
		Event:         protocol.AgentDiagnosticEventPiOperation,
		Outcome:       outcome,
		DurationMS:    diagnosticDuration(started),
		Operation:     &operation,
		ErrorCategory: diagnosticCategory(category),
		HTTPStatus:    &status,
	})
}

// SubscribeEvents installs the tunnel emitter and returns so the tunnel can
// acknowledge the subscription. Context cancellation removes only this
// generation, so a reused subscription ID cannot tear down its replacement.
func (r *PiRuntime) SubscribeEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	if request.Method != http.MethodGet || request.Path != "/event" || request.SubscriptionID == "" || request.Target != protocol.RouteTargetPi || !r.IsReady() || !r.supportsEvents() {
		return errors.New("invalid pi event subscription")
	}
	r.mu.Lock()
	r.nextEventSubscriber++
	token := r.nextEventSubscriber
	sidecarSubscriptionID := fmt.Sprintf("sub.%d", token)
	events := make(chan protocol.Envelope, 16)
	index := make(chan protocol.Envelope, 1)
	status := make(chan protocol.Envelope, 1)
	reset := make(chan struct{}, 1)
	baseline, err := piEventBaselineFromQuery(request.Query)
	if err != nil {
		r.mu.Unlock()
		return err
	}
	subscriber := piEventSubscriber{token: token, sidecarID: sidecarSubscriptionID, baseline: baseline, events: events, index: index, status: status, reset: reset}
	r.eventSubscribers[request.SubscriptionID] = subscriber
	initialIndex := r.approvalIndexSnapshotLocked(false)
	r.mu.Unlock()
	if err := r.setSidecarEventSubscription(ctx, sidecarSubscriptionID, baseline, true); err != nil {
		r.mu.Lock()
		if subscriber := r.eventSubscribers[request.SubscriptionID]; subscriber.token == token {
			delete(r.eventSubscribers, request.SubscriptionID)
		}
		if r.eventRestoring[request.SubscriptionID] == token {
			delete(r.eventRestoring, request.SubscriptionID)
		}
		r.mu.Unlock()
		return err
	}
	go func() {
		resetCh := reset
		emitEvent := func(event protocol.Envelope) {
			if err := emit(event); err != nil {
				r.logger.Debug("pi event subscriber emit failed", zap.Error(err))
			}
		}
		emitEvent(initialIndex)
		for {
			// A restoration failure must bypass a saturated event queue so Cloud
			// closes the stale SSE bridge instead of leaving Web falsely live.
			select {
			case <-ctx.Done():
				return
			case <-resetCh:
				emitEvent(protocol.Envelope{Event: "pi.reset"})
				resetCh = nil
				continue
			default:
			}
			select {
			case <-ctx.Done():
				return
			case <-resetCh:
				emitEvent(protocol.Envelope{Event: "pi.reset"})
				resetCh = nil
			case event := <-index:
				emitEvent(event)
			case event := <-status:
				emitEvent(event)
			case event := <-events:
				emitEvent(event)
			}
		}
	}()
	go func() {
		<-ctx.Done()
		r.mu.Lock()
		if subscriber := r.eventSubscribers[request.SubscriptionID]; subscriber.token == token {
			delete(r.eventSubscribers, request.SubscriptionID)
		}
		if r.eventRestoring[request.SubscriptionID] == token {
			delete(r.eventRestoring, request.SubscriptionID)
		}
		r.mu.Unlock()
		for attempt := 0; attempt < 3; attempt++ {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err := r.setSidecarEventSubscription(cleanupCtx, sidecarSubscriptionID, piEventBaseline{}, false)
			cancel()
			if err == nil {
				return
			}
			if attempt == 2 {
				r.logger.Debug("pi event sidecar unsubscribe failed", zap.Error(err))
			}
		}
	}()
	return nil
}

func (r *PiRuntime) restoreSidecarEventSubscription(gen int64, subscriptionID string, subscriber piEventSubscriber) {
	for attempt := 0; attempt < 3; attempt++ {
		r.mu.Lock()
		current, exists := r.eventSubscribers[subscriptionID]
		valid := exists && current.token == subscriber.token && r.procGen == gen && r.state == PiStateReady
		r.mu.Unlock()
		if !valid {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err := r.setSidecarEventSubscription(ctx, subscriber.sidecarID, subscriber.baseline, true)
		cancel()
		if err == nil {
			r.mu.Lock()
			current, exists := r.eventSubscribers[subscriptionID]
			stillCurrent := exists && current.token == subscriber.token && r.procGen == gen && r.state == PiStateReady
			if stillCurrent && r.eventRestoring[subscriptionID] == subscriber.token {
				delete(r.eventRestoring, subscriptionID)
			}
			r.mu.Unlock()
			if !stillCurrent {
				cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 10*time.Second)
				_ = r.setSidecarEventSubscription(cleanupCtx, subscriber.sidecarID, piEventBaseline{}, false)
				cleanupCancel()
			}
			return
		}
	}
	r.mu.Lock()
	current, exists := r.eventSubscribers[subscriptionID]
	stillCurrent := exists && current.token == subscriber.token && r.procGen == gen && r.state == PiStateReady
	if stillCurrent {
		delete(r.eventRestoring, subscriptionID)
		r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
	}
	proc := r.proc
	r.mu.Unlock()
	if stillCurrent {
		r.logger.Warn("pi event sidecar subscription restore failed", zap.String("subscriptionID", subscriptionID))
		r.killProcess(proc)
	}
}

// piEventBaseline 是订阅者给出的增量起点。SessionID 与 Cwd 使用 native 值。
type piEventBaseline struct {
	SessionID string
	Cwd       string
	MessageID string
}

func piEventBaselineFromQuery(query string) (piEventBaseline, error) {
	if query == "" {
		return piEventBaseline{}, nil
	}
	values, err := url.ParseQuery(query)
	if err != nil {
		return piEventBaseline{}, errors.New("invalid pi event query")
	}
	baseline := piEventBaseline{
		SessionID: values.Get("baselineSessionId"),
		Cwd:       values.Get("baselineCwd"),
		MessageID: values.Get("baselineMessageId"),
	}
	if baseline.SessionID == "" && baseline.Cwd == "" && baseline.MessageID == "" {
		return piEventBaseline{}, nil
	}
	if baseline.SessionID == "" || baseline.Cwd == "" || baseline.MessageID == "" {
		return piEventBaseline{}, errors.New("incomplete pi event baseline")
	}
	if len(baseline.SessionID) > protocol.MaxPiNativeIDBytes || strings.ContainsAny(baseline.SessionID, "\x00\n\r\t /\\") {
		return piEventBaseline{}, errors.New("invalid pi event baseline session")
	}
	if len(baseline.Cwd) > 4096 || !strings.HasPrefix(baseline.Cwd, "/") || strings.ContainsRune(baseline.Cwd, '\x00') {
		return piEventBaseline{}, errors.New("invalid pi event baseline cwd")
	}
	if len(baseline.MessageID) > protocol.MaxPiChatMessageIDBytes || strings.ContainsAny(baseline.MessageID, "\x00\n\r\t /\\") {
		return piEventBaseline{}, errors.New("invalid pi event baseline message")
	}
	return baseline, nil
}

func (r *PiRuntime) setSidecarEventSubscription(ctx context.Context, subscriptionID string, baseline piEventBaseline, subscribe bool) error {
	params := map[string]string{"subscriptionId": subscriptionID}
	if subscribe && baseline.MessageID != "" {
		params["baselineSessionId"] = baseline.SessionID
		params["baselineCwd"] = baseline.Cwd
		params["baselineMessageId"] = baseline.MessageID
	}
	payload, err := json.Marshal(params)
	if err != nil {
		return err
	}
	operation := "chat.unsubscribe"
	resultKey := "unsubscribed"
	if subscribe {
		operation = "chat.subscribe"
		resultKey = "subscribed"
	}
	r.mu.Lock()
	r.nextEventRequest++
	requestSequence := r.nextEventRequest
	r.mu.Unlock()
	frame, err := r.writeRequest(ctx, fmt.Sprintf("event.%d", requestSequence), operation, payload)
	if err != nil {
		return err
	}
	if frame.Kind != "result" || !frame.Ok || frame.Status != http.StatusOK {
		return fmt.Errorf("pi event %s rejected", operation)
	}
	var body map[string]bool
	if err := decodeJSONExact(&body, frame.Body); err != nil || len(body) != 1 || !body[resultKey] {
		return fmt.Errorf("pi event %s response invalid", operation)
	}
	return nil
}

// rejectClientEnvelopeClaim rejects operator envelopes that carry client-only
// claims. Cloud-generated requests set Type=request with Status=0/OK=false/
// Error=""; anything else is a forged client claim. Path and Method are
// validated by Handle dispatch, so they are not checked here. Type must be
// exactly request (not empty) since the tunnel always stamps it.
func rejectClientEnvelopeClaim(request protocol.Envelope) string {
	if request.Type != protocol.MessageTypeRequest {
		return "coding-agent bad type"
	}
	if request.Status != 0 || request.OK || request.Error != "" {
		return "coding-agent client claim rejected"
	}
	return ""
}

// hasDuplicateJSONKeys recursively scans a JSON value and reports whether any
// object contains a repeated key. Malformed input is reported as clean (the
// strict decode surfaces the real error).
func hasDuplicateJSONKeys(body []byte) bool {
	return hasDuplicateJSONKeysDec(json.NewDecoder(bytes.NewReader(body)))
}

func hasDuplicateJSONKeysDec(dec *json.Decoder) bool {
	tok, err := dec.Token()
	if err != nil {
		return false
	}
	switch tv := tok.(type) {
	case json.Delim:
		if tv == '{' {
			return hasDuplicateObjectKeys(dec)
		}
		if tv == '[' {
			for dec.More() {
				if hasDuplicateJSONKeysDec(dec) {
					return true
				}
			}
			_, _ = dec.Token()
		}
	}
	return false
}

func hasDuplicateObjectKeys(dec *json.Decoder) bool {
	seen := make(map[string]struct{})
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return false
		}
		key, ok := keyTok.(string)
		if !ok {
			return false
		}
		if _, dup := seen[key]; dup {
			return true
		}
		seen[key] = struct{}{}
		if hasDuplicateJSONKeysDec(dec) {
			return true
		}
	}
	_, _ = dec.Token()
	return false
}

func (r *PiRuntime) handleDiagnostics(ctx context.Context, request protocol.Envelope, operation string) (protocol.Envelope, error) {
	if !r.IsReady() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi runtime is unavailable"}, nil
	}
	if request.Query != "" || len(request.Body) > 0 || len(request.Headers) > 0 || request.ProjectPath != "" || request.ProjectID != "" || request.Event != "" || request.TimeoutMS != 0 || request.CloudOrigin {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "diagnostics request must be bare GET"}, nil
	}
	frame, err := r.writeRequest(ctx, request.ID, operation, nil)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi diagnostics unavailable"}, nil
	}
	return r.envelopeFromFrame(request.ID, frame), nil
}

func (r *PiRuntime) handleCodingAgent(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if !r.IsReady() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi runtime is unavailable"}, nil
	}
	if !request.CloudOrigin {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusForbidden, OK: false, Error: "pi /cm/coding-agent requires cloud origin"}, nil
	}
	if request.Method != http.MethodPost {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusMethodNotAllowed, OK: false, Error: "coding-agent requires POST"}, nil
	}
	if request.Query != "" || len(request.Headers) > 0 || request.Event != "" || request.SubscriptionID != "" || len(request.Body) == 0 {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "coding-agent request malformed"}, nil
	}
	if hasDuplicateJSONKeys(request.Body) {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "duplicate JSON keys"}, nil
	}
	var cmd protocol.PiAgentCommand
	if err := decodeJSONExact(&cmd, request.Body); err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "invalid coding-agent body"}, nil
	}
	if err := cmd.Validate(); err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: err.Error()}, nil
	}
	// 会话请求可以指定后端。本运行时只服务 pi；已知但未接线的后端返回 501，
	// 语法合法但未知的后端返回 400，避免把 agy 请求误当成 pi 执行（ADR-0163）。
	if backend := protocol.NormalizeBackend(cmd.Backend); backend != protocol.BackendPi {
		if protocol.IsKnownBackend(backend) {
			return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "backend is not available"}, nil
		}
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unsupported backend"}, nil
	}
	if isPiChatOperation(cmd.Operation) && !r.supportsChat() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "pi chat is not supported by this sidecar"}, nil
	}
	if cmd.Operation == protocol.PiOpModelList && !r.supportsModelCatalog() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "pi model catalog is not supported by this sidecar"}, nil
	}
	if cmd.Operation == protocol.PiOpModelSet && !r.supportsModelSelection() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "pi model selection is not supported by this sidecar"}, nil
	}
	if (cmd.Operation == protocol.PiOpApprovalList || cmd.Operation == protocol.PiOpApprovalRespond || cmd.Operation == protocol.PiOpApprovalClear || cmd.Operation == protocol.PiOpApprovalHistory) && !r.supportsToolApprovals() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "pi tool approvals are not supported by this sidecar"}, nil
	}
	if cmd.Operation == protocol.PiOpChatPrompt || cmd.Operation == protocol.PiOpChatCancel || cmd.Operation == protocol.PiOpChatCompact {
		r.mu.Lock()
		restoringEvents := len(r.eventRestoring) > 0
		r.mu.Unlock()
		if restoringEvents {
			return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi event subscriptions are recovering"}, nil
		}
	}
	r.logger.Info("pi coding-agent request",
		zap.String("operation", cmd.Operation),
		zap.String("requestID", request.ID),
		zap.Int("workspaceRootCount", len(r.workspaceRoots)),
		zap.Bool("workspaceRootsValid", r.workspaceErr == nil),
	)
	// Authority is bound to the pinned, canonical roots resolved at construction,
	// not lexical aliases recomputed per request. cmd.Cwd is resolved against
	// those canonical roots so the authoritative (resolved) path is what reaches
	// the sidecar, and the envelope's ProjectPath must match that same path.
	if r.workspaceErr != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "workspace roots invalid"}, nil
	}
	if cmd.Cwd != "" {
		canonicalCwd, ok := canonicalizeContained(cmd.Cwd, r.workspaceRoots)
		if !ok {
			return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "path not under configured roots"}, nil
		}
		cmd.Cwd = canonicalCwd
	}
	if err := validateCodingAgentEnvelopeScope(request, cmd); err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: err.Error()}, nil
	}
	if cmd.NativeID != "" {
		if err := r.registerToolSession(cmd.NativeID, cmd.Cwd); err != nil {
			return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "pi session workspace invalid"}, nil
		}
	}
	if response, handled := r.handleApprovalCommand(request, cmd); handled {
		return response, nil
	}
	sidecarParams, err := r.buildSidecarParams(cmd)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: err.Error()}, nil
	}
	frame, err := r.writeRequest(ctx, request.ID, cmd.Operation, sidecarParams)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi operation unavailable"}, nil
	}
	response, err := r.validateAndBuildEnvelope(request.ID, request.ProjectPath, request.ProjectID, cmd, frame)
	if err != nil {
		return response, err
	}
	if (cmd.Operation == protocol.PiOpSessionClose || cmd.Operation == protocol.PiOpSessionDelete) && response.OK {
		if err := r.cleanupToolSession(cmd.NativeID, cmd.Cwd, cmd.Operation == protocol.PiOpSessionDelete); err != nil {
			return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi approval cleanup unavailable"}, nil
		}
	}
	return response, nil
}

func isPiChatOperation(operation string) bool {
	return operation == protocol.PiOpChatHistory || operation == protocol.PiOpChatPrompt || operation == protocol.PiOpChatCancel || operation == protocol.PiOpChatCompact
}

func (r *PiRuntime) supportsChat() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.caps != nil && r.caps.Chat
}

func (r *PiRuntime) supportsEvents() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.caps != nil && r.caps.Events
}

func (r *PiRuntime) supportsModelCatalog() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.caps != nil && r.caps.ModelCatalog
}

func (r *PiRuntime) supportsModelSelection() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.caps != nil && r.caps.ModelSelection
}

// ListModels returns the configured Pi model catalog for local Agent settings.
// It uses an internal sidecar operation that requires no chat session and is
// never exposed through the Cloud coding-agent protocol.
func (r *PiRuntime) ListModels(ctx context.Context) ([]protocol.PiModel, error) {
	r.mu.Lock()
	if r.state != PiStateReady || r.caps == nil || !r.caps.ModelCatalog {
		r.mu.Unlock()
		return nil, errors.New("pi model catalog is unavailable")
	}
	r.nextLocalRequest++
	requestID := fmt.Sprintf("local.model.catalog.%d", r.nextLocalRequest)
	r.mu.Unlock()

	frame, err := r.writeRequest(ctx, requestID, piModelCatalogOperation, nil)
	if err != nil {
		return nil, fmt.Errorf("list Pi models: %w", err)
	}
	if frame.Kind != "result" || !frame.Ok || frame.Status != http.StatusOK {
		return nil, errors.New("pi model catalog is unavailable")
	}
	var result protocol.PiModelListResult
	if hasDuplicateJSONKeys(frame.Body) {
		return nil, errors.New("pi model catalog response is invalid")
	}
	if err := decodeJSONExact(&result, frame.Body); err != nil {
		return nil, errors.New("pi model catalog response is invalid")
	}
	if err := result.Validate(); err != nil || result.Current != nil {
		return nil, errors.New("pi model catalog response is invalid")
	}
	return append([]protocol.PiModel(nil), result.Models...), nil
}

func (r *PiRuntime) supportsToolApprovals() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.caps != nil && r.caps.WorkspaceMutationTools && r.caps.ToolApprovals
}

// validateCodingAgentEnvelopeScope enforces operation-specific project path/ID
// requirements BEFORE the sidecar is invoked, so a malformed scope never reaches
// the sidecar. project.list must carry no project path/ID; all session operations
// require a nonempty project ID and a project path that exactly matches cmd.Cwd.
func validateCodingAgentEnvelopeScope(request protocol.Envelope, cmd protocol.PiAgentCommand) error {
	switch cmd.Operation {
	case protocol.PiOpProjectList:
		if request.ProjectPath != "" || request.ProjectID != "" {
			return fmt.Errorf("project.list must not carry project path/ID")
		}
	case protocol.PiOpSessionList, protocol.PiOpSessionCreate, protocol.PiOpSessionGet, protocol.PiOpSessionClose, protocol.PiOpSessionDelete, protocol.PiOpSessionFork, protocol.PiOpSessionClone, protocol.PiOpSessionNameRegenerate, protocol.PiOpChatHistory, protocol.PiOpChatPrompt, protocol.PiOpChatCancel, protocol.PiOpChatCompact, protocol.PiOpModelList, protocol.PiOpModelSet, protocol.PiOpApprovalList, protocol.PiOpApprovalRespond, protocol.PiOpApprovalClear, protocol.PiOpApprovalHistory:
		if request.ProjectID == "" {
			return fmt.Errorf("%s requires projectId", cmd.Operation)
		}
		if request.ProjectPath != cmd.Cwd {
			return fmt.Errorf("%s project path %q does not match cwd %q", cmd.Operation, request.ProjectPath, cmd.Cwd)
		}
	default:
		return fmt.Errorf("unsupported operation: %s", cmd.Operation)
	}
	return nil
}

func (r *PiRuntime) buildSidecarParams(cmd protocol.PiAgentCommand) (json.RawMessage, error) {
	switch cmd.Operation {
	case protocol.PiOpProjectList:
		if r.workspaceErr != nil {
			return nil, fmt.Errorf("workspace roots invalid: %w", r.workspaceErr)
		}
		return json.Marshal(map[string]any{"roots": r.workspaceRoots})
	case protocol.PiOpSessionList:
		return json.Marshal(map[string]any{"cwd": cmd.Cwd})
	case protocol.PiOpSessionCreate:
		params := map[string]any{"cwd": cmd.Cwd}
		if cmd.Title != "" {
			params["title"] = cmd.Title
		}
		return json.Marshal(params)
	case protocol.PiOpSessionGet, protocol.PiOpSessionClose, protocol.PiOpSessionDelete, protocol.PiOpSessionClone, protocol.PiOpSessionNameRegenerate, protocol.PiOpChatCancel, protocol.PiOpChatCompact, protocol.PiOpModelList:
		return json.Marshal(map[string]any{"cwd": cmd.Cwd, "sessionId": cmd.NativeID})
	case protocol.PiOpSessionFork:
		return json.Marshal(map[string]any{"cwd": cmd.Cwd, "sessionId": cmd.NativeID, "messageId": cmd.MessageID})
	case protocol.PiOpChatHistory:
		params := map[string]any{"cwd": cmd.Cwd, "sessionId": cmd.NativeID}
		if cmd.AfterMessageID != "" {
			params["afterMessageId"] = cmd.AfterMessageID
		}
		return json.Marshal(params)
	case protocol.PiOpChatPrompt:
		params := map[string]any{"cwd": cmd.Cwd, "sessionId": cmd.NativeID, "prompt": cmd.Prompt}
		if len(cmd.Attachments) > 0 {
			params["attachments"] = cmd.Attachments
		}
		return json.Marshal(params)
	case protocol.PiOpModelSet:
		params := map[string]any{"cwd": cmd.Cwd, "sessionId": cmd.NativeID, "providerId": cmd.ProviderID, "modelId": cmd.ModelID}
		if cmd.ThinkingLevel != "" {
			params["thinkingLevel"] = cmd.ThinkingLevel
		}
		return json.Marshal(params)
	default:
		return nil, fmt.Errorf("unknown operation")
	}
}

func (r *PiRuntime) validateAndBuildEnvelope(id string, requestProjectPath string, requestProjectID string, cmd protocol.PiAgentCommand, frame piFrame) (protocol.Envelope, error) {
	resp := protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse}
	if frame.Kind == "error" || frame.ID != id || !validHTTPStatus(frame.Status) {
		code := "sidecar_protocol_error"
		if frame.Kind == "error" {
			code = "sidecar_request_rejected"
			if mapped, ok := sidecarErrorCodeFromText(frame.Error); ok {
				code = mapped
			}
		}
		r.logSidecarFailure(id, cmd.Operation, frame.Status, code)
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = code
		return resp, nil
	}
	if frame.Status == http.StatusConflict && !frame.Ok && (cmd.Operation == protocol.PiOpModelSet || cmd.Operation == protocol.PiOpSessionNameRegenerate) {
		if code, ok := allowlistedModelError(frame.Body); ok {
			resp.Status = http.StatusConflict
			resp.OK = false
			resp.Error = code
			return resp, nil
		}
	}
	if frame.Status == http.StatusConflict && !frame.Ok && cmd.Operation == protocol.PiOpChatCompact {
		if code, ok := allowlistedCompactError(frame.Body); ok {
			resp.Status = http.StatusConflict
			resp.OK = false
			resp.Error = code
			return resp, nil
		}
	}
	if !frame.Ok && (cmd.Operation == protocol.PiOpSessionFork || cmd.Operation == protocol.PiOpSessionClone) {
		if code, ok := allowlistedSessionBranchError(frame.Body); ok {
			resp.Status = frame.Status
			resp.OK = false
			resp.Error = code
			return resp, nil
		}
	}
	if frame.Status == http.StatusNotImplemented && !frame.Ok && cmd.Operation == protocol.PiOpChatCompact {
		resp.Status = http.StatusNotImplemented
		resp.OK = false
		resp.Error = "compact_unsupported"
		return resp, nil
	}
	if frame.Status < 200 || frame.Status >= 300 {
		// The sidecar error text can embed session ids, workspace paths,
		// provider names and raw SDK messages. Map it to a fixed code so Cloud
		// and Web can show a specific hint without leaking that text.
		code := sidecarErrorCode(frame.Status, frame.Body)
		r.logSidecarFailure(id, cmd.Operation, frame.Status, code)
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = code
		return resp, nil
	}
	// A result with ok:false must never become success, even with a 2xx status (E12).
	if !frame.Ok {
		r.logSidecarFailure(id, cmd.Operation, frame.Status, "sidecar_failure_result")
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "sidecar_failure_result"
		return resp, nil
	}
	if len(frame.Body) == 0 {
		r.logSidecarFailure(id, cmd.Operation, frame.Status, "sidecar_empty_body")
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "sidecar_empty_body"
		return resp, nil
	}
	if err := r.validateSidecarResponse(cmd.Operation, requestProjectPath, requestProjectID, cmd.Cwd, cmd.NativeID, cmd.ProviderID, cmd.ModelID, frame.Body); err != nil {
		r.logSidecarFailure(id, cmd.Operation, frame.Status, "sidecar_invalid_response")
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "sidecar_invalid_response"
		return resp, nil
	}
	resp.Status = http.StatusOK
	resp.OK = true
	resp.Body = frame.Body
	return resp, nil
}

// validateSidecarResponse validates the sidecar body against the exact shape
// expected for the requested operation. It rejects unknown top-level keys,
// response-shape mixing, and any item whose cwd/nativeId diverges from the
// command expectations.
func (r *PiRuntime) validateSidecarResponse(operation string, requestProjectPath string, requestProjectID string, expectedCwd string, expectedNative string, expectedProvider string, expectedModel string, body json.RawMessage) error {
	if hasDuplicateJSONKeys(body) {
		return fmt.Errorf("duplicate JSON keys in sidecar response")
	}
	switch operation {
	case protocol.PiOpProjectList:
		if requestProjectPath != "" || requestProjectID != "" {
			return fmt.Errorf("project.list must not carry project path/ID")
		}
	default:
		if requestProjectID == "" {
			return fmt.Errorf("scoped operation %q requires projectId", operation)
		}
		if requestProjectPath != expectedCwd {
			return fmt.Errorf("request project path %q does not match command cwd %q", requestProjectPath, expectedCwd)
		}
	}
	var raw map[string]json.RawMessage
	if err := decodeJSONExact(&raw, body); err != nil {
		return err
	}
	switch operation {
	case protocol.PiOpProjectList:
		if err := expectSingleKey(raw, "projects"); err != nil {
			return err
		}
		var results protocol.PiProjectListResults
		if err := decodeJSONExact(&results, body); err != nil {
			return err
		}
		for _, p := range results.Projects {
			if err := p.Validate(); err != nil {
				return err
			}
			if !r.workspaceScopeOK(p.Cwd) {
				return fmt.Errorf("project cwd not under roots")
			}
		}
		return nil
	case protocol.PiOpSessionList:
		if err := expectSingleKey(raw, "sessions"); err != nil {
			return err
		}
		var results []protocol.PiSession
		if err := decodeJSONExact(&results, raw["sessions"]); err != nil {
			return err
		}
		for _, s := range results {
			if err := s.Validate(); err != nil {
				return err
			}
			if expectedCwd != "" && s.Cwd != expectedCwd {
				return fmt.Errorf("session cwd %q does not match expected %q", s.Cwd, expectedCwd)
			}
			if !r.workspaceScopeOK(s.Cwd) {
				return fmt.Errorf("session cwd not under roots")
			}
		}
		return nil
	case protocol.PiOpSessionFork:
		if err := expectSingleKey(raw, "session", "text"); err != nil {
			return err
		}
		var result protocol.PiSessionForkResult
		if err := decodeJSONExact(&result, body); err != nil {
			return err
		}
		if err := result.Validate(); err != nil {
			return err
		}
		if expectedCwd != "" && result.Session.Cwd != expectedCwd {
			return fmt.Errorf("fork session cwd %q does not match expected %q", result.Session.Cwd, expectedCwd)
		}
		if expectedNative != "" && result.Session.NativeID == expectedNative {
			return fmt.Errorf("fork returned source nativeId %q", result.Session.NativeID)
		}
		if !r.workspaceScopeOK(result.Session.Cwd) {
			return fmt.Errorf("fork session cwd not under roots")
		}
		return nil
	case protocol.PiOpSessionClone:
		if err := expectSingleKey(raw, "session"); err != nil {
			return err
		}
		var s protocol.PiSession
		if err := decodeJSONExact(&s, raw["session"]); err != nil {
			return err
		}
		if err := s.Validate(); err != nil {
			return err
		}
		if expectedCwd != "" && s.Cwd != expectedCwd {
			return fmt.Errorf("clone session cwd %q does not match expected %q", s.Cwd, expectedCwd)
		}
		if expectedNative != "" && s.NativeID == expectedNative {
			return fmt.Errorf("clone returned source nativeId %q", s.NativeID)
		}
		if !r.workspaceScopeOK(s.Cwd) {
			return fmt.Errorf("clone session cwd not under roots")
		}
		return nil
	case protocol.PiOpSessionCreate, protocol.PiOpSessionGet, protocol.PiOpSessionNameRegenerate:
		if err := expectSingleKey(raw, "session"); err != nil {
			return err
		}
		var s protocol.PiSession
		if err := decodeJSONExact(&s, raw["session"]); err != nil {
			return err
		}
		if err := s.Validate(); err != nil {
			return err
		}
		if expectedCwd != "" && s.Cwd != expectedCwd {
			return fmt.Errorf("session cwd %q does not match expected %q", s.Cwd, expectedCwd)
		}
		if expectedNative != "" && s.NativeID != expectedNative {
			return fmt.Errorf("session nativeId %q does not match expected %q", s.NativeID, expectedNative)
		}
		if !r.workspaceScopeOK(s.Cwd) {
			return fmt.Errorf("session cwd not under roots")
		}
		return nil
	case protocol.PiOpSessionClose, protocol.PiOpSessionDelete:
		if err := expectSingleKey(raw, "ok", "sessionId"); err != nil {
			return err
		}
		var result protocol.PiSessionCloseResult
		if err := decodeJSONExact(&result, body); err != nil {
			return err
		}
		if !result.Ok {
			return fmt.Errorf("close result not ok")
		}
		if result.SessionID == "" {
			return fmt.Errorf("close result missing sessionId")
		}
		if expectedNative != "" && result.SessionID != expectedNative {
			return fmt.Errorf("close sessionId %q does not match expected %q", result.SessionID, expectedNative)
		}
		return nil
	case protocol.PiOpChatHistory:
		// 旧版 bridge 不返回增量字段；新版按需返回。两种形状都接受。
		expectedKeys := []string{"messages", "cursor", "status"}
		for _, key := range []string{"contextUsage", "anchorFound", "truncated", "eventId"} {
			if _, ok := raw[key]; ok {
				expectedKeys = append(expectedKeys, key)
			}
		}
		if err := expectSingleKey(raw, expectedKeys...); err != nil {
			return err
		}
		var result protocol.PiChatHistoryResult
		if err := decodeJSONExact(&result, body); err != nil || len(result.Messages) > protocol.MaxPiHistoryMessages {
			return fmt.Errorf("invalid chat history")
		}
		for _, message := range result.Messages {
			if err := message.Validate(); err != nil {
				return fmt.Errorf("invalid chat message")
			}
		}
		if err := result.Cursor.Validate(); err != nil {
			return fmt.Errorf("invalid chat history cursor")
		}
		if result.Status != "busy" && result.Status != "idle" {
			return fmt.Errorf("invalid chat history status")
		}
		if result.ContextUsage != nil {
			if err := result.ContextUsage.Validate(); err != nil {
				return fmt.Errorf("invalid chat history context usage")
			}
		}
		return nil
	case protocol.PiOpChatPrompt:
		if err := expectSingleKey(raw, "accepted"); err != nil {
			return err
		}
		var result protocol.PiChatPromptResult
		if err := decodeJSONExact(&result, body); err != nil || !result.Accepted {
			return fmt.Errorf("invalid chat prompt result")
		}
		return nil
	case protocol.PiOpChatCancel:
		if err := expectSingleKey(raw, "canceled"); err != nil {
			return err
		}
		var result protocol.PiChatCancelResult
		if err := decodeJSONExact(&result, body); err != nil || !result.Canceled {
			return fmt.Errorf("invalid chat cancel result")
		}
		return nil
	case protocol.PiOpChatCompact:
		if err := expectSingleKey(raw, "compacted"); err != nil {
			return err
		}
		var result protocol.PiChatCompactResult
		if err := decodeJSONExact(&result, body); err != nil || !result.Compacted {
			return fmt.Errorf("invalid chat compact result")
		}
		return nil
	case protocol.PiOpModelList:
		if err := expectSingleKey(raw, "models", "current"); err != nil || string(raw["models"]) == "null" {
			return fmt.Errorf("invalid model list")
		}
		var result protocol.PiModelListResult
		if err := decodeJSONExact(&result, body); err != nil {
			return err
		}
		return result.Validate()
	case protocol.PiOpModelSet:
		if err := expectSingleKey(raw, "model"); err != nil {
			return err
		}
		var result protocol.PiModelSetResult
		if err := decodeJSONExact(&result, body); err != nil {
			return err
		}
		if err := result.Validate(); err != nil {
			return err
		}
		if result.Model.ProviderID != expectedProvider || result.Model.ModelID != expectedModel {
			return fmt.Errorf("selected model does not match request")
		}
		return nil
	default:
		return fmt.Errorf("unknown operation: %s", operation)
	}
}

// logSidecarFailure records the sidecar status and the fixed code chosen for
// it. The sidecar error text is never logged: it can embed session ids,
// workspace paths, provider names or raw SDK messages.
func (r *PiRuntime) logSidecarFailure(requestID string, operation string, sidecarStatus int, code string) {
	fields := []zap.Field{
		zap.String("requestID", requestID),
		zap.String("operation", operation),
		zap.String("code", code),
	}
	if validHTTPStatus(sidecarStatus) {
		fields = append(fields, zap.Int("sidecarStatus", sidecarStatus))
	}
	r.logger.Warn("pi sidecar request failed", fields...)
}

// sidecarErrorText extracts the sidecar's single "error" string. The caller may
// only compare it with the fixed catalogue below; it must never be returned to
// Cloud or written to a log verbatim.
func sidecarErrorText(body json.RawMessage) (string, bool) {
	if len(body) == 0 || hasDuplicateJSONKeys(body) {
		return "", false
	}
	var raw map[string]json.RawMessage
	if err := decodeJSONExact(&raw, body); err != nil || len(raw) != 1 {
		return "", false
	}
	var text string
	if err := decodeJSONExact(&text, raw["error"]); err != nil {
		return "", false
	}
	if text == "" || len(text) > 512 {
		return "", false
	}
	return text, true
}

// sidecarErrorCatalogue maps the bridge's fixed error identifiers and fixed
// error messages to stable cross-layer codes. Dynamic text never matches and
// falls back to a status class code.
var sidecarErrorCatalogue = map[string]string{
	// Typed bridge error codes.
	"session_busy":                  "session_busy",
	"model_unavailable":             "model_unavailable",
	"nothing_to_compact":            "nothing_to_compact",
	"compaction_canceled":           "compaction_canceled",
	"compact_unsupported":           "compact_unsupported",
	"compact_failed":                "compact_failed",
	"session_not_persisted":         "session_not_persisted",
	"session_empty":                 "session_empty",
	"fork_message_not_found":        "fork_message_not_found",
	"branch_failed":                 "branch_failed",
	"invalid_chat_attachment":       "invalid_chat_attachment",
	"chat_attachment_too_large":     "chat_attachment_too_large",
	"chat_attachment_not_text":      "chat_attachment_not_text",
	"invalid_chat_image":            "invalid_chat_image",
	"invalid_chat_prompt":           "invalid_chat_prompt",
	"reviewer_invalid_response":     "reviewer_invalid_response",
	"reviewer_runtime_unavailable":  "reviewer_runtime_unavailable",
	"reviewer_model_unavailable":    "reviewer_model_unavailable",
	"reviewer_model_conflict":       "reviewer_model_conflict",
	"reviewer_auth_failed":          "reviewer_auth_failed",
	"reviewer_rate_limited":         "reviewer_rate_limited",
	"reviewer_provider_unavailable": "reviewer_provider_unavailable",
	"reviewer_provider_timed_out":   "reviewer_provider_timed_out",
	"reviewer_network_failed":       "reviewer_network_failed",
	"reviewer_extension_failed":     "reviewer_extension_failed",
	"reviewer_provider_failed":      "reviewer_provider_failed",

	// Fixed bridge messages.
	"chat cancel canceled":                     "operation_canceled",
	"chat prompt already running":              "session_busy",
	"chat prompt canceled":                     "operation_canceled",
	"chat prompt completed without acceptance": "chat_prompt_failed",
	"chat prompt rejected":                     "chat_prompt_rejected",
	"chat runtime does not expose messages":    "chat_history_unavailable",
	"chat runtime does not support prompt":     "chat_prompt_unsupported",
	"chat runtime unavailable":                 "chat_runtime_unavailable",
	"chat operation canceled":                  "operation_canceled",
	"model returned an empty session name":     "session_name_generation_failed",
	"model runtime unavailable":                "model_runtime_unavailable",
	"session has no text messages":             "session_empty_text",
	"session name regeneration canceled":       "operation_canceled",
	"session is closing":                       "session_closing",
	"session not active":                       "session_not_active",
	"session not found":                        "session_not_found",
	"session identity changed":                 "session_identity_changed",
	"session path is not a file":               "session_path_invalid",
	"SessionManager unavailable":               "session_manager_unavailable",
	"invalid model catalog":                    "invalid_model_catalog",
	"failed to read local chat credentials":    "credentials_unavailable",
	"invalid local chat credentials":           "credentials_invalid",
	"runtime factory not configured":           "runtime_unavailable",
	"model catalog canceled":                   "operation_canceled",
	"model list canceled":                      "operation_canceled",
	"session create canceled":                  "operation_canceled",
	"session get canceled":                     "operation_canceled",
	"session branch canceled":                  "operation_canceled",
	"session metadata discovery canceled":      "operation_canceled",
	"session metadata discovery timed out":     "operation_timed_out",

	// Fixed stdio and frame-writer errors.
	"canceled":                                      "operation_canceled",
	"line too long":                                 "invalid_request",
	"malformed request":                             "invalid_request",
	"malformed tool result":                         "invalid_request",
	"unknown tool result":                           "invalid_request",
	"duplicate request id":                          "duplicate_request",
	"too many pending requests":                     "concurrency_limited",
	"result too large":                              "response_too_large",
	"output_closed":                                 "sidecar_output_unavailable",
	"output_queue_full":                             "sidecar_output_unavailable",
	"output_unavailable":                            "sidecar_output_unavailable",
	"invalid tool input":                            "tool_input_invalid",
	"invalid tool input field":                      "tool_input_invalid",
	"invalid tool boolean input":                    "tool_input_invalid",
	"invalid tool numeric input":                    "tool_input_invalid",
	"invalid tool string input":                     "tool_input_invalid",
	"invalid tool path":                             "tool_input_invalid",
	"read tool path missing":                        "tool_input_invalid",
	"search tool pattern missing":                   "tool_input_invalid",
	"unexpected broker tool":                        "tool_rejected",
	"unexpected read-only tool":                     "tool_rejected",
	"tool path is unavailable or outside workspace": "tool_path_rejected",
	"workspace changed while executing tool":        "workspace_changed",

	// Fixed capability rejections.
	"chat unavailable":             "chat_unavailable",
	"model catalog unavailable":    "model_catalog_unavailable",
	"model invocation unavailable": "model_invocation_unavailable",
	"model selection unavailable":  "model_selection_unavailable",

	// Fixed parameter rejections.
	"cwd is required":                                       "invalid_request",
	"cwd and sessionId are required":                        "invalid_request",
	"cwd, sessionId and messageId are required":             "invalid_request",
	"cwd, sessionId and prompt or attachments are required": "invalid_request",
	"sessionId is required":                                 "invalid_request",
	"valid subscriptionId is required":                      "invalid_request",
	"invalid afterMessageId":                                "invalid_request",
	"invalid messageId":                                     "invalid_request",
	"invalid chat baseline":                                 "invalid_request",
	"invalid limits.set values":                             "invalid_request",
	"model.set params are required":                         "invalid_request",

	// Fixed capacity rejections.
	"concurrent operation limit reached": "concurrency_limited",
	"reviewer_capacity_limited":          "concurrency_limited",
}

// sidecarErrorPrefixes covers bridge messages whose suffix is dynamic. Prefixes
// are ordered from most to least specific.
var sidecarErrorPrefixes = []struct {
	prefix string
	code   string
}{
	{"invalid credential for provider ", "credentials_invalid"},
	{"command-backed credentials are not supported for provider ", "credentials_unsupported"},
	{"cwd stability check failed", "workspace_changed"},
	{"chat runtime replacement failed", "chat_runtime_unavailable"},
	{"session name persistence failed", "session_name_persist_failed"},
	{"session cleanup failed", "session_cleanup_failed"},
	{"disposeAll", "session_cleanup_failed"},
	{"missing chat tool", "tool_rejected"},
	{"invalid tool ", "tool_input_invalid"},
	{"invalid ", "invalid_request"},
}

// sidecarErrorCodeFromText maps fixed bridge error text to a stable code.
func sidecarErrorCodeFromText(text string) (string, bool) {
	if code, ok := sidecarErrorCatalogue[text]; ok {
		return code, true
	}
	for _, entry := range sidecarErrorPrefixes {
		if strings.HasPrefix(text, entry.prefix) {
			return entry.code, true
		}
	}
	return "", false
}

// sidecarErrorCodeForStatus is the fallback when the sidecar text is unknown or
// absent. It keeps the failure class without exposing sidecar text.
func sidecarErrorCodeForStatus(status int) string {
	switch {
	case status == http.StatusBadRequest || status == http.StatusUnprocessableEntity:
		return "invalid_request"
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return "unauthorized"
	case status == http.StatusNotFound:
		return "not_found"
	case status == http.StatusConflict:
		return "conflict"
	case status == http.StatusRequestEntityTooLarge:
		return "request_too_large"
	case status == http.StatusTooManyRequests:
		return "rate_limited"
	case status == 499:
		return "operation_canceled"
	case status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout:
		return "operation_timed_out"
	case status == http.StatusNotImplemented:
		return "unsupported"
	case status == http.StatusBadGateway:
		return "upstream_failed"
	case status == http.StatusServiceUnavailable:
		return "unavailable"
	case status >= 500:
		return "internal_error"
	default:
		return "request_rejected"
	}
}

func sidecarErrorCode(status int, body json.RawMessage) string {
	if text, ok := sidecarErrorText(body); ok {
		if code, ok := sidecarErrorCodeFromText(text); ok {
			return code
		}
	}
	return sidecarErrorCodeForStatus(status)
}

func allowlistedModelError(body json.RawMessage) (string, bool) {
	code, ok := sidecarErrorText(body)
	if !ok {
		return "", false
	}
	return code, code == "session_busy" || code == "model_unavailable"
}

func allowlistedCompactError(body json.RawMessage) (string, bool) {
	code, ok := sidecarErrorText(body)
	if !ok {
		return "", false
	}
	return code, code == "session_busy" || code == "nothing_to_compact" || code == "compaction_canceled"
}

func allowlistedSessionBranchError(body json.RawMessage) (string, bool) {
	code, ok := sidecarErrorText(body)
	if !ok {
		return "", false
	}
	switch code {
	case "session_busy", "session_not_persisted", "session_empty", "fork_message_not_found", "branch_failed":
		return code, true
	default:
		return "", false
	}
}

// workspaceScopeOK reports whether candidate is contained in the pinned,
// canonical workspace roots without re-resolving the configured roots. Because
// the roots are pinned at construction, a symlink retargeted after startup
// cannot expand the set of paths considered in scope.
func (r *PiRuntime) workspaceScopeOK(candidate string) bool {
	if candidate == "" || r.workspaceErr != nil {
		return false
	}
	_, ok := canonicalizeContained(candidate, r.workspaceRoots)
	return ok
}

// expectSingleKey requires raw to contain exactly the listed keys (no more, no
// less), preventing response-shape mixing.
func expectSingleKey(raw map[string]json.RawMessage, keys ...string) error {
	if len(raw) != len(keys) {
		return fmt.Errorf("expected %d top-level key(s) %v, got %d: %v", len(keys), keys, len(raw), rawKeys(raw))
	}
	for _, k := range keys {
		if _, ok := raw[k]; !ok {
			return fmt.Errorf("missing expected top-level key %q", k)
		}
	}
	return nil
}

func rawKeys(raw map[string]json.RawMessage) []string {
	keys := make([]string, 0, len(raw))
	for k := range raw {
		keys = append(keys, k)
	}
	return keys
}

func (r *PiRuntime) envelopeFromFrame(id string, frame piFrame) protocol.Envelope {
	resp := protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse}
	if frame.Kind == "error" || frame.ID != id || !validHTTPStatus(frame.Status) {
		resp.Status = http.StatusServiceUnavailable
		resp.OK = false
		resp.Error = "pi request failed"
		return resp
	}
	resp.Status = frame.Status
	resp.OK = frame.Ok
	if len(frame.Body) > 0 {
		body, _ := json.Marshal(frame.Body)
		resp.Body = body
	}
	return resp
}

func validHTTPStatus(status int) bool {
	return status >= 100 && status <= 599
}

// decodeJSONExact decodes a single JSON value into dst with
// DisallowUnknownFields and requires io.EOF to follow (no trailing data).
func decodeJSONExact(dst any, body []byte) error {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); err != nil {
		if errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
	return errors.New("trailing data after JSON value")
}
