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
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	piProtocolVersion    = "pi-bridge.v2"
	piExpectedSDKVersion = "0.84.1"
	piSDKPackage         = "@earendil-works/pi-coding-agent"
	// piNodeVersionMajor/Minor is the minimum supported Node version for the
	// sidecar. The ready handshake rejects bridges reporting an older
	// process.version. Aligned with package.json engines (>=22.19).
	piNodeVersionMajor = 22
	piNodeVersionMinor = 19
	// piMaxLineBytes bounds the stdout scanner. It is aligned with
	// protocol.MaxSessionCatalogBodyBytes plus bounded frame overhead so a full
	// catalog result frame is not rejected as oversized.
	piMaxLineBytes   = protocol.MaxSessionCatalogBodyBytes + 64<<10
	piReadyTimeout   = 20 * time.Second
	piRequestTimeout = 30 * time.Second
	// piStopGrace bounds how long Stop waits for the child to exit naturally
	// after stdin EOF before killing it, so the sidecar's finally {disposeAll}
	// has a bounded window to run cleanup.
	piStopGrace = 10 * time.Second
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
	Health          bool   `json:"health"`
	Chat            bool   `json:"chat"`
	Events          bool   `json:"events"`
	Direct          bool   `json:"direct"`
	ModelInvocation bool   `json:"modelInvocation"`
	Projects        bool   `json:"projects"`
	SessionCatalog  bool   `json:"sessionCatalog"`
	SessionCreate   bool   `json:"sessionCreate"`
	SessionClose    bool   `json:"sessionClose"`
	MultiProject    bool   `json:"multiProject"`
	SDKPackage      string `json:"sdkPackage"`
	SDKVersion      string `json:"sdkVersion"`
	ProtocolVersion string `json:"protocolVersion"`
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
	Kind            string                 `json:"kind"`
	ID              string                 `json:"id,omitempty"`
	Version         string                 `json:"version,omitempty"`
	ProtocolVersion string                 `json:"protocolVersion,omitempty"`
	SDKVersion      string                 `json:"sdkVersion,omitempty"`
	Capabilities    *PiRuntimeCapabilities `json:"capabilities,omitempty"`
	Operation       string                 `json:"operation,omitempty"`
	Params          json.RawMessage        `json:"params,omitempty"`
	Ok              bool                   `json:"ok,omitempty"`
	Status          int                    `json:"status,omitempty"`
	Body            json.RawMessage        `json:"body,omitempty"`
	Error           string                 `json:"error,omitempty"`
	Event           string                 `json:"event,omitempty"`
}

// piReadyCapabilities mirrors PiRuntimeCapabilities but with pointer fields so
// that the ready handshake can require exact presence AND type of every
// advertised capability: an omitted boolean (e.g. "chat") decodes to nil rather
// than silently to false, and is rejected. Strings are also pointer-checked.
type piReadyCapabilities struct {
	Health          *bool   `json:"health"`
	Chat            *bool   `json:"chat"`
	Events          *bool   `json:"events"`
	Direct          *bool   `json:"direct"`
	ModelInvocation *bool   `json:"modelInvocation"`
	Projects        *bool   `json:"projects"`
	SessionCatalog  *bool   `json:"sessionCatalog"`
	SessionCreate   *bool   `json:"sessionCreate"`
	SessionClose    *bool   `json:"sessionClose"`
	MultiProject    *bool   `json:"multiProject"`
	SDKPackage      *string `json:"sdkPackage"`
	SDKVersion      *string `json:"sdkVersion"`
	ProtocolVersion *string `json:"protocolVersion"`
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
	Kind  string `json:"kind"`
	Event string `json:"event"`
}

// decodeFrameStrict decodes a frame line with strict per-kind rules (E12):
// duplicate keys are rejected, unknown/mixed fields are rejected via
// DisallowUnknownFields, ready requires all capability keys present with exact
// values (enforced by validateReadyLocked), and result requires id, ok, status.
func decodeFrameStrict(data []byte) (piFrame, error) {
	if hasDuplicateJSONKeys(data) {
		return piFrame{}, errors.New("duplicate JSON keys in frame")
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
		caps, err := readyCapsToStrict(f.Capabilities)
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
		return piFrame{Kind: f.Kind, Event: f.Event}, nil
	default:
		return piFrame{}, fmt.Errorf("unknown frame kind %q", kindOnly.Kind)
	}
}

type piPending struct {
	ch  chan piFrame
	gen int64
}

// piGen binds a readLoop to the exact process generation it was launched for.
// All terminal paths (handleFrame, EOF, reap) use these captured values instead
// of reading r.procGen/r.proc/r.doneCh/r.reapedCh, so a frame or reap from a
// superseded generation can never mutate the new generation's state, deliver a
// stale result, close the new doneCh, or kill the new process.
type piGen struct {
	gen      int64
	proc     *exec.Cmd
	doneCh   chan struct{}
	reapedCh chan struct{}
}

type PiRuntime struct {
	config       Config
	logger       *zap.Logger
	readyTimeout time.Duration

	// workspaceRoots are the canonical (symlink-resolved) configured roots,
	// pinned once at construction so authority is bound to resolved targets for
	// the runtime lifetime. A configured symlink retargeted after construction
	// cannot expand authority. workspaceErr records a resolution failure so
	// requests fail closed with a stable error.
	workspaceRoots []string
	workspaceErr   error

	mu         sync.Mutex
	procGen    int64
	state      PiRuntimeState
	errCat     PiErrorCategory
	proc       *exec.Cmd
	stdin      io.WriteCloser
	writeMu    sync.Mutex
	pending    map[string]*piPending
	caps       *PiRuntimeCapabilities
	sdkVersion string
	doneCh     chan struct{}
	reapedCh   chan struct{}
	stopped    atomic.Bool
	startErr   error

	// canceled holds request IDs whose context was cancelled/timed out while the
	// bridge was still working. The bridge is expected to emit a correlated
	// terminal frame (result/error) once the queued operation settles; when it
	// arrives we clear the ID and, once the set is empty, clear hang suspicion.
	// This is the settlement bookkeeping that lets a normal cancel avoid a
	// hung-supervisor kill: only IDs still pending settlement at grace expiry
	// are treated as a true hang. Guarded by mu.
	canceled map[string]struct{}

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
	if logger == nil {
		logger = zap.L()
	}
	rt := &PiRuntime{
		config:       config,
		logger:       logger,
		readyTimeout: piReadyTimeout,
		state:        PiStateStopped,
		pending:      make(map[string]*piPending),
		canceled:     make(map[string]struct{}),
		hungGrace:    piHungGrace,
	}
	// Resolve configured roots once and pin the canonical targets. A resolution
	// failure is recorded (not fatal): requests fail closed via workspaceErr.
	rootConfig := config.WorkspaceRoots
	if len(rootConfig) > 0 {
		resolved, err := PiWorkspaceRoots(rootConfig)
		if err != nil {
			rt.workspaceErr = err
			rt.logger.Warn("pi workspace roots invalid; coding-agent requests will fail closed", zap.Error(err))
		} else {
			rt.workspaceRoots = resolved
		}
	}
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
		Configured:      r.config.PiBridgePath != "",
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
	doneCh, err := r.StartAsync(ctx)
	if err != nil {
		return err
	}
	select {
	case <-doneCh:
		r.mu.Lock()
		state := r.state
		startErr := r.startErr
		r.mu.Unlock()
		if startErr != nil {
			return startErr
		}
		if state == PiStateNotConfigured {
			return nil
		}
		if state != PiStateReady {
			return fmt.Errorf("pi sidecar failed during startup: %s", state)
		}
		return nil
	case <-ctx.Done():
		r.terminateGen(r.procGen)
		return fmt.Errorf("pi startup canceled: %w", ctx.Err())
	}
}

// StartAsync launches the sidecar and returns immediately. The done channel
// closes on ready, failure, or ready-timeout. Single-use after Stop.
func (r *PiRuntime) StartAsync(ctx context.Context) (<-chan struct{}, error) {
	r.mu.Lock()
	if r.stopped.Load() {
		r.mu.Unlock()
		return nil, errors.New("pi runtime has been stopped and cannot be restarted")
	}
	if r.state == PiStateReady || r.state == PiStateStarting {
		doneCh := r.doneCh
		r.mu.Unlock()
		return doneCh, nil
	}
	if r.config.PiBridgePath == "" {
		r.setStateLocked(PiStateNotConfigured, PiErrNone)
		r.doneCh = make(chan struct{})
		close(r.doneCh)
		r.reapedCh = make(chan struct{})
		close(r.reapedCh)
		doneCh := r.doneCh
		r.mu.Unlock()
		return doneCh, nil
	}
	r.setStateLocked(PiStateStarting, PiErrNone)
	r.procGen++
	gen := r.procGen
	// A new process generation starts: reset per-generation hang/cancel
	// bookkeeping so stale canceled IDs from a killed sidecar can't affect the
	// new one.
	r.canceled = make(map[string]struct{})
	r.hungSince = time.Time{}
	r.supervisorGen.Add(1)
	r.doneCh = make(chan struct{})
	r.reapedCh = make(chan struct{})
	doneCh := r.doneCh
	reapedCh := r.reapedCh
	proc, stdin, stdout, stderr, err := r.launchProcess()
	if err != nil {
		r.startErr = err
		r.setStateLocked(PiStateUnhealthy, PiErrStartFailed)
		r.signalDoneLocked()
		r.mu.Unlock()
		return doneCh, nil
	}
	r.proc = proc
	r.stdin = stdin
	pgen := piGen{gen: gen, proc: proc, doneCh: doneCh, reapedCh: reapedCh}
	r.mu.Unlock()

	go r.readLoop(stdout, pgen)
	go r.discardStderr(stderr)
	go r.waitLoop(pgen)
	r.runStartupTimer(gen, doneCh)
	r.runStartupCancelGuard(gen, ctx, doneCh)

	return doneCh, nil
}

// runStartupCancelGuard terminates the child if the startup context is canceled
// before the runtime reaches a terminal state. Process lifetime is owned by
// PiRuntime (launchProcess uses exec.Command, not exec.CommandContext), so
// startup cancellation must be handled explicitly here. It is generation-scoped:
// a cancel belonging to an old generation (superseded by a restart) must not
// terminate the new child, so it verifies the generation is still current and
// operates on the captured doneCh.
func (r *PiRuntime) runStartupCancelGuard(gen int64, ctx context.Context, doneCh chan struct{}) {
	go func() {
		select {
		case <-ctx.Done():
			r.terminateGen(gen)
		case <-doneCh:
		}
	}()
}

// runStartupTimer bounds how long startup may take before the ready frame
// arrives. Generation-scoped: a timer belonging to a superseded generation
// must not mark the new child unhealthy or kill it.
func (r *PiRuntime) runStartupTimer(gen int64, doneCh chan struct{}) {
	timer := time.NewTimer(r.readyTimeout)
	go func() {
		select {
		case <-doneCh:
			timer.Stop()
		case <-timer.C:
			r.mu.Lock()
			if r.procGen == gen && r.state == PiStateStarting {
				r.startErr = errors.New("pi sidecar ready timeout")
				r.setStateLocked(PiStateUnhealthy, PiErrReadyTimeout)
				proc := r.proc
				r.mu.Unlock()
				r.signalDoneGen(gen, doneCh)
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
	r.failPendingLocked("pi terminated")
	r.mu.Unlock()
	r.killProcess(proc)
}

func (r *PiRuntime) launchProcess() (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
	// Process lifetime is owned by PiRuntime, not a context. exec.Command
	// (not exec.CommandContext) so startup cancellation is handled explicitly
	// by runStartupCancelGuard rather than tying the long-lived child to the
	// short-lived startup context.
	cmd := exec.Command(r.config.PiNodePath, r.config.PiBridgePath)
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
		r.logger.Warn("pi stdout read error", zap.Error(err))
		r.mu.Lock()
		if r.procGen == pgen.gen {
			r.failPendingLocked("pi stdout read error")
			if r.state == PiStateReady {
				r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
			} else if r.state == PiStateStarting && r.startErr == nil {
				r.startErr = errors.New("pi stdout read error during startup")
				r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
			}
		}
		r.mu.Unlock()
		r.signalDoneGen(pgen.gen, pgen.doneCh)
		// pgen.proc is the captured process for this generation; a scanner error
		// means this generation's output stream is corrupt, so kill it
		// unconditionally. It is never the replacement generation's process (a new
		// generation gets a fresh *exec.Cmd), so killing pgen.proc never touches
		// the successor generation. Removing the r.procGen == pgen.gen check
		// eliminates the unsynchronized read of r.procGen after unlock.
		r.killProcess(pgen.proc)
		return
	}
	r.mu.Lock()
	if r.procGen == pgen.gen {
		if r.state == PiStateReady {
			r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
		} else if r.state == PiStateStarting {
			if r.startErr == nil {
				r.startErr = errors.New("pi stdout closed during startup")
			}
			r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
		}
	}
	r.mu.Unlock()
	r.signalDoneGen(pgen.gen, pgen.doneCh)
}

func (r *PiRuntime) discardStderr(stderr io.ReadCloser) {
	defer stderr.Close()
	scanner := bufio.NewScanner(stderr)
	var count int
	for scanner.Scan() {
		count++
	}
	if count > 0 {
		r.logger.Debug("pi stderr discarded", zap.Int("lines", count))
	}
}

func (r *PiRuntime) handleFrame(data []byte, pgen piGen) {
	// Strict outer-frame decode (E12): rejects duplicate keys, unknown/mixed
	// fields, and per-kind missing required fields.
	frame, err := decodeFrameStrict(data)
	if err != nil {
		// A malformed frame means the child's output stream is corrupt. During
		// startup this fails the handshake; while ready it fails all pending
		// work, marks unhealthy, and kills the child so we do not wait on a
		// stream that can no longer be decoded. Generation-scoped: an old
		// generation's malformed frame must never mutate the new generation.
		r.logger.Warn("pi malformed frame", zap.Error(err))
		r.mu.Lock()
		if r.procGen != pgen.gen {
			r.mu.Unlock()
			return
		}
		if r.state == PiStateStarting {
			r.terminateStartupLocked(errors.New("pi malformed frame during startup"), PiErrReadyInvalid)
			r.mu.Unlock()
			return
		}
		if r.state == PiStateReady {
			r.failPendingLocked("pi malformed frame")
			r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
			r.mu.Unlock()
			// pgen.proc is the captured process for this generation; a malformed
			// frame means its output stream is corrupt, so kill it unconditionally.
			// It is never the replacement generation's process (a new generation
			// gets a fresh *exec.Cmd), so killing pgen.proc never touches the
			// successor generation. Removing the r.procGen == pgen.gen check
			// eliminates the unsynchronized read of r.procGen after unlock.
			r.killProcess(pgen.proc)
			return
		}
		r.mu.Unlock()
		return
	}
	switch frame.Kind {
	case "ready":
		r.handleReady(frame, pgen)
	case "result", "error":
		r.deliverPending(frame.ID, frame, pgen.gen)
	case "event":
		r.logger.Debug("pi event", zap.String("event", frame.Event))
	default:
		r.logger.Warn("pi unknown frame kind", zap.String("kind", frame.Kind))
	}
}

func (r *PiRuntime) handleReady(frame piFrame, pgen piGen) {
	r.mu.Lock()
	defer r.mu.Unlock()
	// Generation-scoped: a ready frame from a superseded generation must not
	// overwrite the new generation's caps/sdkVersion or close its doneCh.
	if r.procGen != pgen.gen {
		return
	}
	if r.state != PiStateStarting {
		return
	}
	if !r.validateReadyLocked(frame) {
		r.terminateStartupLocked(errors.New("pi ready frame invalid"), PiErrReadyInvalid)
		return
	}
	r.caps = frame.Capabilities
	r.sdkVersion = frame.SDKVersion
	r.startErr = nil
	r.setStateLocked(PiStateReady, PiErrNone)
	// Close the captured doneCh directly: we already hold r.mu (the ready frame
	// belongs to this generation, validated above), so signalDoneGen's
	// re-check would just re-acquire the lock. Use the captured channel so a
	// superseded generation's ready frame can never close the new doneCh.
	select {
	case <-pgen.doneCh:
	default:
		close(pgen.doneCh)
	}
	r.logger.Info("pi sidecar ready", zap.String("sdkVersion", frame.SDKVersion))
}

// readyCapsToStrict converts decoded ready capabilities into the concrete
// PiRuntimeCapabilities, requiring exact presence (non-nil) of every field and
// exact type. A nil pointer means the field was omitted or null; a non-bool
// value is rejected by the JSON decoder before we get here. This is what makes
// an omitted "chat":false fail the handshake rather than pass as the zero
// value.
func readyCapsToStrict(rc *piReadyCapabilities) (*PiRuntimeCapabilities, error) {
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
	modelInvocation, err := b("modelInvocation", rc.ModelInvocation)
	if err != nil {
		return nil, err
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
	protocolVersion, err := s("protocolVersion", rc.ProtocolVersion)
	if err != nil {
		return nil, err
	}
	return &PiRuntimeCapabilities{
		Health:          health,
		Chat:            chat,
		Events:          events,
		Direct:          direct,
		ModelInvocation: modelInvocation,
		Projects:        projects,
		SessionCatalog:  sessionCatalog,
		SessionCreate:   sessionCreate,
		SessionClose:    sessionClose,
		MultiProject:    multiProject,
		SDKPackage:      sdkPackage,
		SDKVersion:      sdkVersion,
		ProtocolVersion: protocolVersion,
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
	return frame.ProtocolVersion == piProtocolVersion &&
		frame.SDKVersion == piExpectedSDKVersion &&
		caps.Health == true && caps.Chat == false && caps.Events == false && caps.Direct == false &&
		caps.ModelInvocation == false &&
		caps.Projects == true && caps.SessionCatalog == true && caps.SessionCreate == true && caps.SessionClose == true && caps.MultiProject == true &&
		caps.SDKPackage == piSDKPackage &&
		caps.SDKVersion == piExpectedSDKVersion &&
		caps.ProtocolVersion == piProtocolVersion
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

func (r *PiRuntime) terminateStartupLocked(err error, cat PiErrorCategory) {
	r.startErr = err
	r.setStateLocked(PiStateUnhealthy, cat)
	r.signalDoneLocked()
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
	reapedCh = r.reapedCh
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
	if curr {
		if r.state == PiStateStarting && r.startErr == nil {
			r.startErr = errors.New("pi exited during startup")
			r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
		}
		r.failPendingLocked("pi process exited")
		if wasReady && r.state != PiStateStopped {
			r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
		}
	}
	r.mu.Unlock()
	r.signalDoneGen(pgen.gen, pgen.doneCh)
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
	select {
	case <-pgen.reapedCh:
	default:
		close(pgen.reapedCh)
	}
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
	r.mu.Lock()
	r.failPendingLocked("pi stopped")
	r.canceled = make(map[string]struct{})
	r.hungSince = time.Time{}
	r.supervisorGen.Add(1)
	r.setStateLocked(PiStateStopped, PiErrNone)
	proc := r.proc
	reapedCh := r.reapedCh
	r.closeStdinLocked()
	r.mu.Unlock()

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
}

func (r *PiRuntime) signalDoneLocked() {
	if r.doneCh != nil {
		select {
		case <-r.doneCh:
		default:
			close(r.doneCh)
		}
	}
}

// signalDoneGen closes doneCh only if gen is still the current process
// generation. Async terminal paths (old readLoop/waitLoop/startupTimer) use
// this so a reap or done from a superseded generation never closes the new
// generation's doneCh and wakes its waiter early.
func (r *PiRuntime) signalDoneGen(gen int64, doneCh chan struct{}) {
	r.mu.Lock()
	defer r.mu.Unlock()
	// Generation validation and close MUST be atomic under r.mu. The async
	// terminal paths (readLoop EOF + waitLoop reap) can fire concurrently for
	// the same generation; releasing the lock between the check and the close
	// lets both observe an open doneCh and both close it, panicking with
	// "close of closed channel". Holding r.mu for both guarantees exactly one
	// closure. All callers release r.mu before calling, so no deadlock.
	if r.procGen != gen {
		return
	}
	select {
	case <-doneCh:
	default:
		close(doneCh)
	}
}

func (r *PiRuntime) setStateLocked(state PiRuntimeState, errCat PiErrorCategory) {
	r.state = state
	if errCat == PiErrNone {
		r.errCat = PiErrNone
	} else {
		r.errCat = errCat
	}
}

func (r *PiRuntime) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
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
	sidecarParams, err := r.buildSidecarParams(cmd)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: err.Error()}, nil
	}
	frame, err := r.writeRequest(ctx, request.ID, cmd.Operation, sidecarParams)
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi operation unavailable"}, nil
	}
	return r.validateAndBuildEnvelope(request.ID, request.ProjectPath, request.ProjectID, cmd, frame)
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
	case protocol.PiOpSessionList, protocol.PiOpSessionCreate, protocol.PiOpSessionGet, protocol.PiOpSessionClose:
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
	case protocol.PiOpSessionGet, protocol.PiOpSessionClose:
		return json.Marshal(map[string]any{"cwd": cmd.Cwd, "sessionId": cmd.NativeID})
	default:
		return nil, fmt.Errorf("unknown operation")
	}
}

func (r *PiRuntime) validateAndBuildEnvelope(id string, requestProjectPath string, requestProjectID string, cmd protocol.PiAgentCommand, frame piFrame) (protocol.Envelope, error) {
	resp := protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse}
	if frame.Kind == "error" || frame.ID != id || !validHTTPStatus(frame.Status) {
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "pi request failed"
		return resp, nil
	}
	if frame.Status < 200 || frame.Status >= 300 {
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "pi sidecar returned error status"
		return resp, nil
	}
	// A result with ok:false must never become success, even with a 2xx status (E12).
	if !frame.Ok {
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "pi sidecar returned failure result"
		return resp, nil
	}
	if len(frame.Body) == 0 {
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "pi sidecar returned empty body"
		return resp, nil
	}
	if err := r.validateSidecarResponse(cmd.Operation, requestProjectPath, requestProjectID, cmd.Cwd, cmd.NativeID, frame.Body); err != nil {
		resp.Status = http.StatusBadGateway
		resp.OK = false
		resp.Error = "pi sidecar response invalid"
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
func (r *PiRuntime) validateSidecarResponse(operation string, requestProjectPath string, requestProjectID string, expectedCwd string, expectedNative string, body json.RawMessage) error {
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
	case protocol.PiOpSessionCreate, protocol.PiOpSessionGet:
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
	case protocol.PiOpSessionClose:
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
	default:
		return fmt.Errorf("unknown operation: %s", operation)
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
