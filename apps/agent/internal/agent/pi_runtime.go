package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	piProtocolVersion    = "pi-bridge.v1"
	piExpectedSDKVersion = "0.84.1"
	piSDKPackage         = "@earendil-works/pi-coding-agent"
	piMaxLineBytes       = 1 << 20
	piReadyTimeout       = 20 * time.Second
	piRequestTimeout     = 10 * time.Second
	piStopTimeout        = 5 * time.Second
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
	ProtocolVersion string                 `json:"protocolVersion,omitempty"`
	SDKVersion      string                 `json:"sdkVersion,omitempty"`
	Capabilities    *PiRuntimeCapabilities `json:"capabilities,omitempty"`
	Ok              bool                   `json:"ok,omitempty"`
	Status          int                    `json:"status,omitempty"`
	Body            json.RawMessage        `json:"body,omitempty"`
	Error           string                 `json:"error,omitempty"`
	Event           string                 `json:"event,omitempty"`
}

type piPending struct {
	ch chan piFrame
}

type PiRuntime struct {
	config       Config
	logger       *zap.Logger
	readyTimeout time.Duration

	mu         sync.Mutex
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
}

func NewPiRuntime(config Config, logger *zap.Logger) *PiRuntime {
	if logger == nil {
		logger = zap.L()
	}
	return &PiRuntime{
		config:       config,
		logger:       logger,
		readyTimeout: piReadyTimeout,
		state:        PiStateStopped,
		pending:      make(map[string]*piPending),
	}
}

func NewPiRuntimeWithTimeout(config Config, logger *zap.Logger, readyTimeout time.Duration) *PiRuntime {
	rt := NewPiRuntime(config, logger)
	if readyTimeout > 0 {
		rt.readyTimeout = readyTimeout
	}
	return rt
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
		r.terminate()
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
	r.doneCh = make(chan struct{})
	r.reapedCh = make(chan struct{})
	doneCh := r.doneCh
	proc, stdin, stdout, stderr, err := r.launchProcess(ctx)
	if err != nil {
		r.startErr = err
		r.setStateLocked(PiStateUnhealthy, PiErrStartFailed)
		r.signalDoneLocked()
		r.mu.Unlock()
		return doneCh, nil
	}
	r.proc = proc
	r.stdin = stdin
	r.mu.Unlock()

	go r.readLoop(stdout)
	go r.discardStderr(stderr)
	go r.waitLoop(proc)
	r.runStartupTimer()

	return doneCh, nil
}

func (r *PiRuntime) runStartupTimer() {
	timer := time.NewTimer(r.readyTimeout)
	go func() {
		select {
		case <-r.doneCh:
			timer.Stop()
		case <-timer.C:
			r.mu.Lock()
			if r.state == PiStateStarting {
				r.startErr = errors.New("pi sidecar ready timeout")
				r.setStateLocked(PiStateUnhealthy, PiErrReadyTimeout)
				r.signalDoneLocked()
				proc := r.proc
				r.mu.Unlock()
				r.killProcess(proc)
				return
			}
			r.mu.Unlock()
		}
	}()
}

func (r *PiRuntime) launchProcess(ctx context.Context) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
	cmd := exec.CommandContext(ctx, r.config.PiNodePath, r.config.PiBridgePath)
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

func (r *PiRuntime) readLoop(stdout io.ReadCloser) {
	defer stdout.Close()
	scanner := bufio.NewScanner(stdout)
	buf := make([]byte, 0, 4096)
	scanner.Buffer(buf, piMaxLineBytes)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		r.handleFrame(line)
	}
	if err := scanner.Err(); err != nil {
		r.logger.Warn("pi stdout read error", zap.Error(err))
	}
	r.mu.Lock()
	if r.state == PiStateReady {
		r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
	} else if r.state == PiStateStarting {
		if r.startErr == nil {
			r.startErr = errors.New("pi stdout closed during startup")
		}
		r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
	}
	r.signalDoneLocked()
	r.mu.Unlock()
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

func (r *PiRuntime) handleFrame(data []byte) {
	var frame piFrame
	if err := json.Unmarshal(data, &frame); err != nil {
		r.logger.Warn("pi malformed frame", zap.Error(err))
		r.mu.Lock()
		if r.state == PiStateStarting {
			r.terminateStartupLocked(errors.New("pi malformed frame during startup"), PiErrReadyInvalid)
		}
		r.mu.Unlock()
		return
	}
	switch frame.Kind {
	case "ready":
		r.handleReady(frame)
	case "result", "error":
		r.deliverPending(frame.ID, frame)
	case "event":
		r.logger.Debug("pi event", zap.String("event", frame.Event))
	default:
		r.logger.Warn("pi unknown frame kind", zap.String("kind", frame.Kind))
	}
}

func (r *PiRuntime) handleReady(frame piFrame) {
	r.mu.Lock()
	defer r.mu.Unlock()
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
	r.signalDoneLocked()
	r.logger.Info("pi sidecar ready", zap.String("sdkVersion", frame.SDKVersion))
}

func (r *PiRuntime) validateReadyLocked(frame piFrame) bool {
	caps := frame.Capabilities
	if caps == nil {
		return false
	}
	return frame.ProtocolVersion == piProtocolVersion &&
		frame.SDKVersion == piExpectedSDKVersion &&
		caps.Health == true && caps.Chat == false && caps.Events == false && caps.Direct == false &&
		caps.SDKPackage == piSDKPackage &&
		caps.SDKVersion == piExpectedSDKVersion &&
		caps.ProtocolVersion == piProtocolVersion
}

func (r *PiRuntime) terminateStartupLocked(err error, cat PiErrorCategory) {
	r.startErr = err
	r.setStateLocked(PiStateUnhealthy, cat)
	r.signalDoneLocked()
	r.killProcess(r.proc)
}

func (r *PiRuntime) deliverPending(id string, frame piFrame) {
	if id == "" {
		return
	}
	r.mu.Lock()
	pending := r.pending[id]
	r.mu.Unlock()
	if pending != nil {
		select {
		case pending.ch <- frame:
		default:
		}
	}
}

func (r *PiRuntime) writeRequest(ctx context.Context, id string, method string, path string) (piFrame, error) {
	payload := map[string]any{
		"type":   "request",
		"id":     id,
		"method": method,
		"path":   path,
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
	pending := &piPending{ch: make(chan piFrame, 1)}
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
		return frame, nil
	case <-reqCtx.Done():
		return piFrame{}, fmt.Errorf("pi request canceled: %w", reqCtx.Err())
	}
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

func (r *PiRuntime) waitLoop(proc *exec.Cmd) {
	err := proc.Wait()
	r.mu.Lock()
	if r.proc == proc {
		r.proc = nil
		r.stdin = nil
	}
	wasReady := r.state == PiStateReady
	if r.state == PiStateStarting && r.startErr == nil {
		r.startErr = errors.New("pi exited during startup")
		r.setStateLocked(PiStateUnhealthy, PiErrStartExpired)
	}
	r.failPendingLocked("pi process exited")
	if wasReady && r.state != PiStateStopped {
		r.setStateLocked(PiStateUnhealthy, PiErrUnavailable)
	}
	r.signalDoneLocked()
	r.mu.Unlock()
	r.markReaped()
	if err != nil && !strings.Contains(err.Error(), "signal: killed") {
		r.logger.Warn("pi process exited", zap.String("category", string(PiErrUnavailable)))
	}
}

func (r *PiRuntime) markReaped() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.reapedCh != nil {
		select {
		case <-r.reapedCh:
		default:
			close(r.reapedCh)
		}
	}
}

// Stop terminates the sidecar. Idempotent. Waits boundedly for reap.
func (r *PiRuntime) Stop() {
	if r.stopped.Swap(true) {
		return
	}
	r.mu.Lock()
	r.closeStdinLocked()
	proc := r.proc
	r.failPendingLocked("pi stopped")
	r.setStateLocked(PiStateStopped, PiErrNone)
	reapedCh := r.reapedCh
	r.mu.Unlock()

	if proc != nil && proc.Process != nil {
		_ = proc.Process.Kill()
	}
	if reapedCh != nil {
		select {
		case <-reapedCh:
		case <-time.After(piStopTimeout):
			r.logger.Warn("pi process did not exit in time")
		}
	}
}

func (r *PiRuntime) terminate() {
	r.mu.Lock()
	proc := r.proc
	r.failPendingLocked("pi terminated")
	r.mu.Unlock()
	r.killProcess(proc)
}

func (r *PiRuntime) killProcess(proc *exec.Cmd) {
	if proc == nil || proc.Process == nil {
		return
	}
	_ = proc.Process.Kill()
}

func (r *PiRuntime) closeStdinLocked() {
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

func (r *PiRuntime) setStateLocked(state PiRuntimeState, errCat PiErrorCategory) {
	r.state = state
	if errCat == PiErrNone {
		r.errCat = PiErrNone
	} else {
		r.errCat = errCat
	}
}

func (r *PiRuntime) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	switch {
	case request.Method == http.MethodGet && request.Path == "/cm/backend-capabilities":
		return r.handleCapabilities(ctx, request)
	case request.Method == http.MethodGet && request.Path == "/global/health":
		return r.handleHealth(ctx, request)
	default:
		return protocol.Envelope{
			ID:     request.ID,
			Type:   protocol.MessageTypeResponse,
			Status: http.StatusNotImplemented,
			OK:     false,
			Error:  "pi backend does not support this request",
		}, nil
	}
}

func (r *PiRuntime) handleCapabilities(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if !r.IsReady() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi runtime is unavailable"}, nil
	}
	frame, err := r.writeRequest(ctx, request.ID, http.MethodGet, "/cm/backend-capabilities")
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi capabilities unavailable"}, nil
	}
	return r.envelopeFromFrame(request.ID, frame), nil
}

func (r *PiRuntime) handleHealth(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if !r.IsReady() {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi runtime is unavailable"}, nil
	}
	frame, err := r.writeRequest(ctx, request.ID, http.MethodGet, "/global/health")
	if err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "pi health unavailable"}, nil
	}
	return r.envelopeFromFrame(request.ID, frame), nil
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
