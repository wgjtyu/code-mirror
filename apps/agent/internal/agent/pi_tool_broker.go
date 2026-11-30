package agent

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	piMaxActiveToolRequests   = 32
	piToolFileLimit           = 4 << 20
	piToolContentLimit        = 1 << 20
	piToolOutputLimit         = 32 << 10
	piToolShellDefaultTimeout = 120 * time.Second
	piToolShellMinTimeoutMS   = 1
	piApprovalReviewPolicy    = "balanced-v2"
	piDecisionTombstoneMax    = 256
)

type piToolEdit struct {
	OldText string `json:"oldText"`
	NewText string `json:"newText"`
}

type piToolInput struct {
	Path    string       `json:"path,omitempty"`
	Content string       `json:"content,omitempty"`
	Edits   []piToolEdit `json:"edits,omitempty"`
	Command string       `json:"command,omitempty"`
	Offset  *int         `json:"offset,omitempty"`
	Limit   *int         `json:"limit,omitempty"`
	Timeout *int         `json:"timeout,omitempty"`
}

type piToolRequest struct {
	ID        string
	SessionID string
	CWD       string
	Tool      string
	Input     piToolInput
}

type piToolExecution struct {
	gen       int64
	sessionID string
	cwd       string
	cancel    context.CancelFunc
}

type piToolSessionScope struct {
	cwd      string
	identity string
	info     os.FileInfo
}

// piApprovalAnswer 是用户审批结果。附言只用于本次工具结果，不进入授权范围。
type piApprovalAnswer struct {
	decision string
	note     string
}

type piPendingApproval struct {
	approval     protocol.PiApproval
	cwd          string
	toolID       string
	scope        string
	workspaceID  string
	decision     chan piApprovalAnswer
	responseDone chan struct{}
}

type piApprovalCursorState struct {
	epoch    string
	sequence uint64
}

type piApprovalSessionKey struct {
	sessionID string
	cwd       string
}

func newPiApprovalSessionKey(sessionID, cwd string) piApprovalSessionKey {
	return piApprovalSessionKey{sessionID: sessionID, cwd: cwd}
}

type piApprovalDecisionTombstone struct {
	sessionID string
	cwd       string
	decision  string
}

type piApprovalReviewResult struct {
	Decision   string `json:"decision"`
	Reason     string `json:"reason"`
	ProviderID string `json:"providerId"`
	ModelID    string `json:"modelId"`
	Policy     string `json:"policy"`
}

type piResolvedToolPath struct {
	target string
	anchor string
	info   os.FileInfo
}

type piBoundToolPath struct {
	resolved piResolvedToolPath
	root     *os.Root
	rootPath string
	rootInfo os.FileInfo
	name     string
	file     *os.File
}

func decodeReverseToolFrame(data []byte) (piFrame, bool, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return piFrame{}, false, nil
	}
	var kind, typ string
	_ = json.Unmarshal(fields["kind"], &kind)
	_ = json.Unmarshal(fields["type"], &typ)
	if kind != "tool_request" && typ != "tool_cancel" {
		if _, hasType := fields["type"]; hasType {
			return piFrame{}, true, errors.New("invalid reverse frame")
		}
		return piFrame{}, false, nil
	}
	if kind == "tool_request" {
		if err := expectSingleKey(fields, "kind", "id", "sessionId", "cwd", "tool", "input"); err != nil {
			return piFrame{}, true, errors.New("invalid tool request")
		}
		var outer struct {
			Kind      string          `json:"kind"`
			ID        string          `json:"id"`
			SessionID string          `json:"sessionId"`
			CWD       string          `json:"cwd"`
			Tool      string          `json:"tool"`
			Input     json.RawMessage `json:"input"`
		}
		if err := decodeJSONExact(&outer, data); err != nil || outer.Kind != "tool_request" || !validPiToolRequestID(outer.ID) || !validPiToolSessionID(outer.SessionID) || !validPiToolCWD(outer.CWD) {
			return piFrame{}, true, errors.New("invalid tool request")
		}
		input, err := decodePiToolInput(outer.Tool, outer.Input)
		if err != nil {
			return piFrame{}, true, errors.New("invalid tool request")
		}
		req := &piToolRequest{ID: outer.ID, SessionID: outer.SessionID, CWD: outer.CWD, Tool: outer.Tool, Input: input}
		return piFrame{Kind: "tool_request", ID: outer.ID, ToolRequest: req}, true, nil
	}
	if err := expectSingleKey(fields, "type", "id"); err != nil {
		return piFrame{}, true, errors.New("invalid tool cancel")
	}
	var cancel struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := decodeJSONExact(&cancel, data); err != nil || cancel.Type != "tool_cancel" || !validPiToolRequestID(cancel.ID) {
		return piFrame{}, true, errors.New("invalid tool cancel")
	}
	return piFrame{Kind: "tool_cancel", ID: cancel.ID}, true, nil
}

func decodePiToolInput(tool string, raw json.RawMessage) (piToolInput, error) {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) || hasDuplicateJSONKeys(raw) {
		return piToolInput{}, errors.New("invalid input")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return piToolInput{}, errors.New("invalid input")
	}
	requiredString := func(name string, max int, allowEmpty bool) (string, error) {
		value, ok := fields[name]
		if !ok || bytes.Equal(value, []byte("null")) {
			return "", errors.New("missing input")
		}
		var text string
		if err := json.Unmarshal(value, &text); err != nil || (!allowEmpty && text == "") || len(text) > max || strings.ContainsRune(text, 0) || !utf8.ValidString(text) {
			return "", errors.New("invalid input")
		}
		return text, nil
	}
	decodeOptionalInt := func(name string, minimum, maximum int) (*int, error) {
		value, ok := fields[name]
		if !ok {
			return nil, nil
		}
		if bytes.Equal(value, []byte("null")) {
			return nil, errors.New("invalid input")
		}
		var number int
		if err := json.Unmarshal(value, &number); err != nil || number < minimum || number > maximum {
			return nil, errors.New("invalid input")
		}
		return &number, nil
	}
	var input piToolInput
	var err error
	switch tool {
	case protocol.PiApprovalToolRead:
		if _, ok := fields["path"]; !ok || !onlyRawKeys(fields, "path", "offset", "limit") {
			return input, errors.New("invalid input")
		}
		input.Path, err = requiredString("path", protocol.MaxPiApprovalPathBytes, false)
		if err == nil {
			input.Offset, err = decodeOptionalInt("offset", 0, 1_000_000)
		}
		if err == nil {
			input.Limit, err = decodeOptionalInt("limit", 0, 10_000)
		}
	case protocol.PiApprovalToolWrite:
		if err = expectSingleKey(fields, "path", "content"); err == nil {
			input.Path, err = requiredString("path", protocol.MaxPiApprovalPathBytes, false)
		}
		if err == nil {
			input.Content, err = requiredString("content", piToolContentLimit, true)
		}
	case protocol.PiApprovalToolEdit:
		if err = expectSingleKey(fields, "path", "edits"); err == nil {
			input.Path, err = requiredString("path", protocol.MaxPiApprovalPathBytes, false)
		}
		if err == nil {
			if bytes.Equal(fields["edits"], []byte("null")) || hasDuplicateJSONKeys(fields["edits"]) || json.Unmarshal(fields["edits"], &input.Edits) != nil || len(input.Edits) == 0 || len(input.Edits) > 128 {
				err = errors.New("invalid input")
			}
		}
		if err == nil {
			total := 0
			var rawEdits []json.RawMessage
			if json.Unmarshal(fields["edits"], &rawEdits) != nil || len(rawEdits) != len(input.Edits) {
				err = errors.New("invalid input")
			} else {
				for i, edit := range input.Edits {
					var editFields map[string]json.RawMessage
					if json.Unmarshal(rawEdits[i], &editFields) != nil || expectSingleKey(editFields, "oldText", "newText") != nil || edit.OldText == "" || strings.ContainsRune(edit.OldText, 0) || strings.ContainsRune(edit.NewText, 0) || !utf8.ValidString(edit.OldText) || !utf8.ValidString(edit.NewText) {
						err = errors.New("invalid input")
						break
					}
					total += len(edit.OldText) + len(edit.NewText)
					if total > piToolContentLimit {
						err = errors.New("invalid input")
						break
					}
				}
			}
		}
	case protocol.PiApprovalToolBash:
		if !onlyRawKeys(fields, "command", "timeout") {
			return input, errors.New("invalid input")
		}
		input.Command, err = requiredString("command", protocol.MaxPiApprovalCommandBytes, false)
		if err == nil {
			input.Timeout, err = decodeOptionalInt("timeout", piToolShellMinTimeoutMS, int(^uint(0)>>1))
		}
		if err == nil && input.Timeout != nil {
			// 仅拒绝 time.Duration 无法准确表达的值，不施加产品级超时上限。
			timeout := time.Duration(*input.Timeout) * time.Millisecond
			if timeout <= 0 || timeout/time.Millisecond != time.Duration(*input.Timeout) {
				err = errors.New("invalid input")
			}
		}
	default:
		return input, errors.New("invalid tool")
	}
	return input, err
}

func onlyRawKeys(fields map[string]json.RawMessage, allowed ...string) bool {
	set := make(map[string]struct{}, len(allowed))
	for _, key := range allowed {
		set[key] = struct{}{}
	}
	for key := range fields {
		if _, ok := set[key]; !ok {
			return false
		}
	}
	return true
}

func validPiToolRequestID(id string) bool {
	if len(id) <= len("pitr_") || len(id) > 128 || !strings.HasPrefix(id, "pitr_") {
		return false
	}
	for _, char := range id[len("pitr_"):] {
		if !(char >= 'a' && char <= 'z') && !(char >= 'A' && char <= 'Z') && !(char >= '0' && char <= '9') && char != '_' && char != '-' {
			return false
		}
	}
	return true
}

func validPiToolSessionID(id string) bool {
	return id != "" && len(id) <= protocol.MaxPiNativeIDBytes && !strings.ContainsAny(id, "\x00\n\r\t /\\")
}

func validPiToolPath(path string) bool {
	return path != "" && len(path) <= protocol.MaxPiApprovalPathBytes && utf8.ValidString(path) && !strings.ContainsRune(path, 0)
}

func validPiToolCWD(path string) bool {
	return validPiToolPath(path) && filepath.IsAbs(path) && filepath.Clean(path) == path
}

func (r *PiRuntime) handleToolRequest(req piToolRequest, pgen piGen) {
	r.mu.Lock()
	if r.procGen != pgen.gen || r.state != PiStateReady || r.caps == nil || !r.caps.WorkspaceMutationTools || !r.caps.ToolApprovals {
		r.mu.Unlock()
		return
	}
	if _, duplicate := r.toolRequests[req.ID]; duplicate {
		r.mu.Unlock()
		r.handleMalformedFrame(pgen)
		return
	}
	if len(r.toolRequests) >= piMaxActiveToolRequests {
		r.mu.Unlock()
		go r.writeToolResult(pgen.gen, req.ID, "", "", "tool_broker_busy")
		return
	}
	_, ok := r.sessionScopes[newPiApprovalSessionKey(req.SessionID, req.CWD)]
	if !ok {
		r.mu.Unlock()
		go r.writeToolResult(pgen.gen, req.ID, "", "", "tool_broker_unavailable")
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	r.toolRequests[req.ID] = &piToolExecution{gen: pgen.gen, sessionID: req.SessionID, cwd: req.CWD, cancel: cancel}
	r.mu.Unlock()
	go r.runToolRequest(ctx, req, pgen.gen)
}

func (r *PiRuntime) handleToolCancel(id string, gen int64) {
	r.mu.Lock()
	request := r.toolRequests[id]
	if request != nil && request.gen == gen {
		request.cancel()
	}
	r.mu.Unlock()
}

func (r *PiRuntime) runToolRequest(ctx context.Context, req piToolRequest, gen int64) {
	started := time.Now()
	note := ""
	output, code, detail := r.authorizeAndExecuteTool(ctx, req, &note)
	if ctx.Err() != nil {
		output, note, code, detail = "", "", "tool_canceled", ctx.Err().Error()
	}
	r.emitSensitiveToolDiagnostic(req, output, code, detail, started)
	r.mu.Lock()
	active := r.toolRequests[req.ID]
	if active == nil || active.gen != gen {
		r.mu.Unlock()
		return
	}
	delete(r.toolRequests, req.ID)
	current := r.procGen == gen && r.state == PiStateReady
	r.mu.Unlock()
	if current {
		r.writeToolResult(gen, req.ID, output, note, code)
	}
}

func (r *PiRuntime) authorizeAndExecuteTool(ctx context.Context, req piToolRequest, note *string) (output, code, detail string) {
	r.mu.Lock()
	scope, ok := r.sessionScopes[newPiApprovalSessionKey(req.SessionID, req.CWD)]
	stable := ok && r.toolSessionStableLocked(scope)
	r.mu.Unlock()
	if !stable {
		return "", "tool_broker_unavailable", "tool session scope is unavailable"
	}

	var target piResolvedToolPath
	var bound *piBoundToolPath
	var err error
	external := req.Tool == protocol.PiApprovalToolBash
	approvalScope := req.Input.Command
	if req.Tool != protocol.PiApprovalToolBash {
		target, err = resolvePiToolPath(req.CWD, req.Input.Path, req.Tool == protocol.PiApprovalToolWrite)
		if err != nil {
			return "", "tool_failed", err.Error()
		}
		external = !pathContainedNative(req.CWD, target.target)
		approvalScope = target.target
		bound, err = bindPiToolPath(scope, target, req.Tool, external)
		if err != nil {
			return "", "tool_failed", err.Error()
		}
		defer bound.Close()
	}
	if external {
		store, storeErr := r.ensurePiApprovalStore()
		if storeErr != nil {
			return "", "tool_broker_unavailable", storeErr.Error()
		}
		allowed, storeErr := store.IsAllowed(r.config.DeviceID, req.SessionID, req.CWD, scope.identity, req.Tool, approvalScope)
		if storeErr != nil {
			return "", "tool_broker_unavailable", storeErr.Error()
		}
		now := time.Now().UTC()
		audit := protocol.PiApprovalHistoryItem{
			ID: req.ID, SessionID: req.SessionID, Tool: req.Tool,
			Status: protocol.PiApprovalStatusPending, RequestedAt: now.Format(time.RFC3339Nano),
		}
		if req.Tool == protocol.PiApprovalToolBash {
			audit.Command = req.Input.Command
		} else {
			audit.Path = target.target
		}
		if allowed {
			audit.Decision = protocol.PiApprovalDecisionSession
			audit.DecisionSource = protocol.PiApprovalSourceSessionRule
			audit.Status = protocol.PiApprovalStatusRunning
			audit.DecidedAt, audit.StartedAt = audit.RequestedAt, audit.RequestedAt
		}
		if storeErr = store.RecordHistory(r.config.DeviceID, req.SessionID, req.CWD, audit); storeErr != nil {
			r.logger.Warn("pi approval history start failed", zap.String("requestID", req.ID), zap.Error(storeErr))
			return "", "tool_broker_unavailable", storeErr.Error()
		}
		defer func() {
			status := piApprovalAuditStatus(code)
			if err := store.CompleteHistory(r.config.DeviceID, req.ID, status, code, time.Now().UTC()); err != nil {
				r.logger.Warn("pi approval history completion failed", zap.String("requestID", req.ID), zap.Error(err))
			}
		}()
		// The reviewer selection is read per approval, so Agent settings can change
		// it without restarting the sidecar. Session rules still win.
		reviewerFeedback := ""
		reviewer := r.approvalReviewer()
		if !allowed && reviewer.Enabled {
			reviewStarted := time.Now()
			outcome, reason, reviewErr := r.reviewToolApproval(ctx, req, target.target, reviewer)
			reviewFinished := time.Now()
			if reviewErr != nil {
				outcome, reason = protocol.PiApprovalReviewError, piApprovalReviewErrorCode(reviewErr)
			}
			if err := store.RecordReview(r.config.DeviceID, req.ID, outcome, reviewer.ProviderID, reviewer.ModelID, piApprovalReviewPolicy, reason, reviewFinished.Sub(reviewStarted).Milliseconds(), reviewFinished.UTC()); err != nil {
				r.logger.Warn("pi approval review history failed", zap.String("requestID", req.ID), zap.Error(err))
				return "", "tool_broker_unavailable", err.Error()
			}
			switch outcome {
			case protocol.PiApprovalReviewAllow:
				allowed = true
			case protocol.PiApprovalReviewEscalate:
				// Only an explicit model escalation carries model-authored feedback
				// into the human approval. Internal reviewer error codes remain audit
				// metadata and are never presented as if the LLM wrote them.
				reviewerFeedback = reason
			}
			if ctx.Err() != nil {
				return "", "tool_canceled", ctx.Err().Error()
			}
		}
		if !allowed {
			answer, waitErr := r.waitForToolApproval(ctx, req, scope.identity, approvalScope, target.target, reviewerFeedback)
			if waitErr != nil {
				if errors.Is(waitErr, context.Canceled) {
					return "", "tool_canceled", waitErr.Error()
				}
				return "", "tool_broker_busy", waitErr.Error()
			}
			if answer.decision == protocol.PiApprovalDecisionReject {
				// 拒绝附言通过独立的 note 字段返回。bridge 会把它附加到固定错误码
				// 之后，模型因此能看到用户拒绝的原因。
				*note = answer.note
				return "", "approval_rejected", "approval was rejected"
			}
			*note = answer.note
		}
	}
	if ctx.Err() != nil {
		return "", "tool_canceled", ctx.Err().Error()
	}
	r.mu.Lock()
	scope, ok = r.sessionScopes[newPiApprovalSessionKey(req.SessionID, req.CWD)]
	stable = ok && r.toolSessionStableLocked(scope)
	r.mu.Unlock()
	if !stable {
		return "", "tool_broker_unavailable", "tool session scope changed"
	}
	if req.Tool != protocol.PiApprovalToolBash {
		rechecked, recheckErr := resolvePiToolPath(req.CWD, req.Input.Path, req.Tool == protocol.PiApprovalToolWrite)
		if recheckErr != nil {
			return "", "tool_failed", recheckErr.Error()
		}
		if rechecked.target != target.target {
			return "", "tool_failed", "tool path changed before execution"
		}
		if revalidateErr := bound.revalidate(rechecked); revalidateErr != nil {
			return "", "tool_failed", revalidateErr.Error()
		}
	}
	switch req.Tool {
	case protocol.PiApprovalToolRead:
		output, err = executePiRead(bound.file, req.Input.Offset, req.Input.Limit)
	case protocol.PiApprovalToolWrite:
		err = atomicPiWrite(bound.root, bound.name, []byte(req.Input.Content), 0, target.info)
		output = "ok"
	case protocol.PiApprovalToolEdit:
		err = executePiEdit(bound, req.Input.Edits)
		output = "ok"
	case protocol.PiApprovalToolBash:
		output, err = executePiShell(ctx, req.CWD, req.Input.Command, req.Input.Timeout)
	}
	if err != nil {
		if ctx.Err() != nil {
			return output, "tool_canceled", ctx.Err().Error()
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return output, "tool_timed_out", err.Error()
		}
		return output, "tool_failed", err.Error()
	}
	return output, "", ""
}

func (r *PiRuntime) emitSensitiveToolDiagnostic(req piToolRequest, output, code, detail string, started time.Time) {
	if !r.config.AllowSensitiveLogUpload || r.diagnostics == nil {
		return
	}
	inputJSON, err := json.Marshal(req.Input)
	if err != nil {
		inputJSON = []byte(`{"serializationError":"failed to encode tool input"}`)
	}
	input := truncateDiagnosticText(string(inputJSON), protocol.MaxAgentDiagnosticInputBytes)
	output = truncateDiagnosticText(output, protocol.MaxAgentDiagnosticOutputBytes)
	detail = truncateDiagnosticText(detail, protocol.MaxAgentDiagnosticErrorBytes)
	outcome := protocol.AgentDiagnosticOutcomeSucceeded
	var category *protocol.AgentDiagnosticErrorCategory
	var errorCode *string
	if code != "" {
		outcome = protocol.AgentDiagnosticOutcomeFailed
		mapped := protocol.AgentDiagnosticErrorFailed
		switch code {
		case "tool_canceled":
			outcome, mapped = protocol.AgentDiagnosticOutcomeCanceled, protocol.AgentDiagnosticErrorCanceled
		case "tool_timed_out":
			outcome, mapped = protocol.AgentDiagnosticOutcomeTimedOut, protocol.AgentDiagnosticErrorTimedOut
		case "approval_rejected":
			outcome, mapped = protocol.AgentDiagnosticOutcomeRejected, protocol.AgentDiagnosticErrorRejected
		case "tool_broker_unavailable":
			outcome, mapped = protocol.AgentDiagnosticOutcomeUnavailable, protocol.AgentDiagnosticErrorUnavailable
		}
		category = &mapped
		code = truncateDiagnosticText(code, protocol.MaxAgentDiagnosticErrorCodeBytes)
		errorCode = &code
	}
	r.diagnostics.Emit(protocol.AgentDiagnostic{
		Event:           protocol.AgentDiagnosticEventPiTool,
		Outcome:         outcome,
		DurationMS:      diagnosticDuration(started),
		ErrorCategory:   category,
		NativeSessionID: &req.SessionID,
		CWD:             &req.CWD,
		Tool:            &req.Tool,
		Input:           &input,
		Output:          optionalDiagnosticText(output),
		ErrorCode:       errorCode,
		ErrorDetail:     optionalDiagnosticText(detail),
	})
}

func optionalDiagnosticText(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func truncateDiagnosticText(value string, limit int) string {
	if len(value) <= limit {
		return value
	}
	const suffix = "...[truncated]"
	cut := limit - len(suffix)
	for cut > 0 && !utf8.RuneStart(value[cut]) {
		cut--
	}
	return value[:cut] + suffix
}

// piApprovalReviewerSettings is the live Pi approval reviewer configuration
// stored on a running PiRuntime. It is replaced by SetApprovalReviewer when
// Agent settings change, so the reviewer can be reconfigured without restarting
// the tunnel or the sidecar.
//
// No field is persisted here: the Agent configuration file stays the single
// source of truth, and a replacement router rebuilds this value from config.
type piApprovalReviewerSettings struct {
	Enabled    bool
	ProviderID string
	ModelID    string
	Timeout    time.Duration
	// MaxConcurrent and MaxQueued configure the sidecar slot pool through
	// limits.set. They are Agent settings, not reviewer output, and they apply
	// to approval.review and model.catalog alike.
	MaxConcurrent int
	MaxQueued     int
}

// approvalReviewer returns the current reviewer configuration. Callers take one
// snapshot per approval so the request, timeout, response validation, and audit
// record all describe the same reviewer.
func (r *PiRuntime) approvalReviewer() piApprovalReviewerSettings {
	r.reviewerMu.RLock()
	defer r.reviewerMu.RUnlock()
	return r.reviewer
}

// SetApprovalReviewer replaces the live reviewer configuration and applies the
// side-operation limits to the running sidecar. An enabled reviewer must name a
// valid model reference, and an invalid replacement leaves the previous
// selection untouched. The reviewer only influences the next single approval;
// this never grants or refreshes a session rule. A limit update is best effort:
// a missing or older sidecar keeps its current bounds.
func (r *PiRuntime) SetApprovalReviewer(enabled bool, providerID, modelID string, timeoutSeconds, maxConcurrent, maxQueued int) error {
	if enabled {
		if err := (protocol.PiModelRef{ProviderID: providerID, ModelID: modelID}).Validate(); err != nil {
			return fmt.Errorf("invalid Pi approval reviewer model: %w", err)
		}
	}
	timeoutSeconds, err := normalizePiApprovalReviewerTimeoutSeconds(timeoutSeconds)
	if err != nil {
		return err
	}
	maxConcurrent, err = normalizePiApprovalReviewerMaxConcurrent(maxConcurrent)
	if err != nil {
		return err
	}
	maxQueued, err = normalizePiApprovalReviewerMaxQueued(maxQueued)
	if err != nil {
		return err
	}
	r.reviewerMu.Lock()
	r.reviewer = piApprovalReviewerSettings{
		Enabled:       enabled,
		ProviderID:    providerID,
		ModelID:       modelID,
		Timeout:       time.Duration(timeoutSeconds) * time.Second,
		MaxConcurrent: maxConcurrent,
		MaxQueued:     maxQueued,
	}
	r.reviewerMu.Unlock()
	// Best effort: the persisted config already changed, and every later runtime
	// start reapplies the limits after ready.
	ctx, cancel := context.WithTimeout(context.Background(), piLimitsApplyTimeout)
	defer cancel()
	if err := r.applySideOperationLimits(ctx); err != nil {
		r.logger.Warn("pi side operation limits update failed", zap.Error(err))
	}
	return nil
}

// applySideOperationLimits pushes the live side-operation limits to a
// pi-bridge.v10-or-newer sidecar. It is a no-op for a stopped runtime or an
// older sidecar that does not define limits.set. The exact response is
// validated so a mismatched sidecar never silently keeps different bounds.
func (r *PiRuntime) applySideOperationLimits(ctx context.Context) error {
	r.mu.Lock()
	supportsLimits := r.caps != nil && (r.caps.ProtocolVersion == piProtocolVersion || r.caps.ProtocolVersion == piTokenSpeedProtocolVersion || r.caps.ProtocolVersion == piContextUsageProtocolVersion)
	available := r.state == PiStateReady && supportsLimits
	r.mu.Unlock()
	if !available {
		return nil
	}
	reviewer := r.approvalReviewer()
	params, err := json.Marshal(map[string]int{
		"maxConcurrent": reviewer.MaxConcurrent,
		"maxQueued":     reviewer.MaxQueued,
	})
	if err != nil {
		return err
	}
	id, err := randomPiID("pilm_")
	if err != nil {
		return err
	}
	frame, err := r.writeRequest(ctx, id, piSideOperationLimitsOperation, params)
	if err != nil {
		return err
	}
	if frame.Kind != "result" || !frame.Ok || frame.Status != http.StatusOK {
		return errors.New("pi side operation limits rejected")
	}
	var applied struct {
		MaxConcurrent int `json:"maxConcurrent"`
		MaxQueued     int `json:"maxQueued"`
	}
	if err := decodeJSONExact(&applied, frame.Body); err != nil {
		return fmt.Errorf("invalid side operation limits response: %w", err)
	}
	if applied.MaxConcurrent != reviewer.MaxConcurrent || applied.MaxQueued != reviewer.MaxQueued {
		return errors.New("side operation limits response mismatch")
	}
	return nil
}

func (r *PiRuntime) reviewToolApproval(ctx context.Context, req piToolRequest, target string, reviewer piApprovalReviewerSettings) (string, string, error) {
	params := map[string]any{
		"cwd": req.CWD, "sessionId": req.SessionID, "providerId": reviewer.ProviderID,
		"modelId": reviewer.ModelID, "tool": req.Tool, "policy": piApprovalReviewPolicy,
	}
	if req.Tool == protocol.PiApprovalToolBash {
		params["command"] = req.Input.Command
	} else {
		params["path"] = target
	}
	return r.invokeApprovalReview(ctx, params, reviewer)
}

// ReviewExternalApproval 为外部后端（如 Antigravity）复用 Pi 审批审查器。
// 每次调用读取最新实时配置，不创建会话规则，失败一律 fail-closed 交给人工。
func (r *PiRuntime) ReviewExternalApproval(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult {
	reviewer := r.approvalReviewer()
	if !reviewer.Enabled {
		return agyApprovalReviewResult{Enabled: false}
	}
	params := map[string]any{
		"cwd": req.CWD, "sessionId": req.SessionID, "providerId": reviewer.ProviderID,
		"modelId": reviewer.ModelID, "tool": req.Tool, "policy": piApprovalReviewPolicy,
		"transcript": req.Transcript,
	}
	if req.Tool == protocol.PiApprovalToolBash {
		params["command"] = req.Command
	} else {
		params["path"] = req.Path
	}
	started := time.Now()
	outcome, reason, err := r.invokeApprovalReview(ctx, params, reviewer)
	durationMs := time.Since(started).Milliseconds()
	if err != nil {
		outcome, reason = protocol.PiApprovalReviewError, piApprovalReviewErrorCode(err)
	}
	return agyApprovalReviewResult{
		Enabled:    true,
		Outcome:    outcome,
		Reason:     reason,
		ProviderID: reviewer.ProviderID,
		ModelID:    reviewer.ModelID,
		Policy:     piApprovalReviewPolicy,
		DurationMs: durationMs,
	}
}

// ApprovalStore 暴露 Pi 运行时持有的本地审批审计库，供 Antigravity 共享单连接写入。
func (r *PiRuntime) ApprovalStore() (*PiApprovalStore, error) {
	return r.ensurePiApprovalStore()
}

func (r *PiRuntime) invokeApprovalReview(ctx context.Context, params map[string]any, reviewer piApprovalReviewerSettings) (string, string, error) {
	r.mu.Lock()
	available := r.state == PiStateReady && r.caps != nil && r.caps.ModelInvocation
	r.mu.Unlock()
	if !available {
		return "", "", errors.New("reviewer_unavailable")
	}
	body, err := json.Marshal(params)
	if err != nil {
		return "", "", err
	}
	id, err := randomPiID("pirv_")
	if err != nil {
		return "", "", err
	}
	reviewCtx, cancel := context.WithTimeout(ctx, reviewer.Timeout)
	defer cancel()
	frame, err := r.writeRequest(reviewCtx, id, "approval.review", body)
	if err != nil {
		return "", "", err
	}
	if frame.Kind != "result" || !frame.Ok || frame.Status != http.StatusOK || len(frame.Body) == 0 {
		var failure struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(frame.Body, &failure) == nil && isPiApprovalReviewerErrorCode(failure.Error) {
			return "", "", errors.New(failure.Error)
		}
		return "", "", errors.New("reviewer_failed")
	}
	var result piApprovalReviewResult
	if err := decodeJSONExact(&result, frame.Body); err != nil {
		return "", "", errors.New("reviewer_invalid_response")
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(frame.Body, &fields) != nil || expectSingleKey(fields, "decision", "reason", "providerId", "modelId", "policy") != nil {
		return "", "", errors.New("reviewer_invalid_response")
	}
	if result.Decision != protocol.PiApprovalReviewAllow && result.Decision != protocol.PiApprovalReviewReject && result.Decision != protocol.PiApprovalReviewEscalate {
		return "", "", errors.New("reviewer_invalid_response")
	}
	if result.ProviderID != reviewer.ProviderID || result.ModelID != reviewer.ModelID || result.Policy != piApprovalReviewPolicy || result.Reason == "" || len(result.Reason) > 1024 || strings.ContainsRune(result.Reason, '\x00') {
		return "", "", errors.New("reviewer_invalid_response")
	}
	if result.Decision == protocol.PiApprovalReviewReject {
		// Older sidecars allowed reject. Never grant that model response denial
		// authority: normalize it to a human escalation and preserve its reason as
		// reviewer feedback. New sidecars reject this output at their parser.
		return protocol.PiApprovalReviewEscalate, result.Reason, nil
	}
	return result.Decision, result.Reason, nil
}

var piApprovalReviewerErrorCodes = map[string]struct{}{
	"reviewer_unavailable":          {}, // legacy sidecar
	"reviewer_failed":               {}, // legacy sidecar / unknown failure
	"reviewer_invalid_response":     {},
	"reviewer_runtime_unavailable":  {},
	"reviewer_model_unavailable":    {},
	"reviewer_model_conflict":       {},
	"reviewer_auth_failed":          {},
	"reviewer_rate_limited":         {},
	"reviewer_provider_unavailable": {},
	"reviewer_provider_timed_out":   {},
	"reviewer_network_failed":       {},
	"reviewer_extension_failed":     {},
	"reviewer_provider_failed":      {},
	"reviewer_capacity_limited":     {},
	"reviewer_transport_failed":     {},
}

func isPiApprovalReviewerErrorCode(code string) bool {
	_, ok := piApprovalReviewerErrorCodes[code]
	return ok
}

func piApprovalReviewErrorCode(err error) string {
	if errors.Is(err, context.Canceled) {
		return "reviewer_canceled"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "reviewer_timed_out"
	}
	message := err.Error()
	for code := range piApprovalReviewerErrorCodes {
		if strings.Contains(message, code) {
			return code
		}
	}
	// A failure before a structured sidecar result is a local bridge transport
	// failure. Keep the raw error out of audit history while distinguishing it
	// from provider/model failures returned by a current sidecar.
	return "reviewer_transport_failed"
}

func piApprovalAuditStatus(code string) string {
	switch code {
	case "":
		return protocol.PiApprovalStatusSucceeded
	case "tool_canceled":
		return protocol.PiApprovalStatusCanceled
	case "tool_timed_out":
		return protocol.PiApprovalStatusTimedOut
	case "approval_rejected":
		return protocol.PiApprovalStatusRejected
	case "approval_expired":
		return protocol.PiApprovalStatusExpired
	default:
		return protocol.PiApprovalStatusFailed
	}
}

func (r *PiRuntime) waitForToolApproval(ctx context.Context, req piToolRequest, workspaceID, scope, target, reviewerFeedback string) (piApprovalAnswer, error) {
	now := time.Now().UTC()
	id, err := randomPiID(protocol.PiApprovalIDPrefix)
	if err != nil {
		return piApprovalAnswer{}, err
	}
	approval := protocol.PiApproval{ID: id, SessionID: req.SessionID, Tool: req.Tool, ReviewerFeedback: reviewerFeedback, CreatedAt: now.Format(time.RFC3339Nano)}
	if req.Tool == protocol.PiApprovalToolBash {
		approval.Command = req.Input.Command
	} else {
		approval.Path = target
	}
	if err := approval.Validate(); err != nil {
		return piApprovalAnswer{}, err
	}
	pending := &piPendingApproval{approval: approval, cwd: req.CWD, toolID: req.ID, scope: scope, workspaceID: workspaceID, decision: make(chan piApprovalAnswer, 1), responseDone: make(chan struct{})}
	r.mu.Lock()
	if len(r.approvals) >= piMaxActiveToolRequests {
		r.mu.Unlock()
		return piApprovalAnswer{}, errors.New("too many approvals")
	}
	r.approvals[id] = pending
	r.emitApprovalSnapshotLocked(req.SessionID, req.CWD)
	r.emitApprovalIndexSnapshotLocked()
	r.mu.Unlock()
	// 新待审批上报（ADR-0099）：Cloud 用它给不在场的用户推送。
	if r.piNotify != nil {
		r.piNotify.EmitApprovalPending(req.CWD, req.SessionID, id)
	}
	select {
	case answer := <-pending.decision:
		return answer, nil
	case <-ctx.Done():
		r.removePendingApproval(id, pending)
		return piApprovalAnswer{}, context.Canceled
	}
}

func (r *PiRuntime) removePendingApproval(id string, pending *piPendingApproval) {
	r.mu.Lock()
	if r.approvals[id] == pending {
		delete(r.approvals, id)
		close(pending.responseDone)
		r.emitApprovalSnapshotLocked(pending.approval.SessionID, pending.cwd)
		r.emitApprovalIndexSnapshotLocked()
	}
	r.mu.Unlock()
}

func (r *PiRuntime) piApprovalAllowed(req piToolRequest, workspaceID, scope string) (bool, error) {
	store, err := r.ensurePiApprovalStore()
	if err != nil {
		return false, err
	}
	return store.IsAllowed(r.config.DeviceID, req.SessionID, req.CWD, workspaceID, req.Tool, scope)
}

func (r *PiRuntime) ensurePiApprovalStore() (*PiApprovalStore, error) {
	r.approvalStoreMu.Lock()
	defer r.approvalStoreMu.Unlock()
	if r.config.DeviceID == "" {
		return nil, errors.New("device identity unavailable")
	}
	if r.approvalStoreOpened {
		return r.approvalStore, r.approvalStoreErr
	}
	r.approvalStoreOpened = true
	var store *PiApprovalStore
	var err error
	if r.config.PiApprovalDBPath != "" {
		store, err = openPiApprovalStore(r.config.PiApprovalDBPath)
	} else {
		store, err = OpenPiApprovalStore()
	}
	if err == nil {
		_, err = store.PruneOtherDevices(r.config.DeviceID)
	}
	if err != nil {
		if store != nil {
			_ = store.Close()
		}
		// 不缓存失败状态：数据库可能只是被短暂占用，下一次工具调用应重试。
		// 同时记录原因，避免 bash 只看到 tool_broker_unavailable 而无法定位。
		r.approvalStoreOpened = false
		r.approvalStoreErr = err
		r.logger.Warn("pi approval store unavailable", zap.Error(err))
		return nil, err
	}
	r.approvalStore = store
	r.approvalStoreErr = nil
	return store, nil
}

func (r *PiRuntime) handleApprovalCommand(request protocol.Envelope, cmd protocol.PiAgentCommand) (protocol.Envelope, bool) {
	if cmd.Operation != protocol.PiOpApprovalList && cmd.Operation != protocol.PiOpApprovalRespond && cmd.Operation != protocol.PiOpApprovalClear && cmd.Operation != protocol.PiOpApprovalHistory {
		return protocol.Envelope{}, false
	}
	response := protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse}
	switch cmd.Operation {
	case protocol.PiOpApprovalList:
		r.mu.Lock()
		result := r.approvalListLocked(cmd.NativeID, cmd.Cwd)
		r.mu.Unlock()
		response.Status, response.OK = http.StatusOK, true
		response.Body, _ = json.Marshal(result)
	case protocol.PiOpApprovalRespond:
		status, err := r.respondApproval(cmd.NativeID, cmd.Cwd, cmd.ApprovalID, cmd.Decision, cmd.Note)
		response.Status = status
		response.OK = err == nil
		if err != nil {
			response.Error = err.Error()
		} else {
			response.Body, _ = json.Marshal(protocol.PiApprovalRespondResult{Ok: true, ApprovalID: cmd.ApprovalID})
		}
	case protocol.PiOpApprovalHistory:
		store, err := r.ensurePiApprovalStore()
		var result protocol.PiApprovalHistoryResult
		if err == nil {
			result, err = store.ListHistory(r.config.DeviceID, cmd.NativeID, cmd.Cwd, cmd.Offset, cmd.Limit)
		}
		if err != nil {
			response.Status, response.OK, response.Error = http.StatusServiceUnavailable, false, "pi approval history unavailable"
		} else {
			response.Status, response.OK = http.StatusOK, true
			response.Body, _ = json.Marshal(result)
		}
	case protocol.PiOpApprovalClear:
		r.mu.Lock()
		store, err := r.ensurePiApprovalStore()
		if err == nil {
			_, err = store.ClearSession(r.config.DeviceID, cmd.NativeID, cmd.Cwd)
		}
		r.mu.Unlock()
		if err != nil {
			response.Status, response.OK, response.Error = http.StatusServiceUnavailable, false, "pi approval store unavailable"
		} else {
			r.mu.Lock()
			r.emitApprovalIndexSnapshotLocked()
			r.mu.Unlock()
			response.Status, response.OK = http.StatusOK, true
			response.Body, _ = json.Marshal(protocol.PiApprovalClearResult{Cleared: true})
		}
	}
	return response, true
}

func (r *PiRuntime) approvalListLocked(sessionID, cwd string) protocol.PiApprovalListResult {
	cursor := r.approvalCursorLocked(sessionID, cwd)
	approvals := make([]protocol.PiApproval, 0)
	for _, pending := range r.approvals {
		if pending.approval.SessionID == sessionID && pending.cwd == cwd {
			approvals = append(approvals, pending.approval)
		}
	}
	sort.Slice(approvals, func(i, j int) bool { return approvals[i].CreatedAt < approvals[j].CreatedAt })
	return protocol.PiApprovalListResult{Approvals: approvals, Cursor: protocol.PiApprovalCursor{Epoch: cursor.epoch, Sequence: cursor.sequence}}
}

func (r *PiRuntime) respondApproval(sessionID, cwd, id, decision, note string) (int, error) {
	if err := protocol.ValidatePiApprovalNote(note); err != nil {
		return http.StatusBadRequest, err
	}
	r.mu.Lock()
	if tombstone, ok := r.approvalDecisions[id]; ok {
		r.mu.Unlock()
		if tombstone.sessionID != sessionID || tombstone.cwd != cwd {
			return http.StatusNotFound, errors.New("approval not found")
		}
		if tombstone.decision != decision {
			return http.StatusConflict, errors.New("approval decision conflict")
		}
		return http.StatusOK, nil
	}
	pending := r.approvals[id]
	if pending == nil || pending.approval.SessionID != sessionID || pending.cwd != cwd {
		r.mu.Unlock()
		return http.StatusNotFound, errors.New("approval not found")
	}
	if decision == protocol.PiApprovalDecisionSession {
		store, err := r.ensurePiApprovalStore()
		if err == nil {
			err = store.AllowSession(r.config.DeviceID, sessionID, cwd, pending.workspaceID, pending.approval.Tool, pending.scope)
		}
		if err != nil {
			r.mu.Unlock()
			return http.StatusServiceUnavailable, errors.New("pi approval store unavailable")
		}
	}
	if r.config.DeviceID != "" {
		store, storeErr := r.ensurePiApprovalStore()
		if storeErr != nil {
			r.mu.Unlock()
			return http.StatusServiceUnavailable, errors.New("pi approval store unavailable")
		}
		if err := store.DecideHistory(r.config.DeviceID, pending.toolID, decision, protocol.PiApprovalSourceUser, time.Now().UTC()); err != nil {
			r.logger.Warn("pi approval decision history failed", zap.String("requestID", pending.toolID), zap.Error(err))
			r.mu.Unlock()
			return http.StatusServiceUnavailable, errors.New("pi approval history unavailable")
		}
	}
	delete(r.approvals, id)
	r.addApprovalTombstoneLocked(id, piApprovalDecisionTombstone{sessionID: sessionID, cwd: cwd, decision: decision})
	pending.decision <- piApprovalAnswer{decision: decision, note: note}
	close(pending.responseDone)
	r.emitApprovalSnapshotLocked(sessionID, cwd)
	r.emitApprovalIndexSnapshotLocked()
	r.mu.Unlock()
	return http.StatusOK, nil
}

func (r *PiRuntime) addApprovalTombstoneLocked(id string, tombstone piApprovalDecisionTombstone) {
	if _, exists := r.approvalDecisions[id]; !exists {
		r.approvalDecisionOrder = append(r.approvalDecisionOrder, id)
	}
	r.approvalDecisions[id] = tombstone
	for len(r.approvalDecisionOrder) > piDecisionTombstoneMax {
		oldest := r.approvalDecisionOrder[0]
		r.approvalDecisionOrder = r.approvalDecisionOrder[1:]
		delete(r.approvalDecisions, oldest)
	}
}

func (r *PiRuntime) approvalCursorLocked(sessionID, cwd string) *piApprovalCursorState {
	key := newPiApprovalSessionKey(sessionID, cwd)
	cursor := r.approvalCursors[key]
	if cursor == nil {
		epoch, err := randomPiID("")
		if err != nil {
			epoch = strings.Repeat("0", 32)
		}
		cursor = &piApprovalCursorState{epoch: epoch, sequence: 1}
		r.approvalCursors[key] = cursor
	}
	return cursor
}

func (r *PiRuntime) emitApprovalSnapshotLocked(sessionID, cwd string) {
	cursor := r.approvalCursorLocked(sessionID, cwd)
	if cursor.sequence < ^uint64(0) {
		cursor.sequence++
	}
	approvals := make([]protocol.PiApproval, 0)
	for _, pending := range r.approvals {
		if pending.approval.SessionID == sessionID && pending.cwd == cwd {
			approvals = append(approvals, pending.approval)
		}
	}
	sort.Slice(approvals, func(i, j int) bool { return approvals[i].CreatedAt < approvals[j].CreatedAt })
	event := protocol.PiApprovalEvent{Type: protocol.PiApprovalEventReplaced, SessionID: sessionID, Epoch: cursor.epoch, Sequence: cursor.sequence, Approvals: approvals}
	body, err := json.Marshal(event)
	if err != nil {
		return
	}
	// Keep cwd in the envelope so older strict Cloud decoders can still decode
	// the event body during a rolling upgrade.
	envelope := protocol.Envelope{Event: "pi-approval", ProjectPath: cwd, Body: body}
	for _, subscriber := range r.eventSubscribers {
		enqueuePiEvent(subscriber.events, envelope)
	}
}

func (r *PiRuntime) approvalIndexSnapshotLocked(advance bool) protocol.Envelope {
	if r.approvalIndexCursor == nil {
		epoch, err := randomPiID("")
		if err != nil {
			epoch = strings.Repeat("0", 32)
		}
		r.approvalIndexCursor = &piApprovalCursorState{epoch: epoch, sequence: 1}
	} else if advance && r.approvalIndexCursor.sequence < ^uint64(0) {
		r.approvalIndexCursor.sequence++
	}
	counts := make(map[piApprovalSessionKey]int)
	for _, pending := range r.approvals {
		counts[newPiApprovalSessionKey(pending.approval.SessionID, pending.cwd)]++
	}
	refs := make([]protocol.PiApprovalIndexRef, 0, len(counts))
	for key, pendingCount := range counts {
		refs = append(refs, protocol.PiApprovalIndexRef{SessionID: key.sessionID, Cwd: key.cwd, PendingCount: pendingCount})
	}
	sort.Slice(refs, func(i, j int) bool {
		if refs[i].Cwd != refs[j].Cwd {
			return refs[i].Cwd < refs[j].Cwd
		}
		return refs[i].SessionID < refs[j].SessionID
	})
	event := protocol.PiApprovalIndexEvent{
		Type: protocol.PiApprovalIndexEventReplaced, Epoch: r.approvalIndexCursor.epoch,
		Sequence: r.approvalIndexCursor.sequence, Refs: refs,
	}
	if err := event.Validate(); err != nil {
		r.logger.Warn("pi approval index rejected", zap.Error(err))
		return protocol.Envelope{Event: "pi.reset"}
	}
	body, err := json.Marshal(event)
	if err != nil {
		return protocol.Envelope{Event: "pi.reset"}
	}
	return protocol.Envelope{Event: "pi-approval-index", Body: body}
}

func (r *PiRuntime) emitApprovalIndexSnapshotLocked() {
	envelope := r.approvalIndexSnapshotLocked(true)
	for _, subscriber := range r.eventSubscribers {
		enqueueLatestPiIndex(subscriber, envelope)
	}
}

func enqueueLatestPiIndex(subscriber piEventSubscriber, envelope protocol.Envelope) {
	enqueueLatestPiSnapshot(subscriber.index, subscriber.events, envelope)
}

func enqueueLatestPiStatus(subscriber piEventSubscriber, envelope protocol.Envelope) {
	enqueueLatestPiSnapshot(subscriber.status, subscriber.events, envelope)
}

func enqueueLatestPiSnapshot(snapshot, fallback chan protocol.Envelope, envelope protocol.Envelope) {
	if snapshot == nil {
		enqueuePiEvent(fallback, envelope)
		return
	}
	select {
	case snapshot <- envelope:
	default:
		select {
		case <-snapshot:
		default:
		}
		snapshot <- envelope
	}
}

func enqueuePiEvent(events chan protocol.Envelope, envelope protocol.Envelope) {
	select {
	case events <- envelope:
	default:
		select {
		case <-events:
		default:
		}
		select {
		case events <- envelope:
		default:
		}
	}
}

func randomPiID(prefix string) (string, error) {
	buffer := make([]byte, 24)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return prefix + base64.RawURLEncoding.EncodeToString(buffer), nil
}

func (r *PiRuntime) registerToolSession(sessionID, cwd string) error {
	resolved, ok := canonicalizeContained(cwd, r.workspaceRoots)
	if !ok || resolved != cwd {
		return errors.New("invalid pi tool workspace")
	}
	workspace, err := os.Open(cwd)
	if err != nil {
		return errors.New("invalid pi tool workspace")
	}
	defer workspace.Close()
	info, err := workspace.Stat()
	if err != nil || !info.IsDir() {
		return errors.New("invalid pi tool workspace")
	}
	identity, err := piWorkspaceIdentity(workspace, info)
	if err != nil {
		return errors.New("invalid pi tool workspace")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for root, rootInfo := range r.workspaceRootInfos {
		current, statErr := os.Stat(root)
		if statErr != nil || !os.SameFile(rootInfo, current) {
			return errors.New("configured workspace changed")
		}
	}
	key := newPiApprovalSessionKey(sessionID, cwd)
	if existing, exists := r.sessionScopes[key]; exists {
		if !os.SameFile(existing.info, info) {
			store, storeErr := r.ensurePiApprovalStore()
			if storeErr == nil {
				_, storeErr = store.DeleteSession(r.config.DeviceID, sessionID, cwd)
			}
			delete(r.sessionScopes, key)
			if storeErr != nil {
				return errors.New("pi approval cleanup unavailable")
			}
			return errors.New("pi session workspace changed")
		}
		return nil
	}
	r.sessionScopes[key] = piToolSessionScope{cwd: cwd, identity: identity, info: info}
	return nil
}

func (r *PiRuntime) toolSessionStableLocked(scope piToolSessionScope) bool {
	resolved, err := filepath.EvalSymlinks(scope.cwd)
	if err != nil || filepath.Clean(resolved) != scope.cwd {
		return false
	}
	current, err := os.Stat(scope.cwd)
	if err != nil || !current.IsDir() || !os.SameFile(scope.info, current) {
		return false
	}
	for root, pinned := range r.workspaceRootInfos {
		currentRoot, statErr := os.Stat(root)
		if statErr != nil || !os.SameFile(pinned, currentRoot) {
			return false
		}
	}
	return true
}

func (r *PiRuntime) cleanupToolSession(sessionID, cwd string, deleteHistory bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.config.DeviceID != "" {
		store, err := r.ensurePiApprovalStore()
		if err != nil {
			return err
		}
		if deleteHistory {
			_, err = store.DeleteSession(r.config.DeviceID, sessionID, cwd)
		} else {
			_, err = store.ClearSession(r.config.DeviceID, sessionID, cwd)
		}
		if err != nil {
			return err
		}
	}
	delete(r.sessionScopes, newPiApprovalSessionKey(sessionID, cwd))
	for _, request := range r.toolRequests {
		if request.sessionID == sessionID && request.cwd == cwd {
			request.cancel()
		}
	}
	return nil
}

func (r *PiRuntime) abortToolRequestsLocked() {
	changed := make(map[piApprovalSessionKey]struct{})
	for _, request := range r.toolRequests {
		request.cancel()
	}
	clear(r.toolRequests)
	clear(r.sessionScopes)
	for id, pending := range r.approvals {
		delete(r.approvals, id)
		pending.decision <- piApprovalAnswer{decision: protocol.PiApprovalDecisionReject}
		close(pending.responseDone)
		changed[newPiApprovalSessionKey(pending.approval.SessionID, pending.cwd)] = struct{}{}
	}
	for key := range changed {
		r.emitApprovalSnapshotLocked(key.sessionID, key.cwd)
	}
	r.emitApprovalIndexSnapshotLocked()
}

func (r *PiRuntime) writeToolResult(gen int64, id, output, note, code string) {
	result := struct {
		Type   string `json:"type"`
		ID     string `json:"id"`
		OK     bool   `json:"ok"`
		Output string `json:"output,omitempty"`
		Note   string `json:"note,omitempty"`
		Error  string `json:"error,omitempty"`
	}{Type: "tool_result", ID: id, OK: code == "", Output: output, Note: note, Error: code}
	data, err := json.Marshal(result)
	if err != nil {
		return
	}
	data = append(data, '\n')
	r.mu.Lock()
	current := r.procGen == gen && r.state == PiStateReady
	r.mu.Unlock()
	if !current {
		return
	}
	r.writeMu.Lock()
	_ = r.writePipeLocked(data)
	r.writeMu.Unlock()
}

func resolvePiToolPath(cwd, requested string, write bool) (piResolvedToolPath, error) {
	if !validPiToolPath(requested) {
		return piResolvedToolPath{}, errors.New("invalid path")
	}
	lexical := requested
	if !filepath.IsAbs(lexical) {
		// Resolve relative paths against the session cwd even when they leave the
		// workspace. authorizeAndExecuteTool classifies the canonical target as
		// external and sends it through the normal approval flow; rejecting ../
		// here would bypass that flow while an equivalent absolute path works.
		lexical = filepath.Clean(filepath.Join(cwd, lexical))
	} else {
		lexical = filepath.Clean(lexical)
	}
	if info, err := os.Lstat(lexical); err == nil {
		resolved, err := filepath.EvalSymlinks(lexical)
		if err != nil {
			return piResolvedToolPath{}, err
		}
		resolved = filepath.Clean(resolved)
		info, err = os.Stat(resolved)
		if err != nil || !info.Mode().IsRegular() {
			return piResolvedToolPath{}, errors.New("target is not regular")
		}
		if !write && info.Size() > piToolFileLimit {
			return piResolvedToolPath{}, errors.New("target too large")
		}
		return piResolvedToolPath{target: resolved, info: info}, nil
	} else if !os.IsNotExist(err) || !write {
		return piResolvedToolPath{}, errors.New("target unavailable")
	}
	ancestor := lexical
	var suffix []string
	for {
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			return piResolvedToolPath{}, errors.New("no existing ancestor")
		}
		suffix = append([]string{filepath.Base(ancestor)}, suffix...)
		ancestor = parent
		info, err := os.Lstat(ancestor)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return piResolvedToolPath{}, errors.New("unsafe ancestor")
			}
			resolved, resolveErr := filepath.EvalSymlinks(ancestor)
			if resolveErr != nil {
				return piResolvedToolPath{}, errors.New("unsafe ancestor")
			}
			target := filepath.Clean(resolved)
			for _, component := range suffix {
				target = filepath.Join(target, component)
			}
			return piResolvedToolPath{target: filepath.Clean(target), anchor: filepath.Clean(resolved)}, nil
		}
		if !os.IsNotExist(err) {
			return piResolvedToolPath{}, err
		}
	}
}

func bindPiToolPath(scope piToolSessionScope, resolved piResolvedToolPath, tool string, external bool) (*piBoundToolPath, error) {
	// Keep the rooted directory and readable target open across approval so a
	// later symlink or rename cannot redirect execution to another file.
	rootPath := scope.cwd
	name, err := filepath.Rel(rootPath, resolved.target)
	if external {
		rootPath = filepath.Dir(resolved.target)
		if resolved.info == nil {
			rootPath = resolved.anchor
		}
		name, err = filepath.Rel(rootPath, resolved.target)
		if err != nil || filepath.IsAbs(name) || name == ".." || strings.HasPrefix(name, ".."+string(filepath.Separator)) {
			return nil, errors.New("invalid external rooted tool path")
		}
	} else if err != nil || filepath.IsAbs(name) || name == ".." || strings.HasPrefix(name, ".."+string(filepath.Separator)) {
		return nil, errors.New("invalid rooted tool path")
	}
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return nil, err
	}
	bound := &piBoundToolPath{resolved: resolved, root: root, rootPath: rootPath, name: name}
	keep := false
	defer func() {
		if !keep {
			_ = bound.Close()
		}
	}()
	bound.rootInfo, err = root.Stat(".")
	if err != nil {
		return nil, err
	}
	currentRoot, err := os.Stat(rootPath)
	if err != nil || !os.SameFile(bound.rootInfo, currentRoot) {
		return nil, errors.New("tool root changed")
	}
	if resolved.info == nil {
		if _, statErr := root.Lstat(name); !os.IsNotExist(statErr) {
			return nil, errors.New("write target appeared")
		}
		keep = true
		return bound, nil
	}
	current, err := root.Stat(name)
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(resolved.info, current) {
		return nil, errors.New("tool target changed")
	}
	if tool == protocol.PiApprovalToolRead || tool == protocol.PiApprovalToolEdit {
		bound.file, err = root.Open(name)
		if err != nil {
			return nil, err
		}
		opened, statErr := bound.file.Stat()
		if statErr != nil || !opened.Mode().IsRegular() || !os.SameFile(resolved.info, opened) {
			return nil, errors.New("tool target changed")
		}
	}
	keep = true
	return bound, nil
}

func (p *piBoundToolPath) revalidate(resolved piResolvedToolPath) error {
	if p == nil || p.root == nil || resolved.target != p.resolved.target || (p.resolved.info == nil) != (resolved.info == nil) {
		return errors.New("tool target changed")
	}
	currentRoot, err := os.Stat(p.rootPath)
	if err != nil || !os.SameFile(p.rootInfo, currentRoot) {
		return errors.New("tool root changed")
	}
	rootInfo, err := p.root.Stat(".")
	if err != nil || !os.SameFile(p.rootInfo, rootInfo) {
		return errors.New("tool root changed")
	}
	if p.resolved.info == nil {
		if _, statErr := p.root.Lstat(p.name); !os.IsNotExist(statErr) {
			return errors.New("write target appeared")
		}
		return nil
	}
	current, err := p.root.Stat(p.name)
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(p.resolved.info, current) || !os.SameFile(resolved.info, current) {
		return errors.New("tool target changed")
	}
	if p.file != nil {
		opened, statErr := p.file.Stat()
		if statErr != nil || !os.SameFile(p.resolved.info, opened) {
			return errors.New("tool target changed")
		}
	}
	return nil
}

func (p *piBoundToolPath) Close() error {
	if p == nil {
		return nil
	}
	var err error
	if p.file != nil {
		err = p.file.Close()
		p.file = nil
	}
	if p.root != nil {
		if closeErr := p.root.Close(); err == nil {
			err = closeErr
		}
		p.root = nil
	}
	return err
}

func pathContainedNative(root, candidate string) bool {
	rel, err := filepath.Rel(root, candidate)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func executePiRead(file *os.File, offset, limit *int) (string, error) {
	data, mode, err := readPiRegularFile(file)
	if err != nil {
		return "", err
	}
	_ = mode
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return "", errors.New("file is not text")
	}
	lines := strings.Split(string(data), "\n")
	start := 0
	if offset != nil {
		start = *offset
	}
	if start > len(lines) {
		start = len(lines)
	}
	end := len(lines)
	if limit != nil && start+*limit < end {
		end = start + *limit
	}
	return boundedPiText(strings.Join(lines[start:end], "\n")), nil
}

func executePiEdit(target *piBoundToolPath, edits []piToolEdit) error {
	data, mode, err := readPiRegularFile(target.file)
	if err != nil || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return errors.New("edit target unavailable")
	}
	type replacement struct {
		start, end int
		text       string
	}
	replacements := make([]replacement, 0, len(edits))
	for _, edit := range edits {
		first := bytes.Index(data, []byte(edit.OldText))
		if first < 0 || bytes.Index(data[first+len(edit.OldText):], []byte(edit.OldText)) >= 0 {
			return errors.New("edit match is not unique")
		}
		replacements = append(replacements, replacement{start: first, end: first + len(edit.OldText), text: edit.NewText})
	}
	sort.Slice(replacements, func(i, j int) bool { return replacements[i].start < replacements[j].start })
	for i := 1; i < len(replacements); i++ {
		if replacements[i].start < replacements[i-1].end {
			return errors.New("edit replacements overlap")
		}
	}
	var output bytes.Buffer
	position := 0
	for _, replacement := range replacements {
		output.Write(data[position:replacement.start])
		output.WriteString(replacement.text)
		position = replacement.end
	}
	output.Write(data[position:])
	if output.Len() > piToolFileLimit {
		return errors.New("edited file too large")
	}
	return atomicPiWrite(target.root, target.name, output.Bytes(), mode, target.resolved.info)
}

func readPiRegularFile(file *os.File) ([]byte, os.FileMode, error) {
	if file == nil {
		return nil, 0, errors.New("file unavailable")
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, 0, err
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > piToolFileLimit {
		return nil, 0, errors.New("file type or size is not allowed")
	}
	data, err := io.ReadAll(io.LimitReader(file, piToolFileLimit+1))
	if err != nil || len(data) > piToolFileLimit {
		return nil, 0, errors.New("file read failed")
	}
	return data, info.Mode().Perm(), nil
}

func atomicPiWrite(root *os.Root, name string, data []byte, mode os.FileMode, expected os.FileInfo) error {
	if len(data) > piToolContentLimit && mode == 0 {
		return errors.New("write content too large")
	}
	if root == nil || name == "" || filepath.IsAbs(name) {
		return errors.New("invalid rooted write path")
	}
	dirName := filepath.Dir(name)
	dir, err := openPiWriteDir(root, dirName)
	if err != nil {
		return err
	}
	defer dir.Close()
	base := filepath.Base(name)
	existing, statErr := dir.Lstat(base)
	if expected != nil {
		if statErr != nil || !existing.Mode().IsRegular() || !os.SameFile(expected, existing) {
			return errors.New("write target changed")
		}
		if mode == 0 {
			mode = existing.Mode().Perm()
		}
	} else if !os.IsNotExist(statErr) {
		return errors.New("write target appeared")
	}
	if mode == 0 {
		mode = 0o644
	}
	if expected == nil {
		file, createErr := dir.OpenFile(base, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if createErr != nil {
			return createErr
		}
		if chmodErr := file.Chmod(mode); chmodErr != nil {
			_ = file.Close()
			_ = dir.Remove(base)
			return chmodErr
		}
		writeErr := writeAndSyncPiFile(file, data)
		if writeErr != nil {
			_ = dir.Remove(base)
		}
		return writeErr
	}
	tempName, err := randomPiID(".pi-tool-")
	if err != nil {
		return err
	}
	temp, err := dir.OpenFile(tempName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	defer dir.Remove(tempName)
	if err := temp.Chmod(mode); err != nil {
		_ = temp.Close()
		return err
	}
	if err := writeAndSyncPiFile(temp, data); err != nil {
		return err
	}
	current, err := dir.Stat(base)
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(expected, current) {
		return errors.New("write target changed")
	}
	return dir.Rename(tempName, base)
}

func openPiWriteDir(root *os.Root, name string) (*os.Root, error) {
	if root == nil {
		return nil, errors.New("unsafe write directory")
	}
	current, err := root.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	if name == "." {
		return current, nil
	}
	for _, component := range strings.Split(filepath.Clean(name), string(filepath.Separator)) {
		entry, statErr := current.Lstat(component)
		if os.IsNotExist(statErr) {
			if err := current.Mkdir(component, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
				current.Close()
				return nil, err
			}
			entry, statErr = current.Lstat(component)
		}
		if statErr != nil || entry.Mode()&os.ModeSymlink != 0 || !entry.IsDir() {
			current.Close()
			return nil, errors.New("unsafe write directory")
		}
		next, openErr := current.OpenRoot(component)
		if openErr != nil {
			current.Close()
			return nil, openErr
		}
		opened, openedErr := next.Stat(".")
		if openedErr != nil || !os.SameFile(entry, opened) {
			next.Close()
			current.Close()
			return nil, errors.New("write directory changed")
		}
		current.Close()
		current = next
	}
	return current, nil
}

func writeAndSyncPiFile(file *os.File, data []byte) error {
	if file == nil {
		return errors.New("unsafe write directory")
	}
	_, err := file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	return err
}

type piBoundedBuffer struct {
	mu   sync.Mutex
	data []byte
}

func (b *piBoundedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	remaining := piToolOutputLimit - len(b.data)
	if remaining > 0 {
		if len(data) < remaining {
			remaining = len(data)
		}
		b.data = append(b.data, data[:remaining]...)
	}
	return len(data), nil
}

func (b *piBoundedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return boundedPiText(string(bytes.ToValidUTF8(b.data, []byte("\uFFFD"))))
}

func boundedPiText(value string) string {
	value = strings.ReplaceAll(value, "\x00", "\uFFFD")
	if len(value) <= piToolOutputLimit {
		return value
	}
	value = value[:piToolOutputLimit]
	for !utf8.ValidString(value) {
		value = value[:len(value)-1]
	}
	return value
}

// piShellExitError 表示 shell 已正常启动，但以非零状态结束。
// 输出仍需返回给调用方，错误类型只用于区分普通启动失败。
type piShellExitError struct {
	status string
}

func (e *piShellExitError) Error() string {
	return e.status
}

// withPiShellStatus 把退出状态追加到输出末尾，并为状态文本预留空间，
// 保证结果不超过桥接层允许的 32 KiB 上限。
func withPiShellStatus(output, status string) string {
	suffix := "\n\n" + status
	limit := piToolOutputLimit - len(suffix)
	if limit < 0 {
		limit = 0
	}
	if len(output) > limit {
		output = output[:limit]
		for len(output) > 0 && !utf8.ValidString(output) {
			output = output[:len(output)-1]
		}
	}
	return output + suffix
}

func piShellExitStatus(state *os.ProcessState) string {
	if state == nil {
		return "Command exited"
	}
	if code := state.ExitCode(); code >= 0 {
		return fmt.Sprintf("Command exited with code %d", code)
	}
	return "Command terminated by signal"
}

func executePiShell(ctx context.Context, cwd, command string, timeoutMS *int) (string, error) {
	timeout := piToolShellDefaultTimeout
	if timeoutMS != nil {
		timeout = time.Duration(*timeoutMS) * time.Millisecond
	}
	commandCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := piShellCommand(command)
	cmd.Dir = cwd
	cmd.Env = piShellEnvironment()
	configurePiToolProcess(cmd)
	var output piBoundedBuffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Start(); err != nil {
		return "", err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err == nil {
			return output.String(), nil
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			status := piShellExitStatus(exitErr.ProcessState)
			return withPiShellStatus(output.String(), status), &piShellExitError{status: status}
		}
		return output.String(), err
	case <-commandCtx.Done():
		killPiToolProcess(cmd)
		<-done
		if errors.Is(commandCtx.Err(), context.DeadlineExceeded) {
			return withPiShellStatus(output.String(), fmt.Sprintf("Command timed out after %s", timeout)), commandCtx.Err()
		}
		return output.String(), commandCtx.Err()
	}
}

func piShellEnvironment() []string {
	allowed := []string{"PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "SystemRoot", "ComSpec", "PATHEXT"}
	env := make([]string, 0, len(allowed))
	for _, key := range allowed {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

func piShellCommand(command string) *exec.Cmd {
	return platformPiShellCommand(command)
}
