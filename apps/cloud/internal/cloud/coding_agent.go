package cloud

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	// piMaxRequestBody covers text prompts plus bounded attachments. The sidecar
	// line limit is 8 MiB + 64 KiB, and protocol.MaxPiPromptAttachmentBytes keeps
	// the base64 payload below it.
	piMaxRequestBody = 8 << 20
	// maxPiListItems bounds the number of items Cloud accepts in a single
	// project.list or session.list response from a Pi sidecar. The body bound
	// (MaxSessionCatalogBodyBytes) limits raw bytes; this bounds decoded
	// cardinality so a malicious or buggy sidecar cannot force unbounded
	// in-memory work before persistence.
	maxPiListItems = 100000
	// piCompactTimeout covers manual context compaction, which waits for the
	// summarization model while ordinary coding-agent operations stay short.
	piCompactTimeout = 3 * time.Minute
	// piSessionBranchTimeout covers fork and clone. Branching reads the source
	// session file and may write a large new file before the runtime starts.
	piSessionBranchTimeout = 60 * time.Second
	// maxCodedAgentBufferBody bounds the buffered response body so a
	// successful coding-agent response is captured fully in memory before the
	// per-device and lifecycle locks are released. It matches the sidecar body
	// limit (MaxSessionCatalogBodyBytes); a response exceeding it is surfaced as
	// a 502 rather than streamed under the locks.
	maxCodedAgentBufferBody = protocol.MaxSessionCatalogBodyBytes
)

// codedAgentResponseWriter is a bounded in-memory http.ResponseWriter. coding
// agents use it to build a complete response while still holding the per-device
// and lifecycle locks (so persistence and reauthorization stay atomic), then
// flush the captured status/headers/body to the real writer after both locks
// are released. This prevents a slow or absent peer from holding the locks
// during up to 8 MiB of network writes. If the body exceeds
// maxCodedAgentBufferBody, overflow is flagged and flush writes a 502.
type codedAgentResponseWriter struct {
	header      http.Header
	status      int
	body        bytes.Buffer
	wroteHeader bool
	overflow    bool
}

func newCodedAgentResponseWriter() *codedAgentResponseWriter {
	return &codedAgentResponseWriter{header: make(http.Header)}
}

func (w *codedAgentResponseWriter) Header() http.Header {
	return w.header
}

func (w *codedAgentResponseWriter) WriteHeader(status int) {
	if w.wroteHeader {
		return
	}
	w.status = status
	w.wroteHeader = true
}

func (w *codedAgentResponseWriter) Write(p []byte) (int, error) {
	if w.overflow {
		return 0, errCodedAgentResponseOverflow
	}
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	if w.body.Len()+len(p) > maxCodedAgentBufferBody {
		w.overflow = true
		w.body.Reset()
		// Return a short write with a non-nil error so the io.Writer contract
		// holds; flush maps overflow to a clean 502 so no partial body is ever
		// emitted (req #6).
		return 0, errCodedAgentResponseOverflow
	}
	return w.body.Write(p)
}

// errCodedAgentResponseOverflow signals that the buffered response exceeded the
// bounded writer limit. flush maps it to a 502 instead of emitting a partial
// body.
var errCodedAgentResponseOverflow = errors.New("coding agent response exceeds buffer limit")

func (w *codedAgentResponseWriter) flush(dst http.ResponseWriter) {
	if w.overflow {
		writeError(dst, http.StatusBadGateway, "coding_agent_response_too_large", "coding-agent response too large")
		return
	}
	if w.wroteHeader {
		out := dst.Header()
		for k, vs := range w.header {
			out[k] = vs
		}
		dst.WriteHeader(w.status)
	}
	if w.body.Len() > 0 {
		_, _ = dst.Write(w.body.Bytes())
	}
}

// piPublicRequest is the operation-only probe used to branch on the requested
// operation without rejecting the fields each operation later allows.
type piPublicRequest struct {
	Operation string `json:"operation"`
}

type piSessionListRequest struct {
	Operation string `json:"operation"`
	ProjectID string `json:"projectId"`
}

type piSessionCreateRequest struct {
	Operation string `json:"operation"`
	ProjectID string `json:"projectId"`
	Title     string `json:"title,omitempty"`
	// Backend 选择会话后端。省略时按 pi 处理，兼容旧 Web 与旧 Agent。
	Backend string `json:"backend,omitempty"`
}

type piSessionActionRequest struct {
	Operation string `json:"operation"`
	SessionID string `json:"sessionId"`
}

type piSessionForkRequest struct {
	Operation string `json:"operation"`
	SessionID string `json:"sessionId"`
	MessageID string `json:"messageId"`
}

type piChatReplayRequest struct {
	Operation string                    `json:"operation"`
	SessionID string                    `json:"sessionId"`
	Replay    protocol.ChatReplayCursor `json:"replay"`
}

// piChatHistoryRequest 只新增可选的增量锚点。旧客户端仍只发
// operation 与 sessionId，可以继续严格解码。
type piChatHistoryRequest struct {
	Operation      string `json:"operation"`
	SessionID      string `json:"sessionId"`
	AfterMessageID string `json:"afterMessageId,omitempty"`
}

type piChatPromptRequest struct {
	Operation   string                        `json:"operation"`
	SessionID   string                        `json:"sessionId"`
	Prompt      string                        `json:"prompt,omitempty"`
	Attachments []protocol.PiPromptAttachment `json:"attachments,omitempty"`
}

type piModelSetRequest struct {
	Operation     string `json:"operation"`
	SessionID     string `json:"sessionId"`
	ProviderID    string `json:"providerId"`
	ModelID       string `json:"modelId"`
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
}

type piApprovalRespondRequest struct {
	Operation  string              `json:"operation"`
	SessionID  string              `json:"sessionId"`
	ApprovalID string              `json:"approvalId"`
	Decision   string              `json:"decision"`
	Note       string              `json:"note,omitempty"`
	Answers    map[string][]string `json:"answers,omitempty"`
}

type piApprovalHistoryRequest struct {
	Operation string `json:"operation"`
	SessionID string `json:"sessionId"`
	Offset    int    `json:"offset"`
	Limit     int    `json:"limit"`
}

type piSessionRow struct {
	ID                     string
	DeviceID               string
	ProjectID              string
	Backend                string
	NativeID               string
	Cwd                    string
	Title                  string
	MessageCount           int
	Persisted              bool
	Active                 bool
	CreatedAt              time.Time
	CreatedAtAuthoritative bool
	ModifiedAt             time.Time
	SeenAt                 time.Time
	OwnerUserID            string
	// SizeBytes 是 Pi 会话文件的实时大小，来自 sidecar。它是响应元数据，
	// 不进入 coding_sessions 持久化表；缺失时保持 nil。
	SizeBytes *int64
	// Commands 是后端暴露的斜杠命令，只用于当前响应，不落库。
	Commands []protocol.PiCommand
}

type publicPiSession struct {
	ID           string               `json:"id"`
	DeviceID     string               `json:"deviceId"`
	ProjectID    string               `json:"projectId,omitempty"`
	Backend      string               `json:"backend"`
	AccessRole   string               `json:"accessRole"`
	Title        string               `json:"title,omitempty"`
	MessageCount int                  `json:"messageCount"`
	SizeBytes    *int64               `json:"sizeBytes,omitempty"`
	CreatedAt    string               `json:"createdAt,omitempty"`
	ModifiedAt   string               `json:"modifiedAt,omitempty"`
	Persisted    bool                 `json:"persisted"`
	Active       bool                 `json:"active"`
	Commands     []protocol.PiCommand `json:"commands,omitempty"`
	// NativeID and Directory are the routing values the Browser needs to reach
	// this session over the direct data plane. They carry no secret: the native
	// id is a random sidecar identifier and the directory is device-visible
	// information (ADR-0097).
	NativeID  string `json:"nativeId"`
	Directory string `json:"directory"`
}

func (s *Server) handleDeviceCodingAgent(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("id")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if !s.devices.active(deviceID) {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if !s.canAccessDevice(user, deviceID, resourceRoleViewer) && s.resources.visibleDeviceRoles(user.ID)[deviceID] == "" {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}

	operation, body, err := decodePiPublicRequest(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid coding-agent request")
		return
	}

	// Lock order: per-user operation lock, Pi operation lock, per-device lock,
	// then deviceLifecycleMu. The user lock serializes a user's coding-agent
	// operations with admin user disable/demotion of that user (req #2):
	// disable/demotion acquires the same per-user lock and so waits for an
	// in-flight operation before mutating. lockContext honors request
	// cancellation so a disconnected client does not wait indefinitely.
	// Acquiring the user lock before the device lock closes the pre-lock gap:
	// a disable/demotion that committed before the request got the user lock
	// is detected by the re-fetch below and fails the request before any
	// tunnel/side effects.
	unlockUser, err := s.userOpLocks.lockContext(r.Context(), user.ID)
	if err != nil {
		writeError(w, http.StatusRequestTimeout, "request_canceled", "request was canceled")
		return
	}

	// Re-fetch the current user under the lock so a disable/demotion that
	// committed before we acquired the user lock makes this request fail
	// before any tunnel/side effects.
	if s.auth != nil && s.auth.db != nil {
		current, err := s.auth.getUser(user.ID)
		if err != nil || current.ID == "" || current.Disabled {
			unlockUser()
			writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
			return
		}
		user = current
	}

	unlockPiOperation, err := s.piOperationLocks.lockContext(r.Context(), deviceID)
	if err != nil {
		unlockUser()
		writeError(w, http.StatusRequestTimeout, "request_canceled", "request was canceled")
		return
	}

	// Acquire the per-device lock BEFORE authorization so the authorization
	// decision is made against current grant/project/session rows. A share
	// mutation acquires the same per-device lock (and deviceLifecycleMu) and
	// so cannot revoke/alter access between our authorization and our use of
	// it: either it committed before we got the device lock (and we observe
	// the new state) or it waits for us to release the device lock (and so
	// cannot change state under us). This closes the window where coding
	// could authorize against stale rows and then send a side-effecting
	// tunnel command after a revoke committed.
	unlockDevice, err := s.deviceLocks.lockContext(r.Context(), deviceID)
	if err != nil {
		unlockPiOperation()
		unlockUser()
		writeError(w, http.StatusRequestTimeout, "request_canceled", "request was canceled")
		return
	}

	if !s.devices.active(deviceID) {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if !s.canAccessDevice(user, deviceID, resourceRoleViewer) && s.resources.visibleDeviceRoles(user.ID)[deviceID] == "" {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}

	// Authoritative authorization under both locks. Any share mutation that
	// committed before we acquired the device lock is visible here; any
	// later mutation waits for us to release the device lock.
	authCtx, err := s.authorizeAndResolve(user, deviceID, operation, body)
	if err != nil {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		status, code, msg := piAuthErrorStatus(err)
		writeError(w, status, code, msg)
		return
	}

	cmd, err := s.buildAgentCommand(operation, authCtx, body)
	if err != nil {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		writeError(w, http.StatusBadRequest, "invalid_params", err.Error())
		return
	}
	if err := cmd.Validate(); err != nil {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		writeError(w, http.StatusBadRequest, "invalid_params", err.Error())
		return
	}

	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}

	cmdBody, err := json.Marshal(cmd)
	if err != nil {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		writeError(w, http.StatusInternalServerError, "command_encode_failed", "could not encode command")
		return
	}

	if operation == protocol.PiOpChatPrompt {
		// 完成通知已由 Agent 主动上报（ADR-0099），中继路径不再挂提示观察，
		// 只记录发起用户，供完成事件反查收件人。
		s.piPromptActors.record(deviceID, authCtx.sessionID, user.ID)
	}

	requestTimeout := 30 * time.Second
	if operation == protocol.PiOpChatCompact {
		requestTimeout = piCompactTimeout
	}
	if operation == protocol.PiOpSessionFork || operation == protocol.PiOpSessionClone {
		requestTimeout = piSessionBranchTimeout
	}
	forward := protocol.Envelope{
		Type:        protocol.MessageTypeRequest,
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Target:      protocol.RouteTargetPi,
		ProjectPath: authCtx.projectPath,
		ProjectID:   authCtx.projectID,
		Body:        cmdBody,
		TimeoutMS:   requestTimeout.Milliseconds(),
	}

	ctx, cancel := context.WithTimeout(r.Context(), requestTimeout)
	defer cancel()

	response, err := tunnel.request(ctx, forward)
	if err != nil {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, "coding-agent request failed")
		return
	}
	if !response.OK || response.Status < 200 || response.Status >= 300 {
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		// Record the fixed code and status only. The Agent error field can carry
		// free text for older Agents, so it never reaches the log verbatim. The
		// true sidecar status is logged by the Agent itself.
		zap.L().Warn("coding-agent sidecar failure",
			zap.String("operation", operation),
			zap.String("deviceID", deviceID),
			zap.Int("agentStatus", response.Status),
			zap.String("agentError", piSidecarLogCode(response.Error)),
		)
		if (operation == protocol.PiOpApprovalList || operation == protocol.PiOpApprovalRespond || operation == protocol.PiOpApprovalClear || operation == protocol.PiOpApprovalHistory) && response.Status == http.StatusNotImplemented {
			writeError(w, http.StatusNotImplemented, "approval_operation_unsupported", "Pi tool approvals are not supported by this sidecar")
			return
		}
		if operation == protocol.PiOpApprovalRespond {
			switch response.Status {
			case http.StatusNotFound:
				writeError(w, http.StatusNotFound, "approval_not_found", "approval not found")
			case http.StatusConflict:
				writeError(w, http.StatusConflict, "approval_conflict", "approval is no longer pending")
			default:
				writeError(w, http.StatusBadGateway, "coding_agent_failed", piSidecarFailureDetail("coding-agent approval operation failed", response.Error))
			}
			return
		}
		if operation == protocol.PiOpApprovalList || operation == protocol.PiOpApprovalClear || operation == protocol.PiOpApprovalHistory {
			writeError(w, http.StatusBadGateway, "coding_agent_failed", piSidecarFailureDetail("coding-agent approval operation failed", response.Error))
			return
		}
		if operation == protocol.PiOpSessionNameRegenerate && response.Status == http.StatusConflict && response.Error == "session_busy" {
			writeError(w, http.StatusConflict, "session_busy", "session is busy")
			return
		}
		if operation == protocol.PiOpSessionFork || operation == protocol.PiOpSessionClone {
			switch response.Error {
			case "session_busy":
				writeError(w, http.StatusConflict, "session_busy", "session is busy")
			case "session_not_persisted":
				writeError(w, http.StatusConflict, "session_not_persisted", "session has not been saved yet")
			case "session_empty":
				writeError(w, http.StatusConflict, "session_empty", "session has no active branch")
			case "fork_message_not_found":
				writeError(w, http.StatusNotFound, "fork_message_not_found", "message is no longer available for forking")
			case "branch_failed":
				writeError(w, http.StatusBadGateway, "branch_failed", "session branch failed")
			default:
				writeError(w, http.StatusBadGateway, "coding_agent_failed", piSidecarFailureDetail("session branch failed", response.Error))
			}
			return
		}
		if operation == protocol.PiOpChatCompact {
			switch {
			case response.Status == http.StatusNotImplemented:
				writeError(w, http.StatusNotImplemented, "compact_unsupported", "compaction is not supported by this device")
				return
			case response.Status == http.StatusConflict && response.Error == "session_busy":
				writeError(w, http.StatusConflict, "session_busy", "session is busy")
				return
			case response.Status == http.StatusConflict && response.Error == "nothing_to_compact":
				writeError(w, http.StatusConflict, "nothing_to_compact", "nothing to compact")
				return
			case response.Status == http.StatusConflict && response.Error == "compaction_canceled":
				writeError(w, http.StatusConflict, "compaction_canceled", "compaction canceled")
				return
			}
			writeError(w, http.StatusBadGateway, "coding_agent_failed", piSidecarFailureDetail("compaction failed", response.Error))
			return
		}
		if operation == protocol.PiOpModelList || operation == protocol.PiOpModelSet {
			if operation == protocol.PiOpModelSet && response.Status == http.StatusConflict && (response.Error == "session_busy" || response.Error == "model_unavailable") {
				message := "session is busy"
				if response.Error == "model_unavailable" {
					message = "model is unavailable"
				}
				writeError(w, http.StatusConflict, response.Error, message)
				return
			}
			if response.Status == http.StatusNotImplemented {
				writeError(w, http.StatusNotImplemented, "model_operation_unsupported", "model operation is not supported")
				return
			}
			writeError(w, http.StatusBadGateway, "coding_agent_failed", piSidecarFailureDetail("coding-agent model operation failed", response.Error))
			return
		}
		msg := "coding-agent operation failed"
		if detail, ok := piSidecarFailureMessage(response.Error); ok {
			msg = detail
		} else if response.Error != "" {
			// Older Agents send free text here. Keep it for compatibility.
			msg = response.Error
		}
		writeError(w, http.StatusBadGateway, "coding_agent_failed", msg)
		return
	}

	// Post-response: hold the lifecycle lock through persistence so no
	// lifecycle operation (device delete, session delete, etc.) can
	// interleave between the authoritative authorization above and the
	// metadata write. The device lock is held through the tunnel request
	// and still held here, so no share mutation can commit between
	// authorization and persistence; the single authorization above is
	// authoritative.
	s.deviceLifecycleMu.Lock()

	// Build the response under both locks (persistence stays atomic) but
	// capture it in a buffer so the real network write happens only after
	// both locks are released. A slow or absent peer must never hold the
	// per-device or lifecycle locks during up to 8 MiB of writes.
	buf := newCodedAgentResponseWriter()
	if err := s.respondCodingAgent(buf, operation, deviceID, user, authCtx, response, tunnel); err != nil {
		// Compensation close runs without lifecycle/device locks (network I/O),
		// but retains the Pi operation lock so a catalog cannot persist the
		// transient session before it is closed.
		var compensate *errPiCompensateSessionCreate
		if errors.As(err, &compensate) {
			s.deviceLifecycleMu.Unlock()
			unlockDevice()
			unlockUser()
			s.bestEffortCloseSession(authCtx, compensate.nativeID, tunnel)
			unlockPiOperation()
			writeError(w, compensate.status, compensate.code, compensate.message)
			return
		}
		s.deviceLifecycleMu.Unlock()
		unlockDevice()
		unlockPiOperation()
		unlockUser()
		status, code, msg := piAuthErrorStatus(err)
		writeError(w, status, code, msg)
		return
	}
	s.deviceLifecycleMu.Unlock()
	unlockDevice()
	unlockPiOperation()
	unlockUser()
	buf.flush(w)
}

var piOperationKeys = map[string]struct {
	mandatory map[string]bool
	optional  map[string]bool
	// noNull lists optional keys that must not be null when present. A null is
	// treated as a request violation (400) rather than decoded as omitted.
	noNull map[string]bool
}{
	protocol.PiOpProjectList: {
		mandatory: map[string]bool{"operation": true},
		optional:  map[string]bool{},
		noNull:    map[string]bool{},
	},
	protocol.PiOpSessionList: {
		mandatory: map[string]bool{"operation": true, "projectId": true},
		optional:  map[string]bool{},
		noNull:    map[string]bool{},
	},
	protocol.PiOpSessionCreate: {
		mandatory: map[string]bool{"operation": true, "projectId": true},
		optional:  map[string]bool{"title": true, "backend": true},
		noNull:    map[string]bool{"title": true, "backend": true},
	},
	protocol.PiOpSessionGet: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{},
		noNull:    map[string]bool{},
	},
	protocol.PiOpSessionClose: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{},
		noNull:    map[string]bool{},
	},
	protocol.PiOpSessionFork: {
		mandatory: map[string]bool{"operation": true, "sessionId": true, "messageId": true},
		optional:  map[string]bool{},
		noNull:    map[string]bool{},
	},
	protocol.PiOpSessionClone: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{},
		noNull:    map[string]bool{},
	},
	protocol.PiOpSessionNameRegenerate: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{},
		noNull:    map[string]bool{},
	},
	protocol.PiOpChatReplay: {
		mandatory: map[string]bool{"operation": true, "sessionId": true, "replay": true},
	},
	protocol.PiOpChatHistory: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{"afterMessageId": true},
		noNull:    map[string]bool{"afterMessageId": true},
	},
	protocol.PiOpChatPrompt: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{"prompt": true, "attachments": true}, noNull: map[string]bool{"prompt": true, "attachments": true},
	},
	protocol.PiOpChatCancel: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{}, noNull: map[string]bool{},
	},
	protocol.PiOpChatCompact: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{}, noNull: map[string]bool{},
	},
	protocol.PiOpModelList: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{}, noNull: map[string]bool{},
	},
	protocol.PiOpModelSet: {
		mandatory: map[string]bool{"operation": true, "sessionId": true, "providerId": true, "modelId": true},
		optional:  map[string]bool{"thinkingLevel": true}, noNull: map[string]bool{"thinkingLevel": true},
	},
	protocol.PiOpApprovalList: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{}, noNull: map[string]bool{},
	},
	protocol.PiOpApprovalRespond: {
		mandatory: map[string]bool{"operation": true, "sessionId": true, "approvalId": true, "decision": true},
		optional:  map[string]bool{"note": true}, noNull: map[string]bool{"note": true},
	},
	protocol.PiOpApprovalClear: {
		mandatory: map[string]bool{"operation": true, "sessionId": true},
		optional:  map[string]bool{}, noNull: map[string]bool{},
	},
	protocol.PiOpApprovalHistory: {
		mandatory: map[string]bool{"operation": true, "sessionId": true, "offset": true, "limit": true},
		optional:  map[string]bool{}, noNull: map[string]bool{},
	},
}

func decodePiPublicRequest(r *http.Request) (string, json.RawMessage, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, piMaxRequestBody+1))
	if err != nil {
		return "", nil, err
	}
	if len(body) > piMaxRequestBody {
		return "", nil, errors.New("request body too large")
	}
	if hasDuplicateJSONKeys(body) {
		return "", nil, errors.New("duplicate JSON keys")
	}
	var probe piPublicRequest
	if err := json.Unmarshal(body, &probe); err != nil {
		return "", nil, err
	}
	if strings.TrimSpace(probe.Operation) == "" {
		return "", nil, errors.New("missing operation")
	}
	if probe.Operation != strings.TrimSpace(probe.Operation) {
		return "", nil, errors.New("noncanonical operation whitespace")
	}
	operation := probe.Operation
	keySet, ok := piOperationKeys[operation]
	if !ok {
		return "", nil, fmt.Errorf("unsupported operation: %s", operation)
	}
	if err := validatePiRequestKeys(body, keySet.mandatory, keySet.optional, keySet.noNull); err != nil {
		return "", nil, err
	}
	var dst any
	switch operation {
	case protocol.PiOpProjectList:
		dst = &piPublicRequest{}
	case protocol.PiOpSessionList:
		dst = &piSessionListRequest{}
	case protocol.PiOpSessionCreate:
		dst = &piSessionCreateRequest{}
	case protocol.PiOpSessionGet, protocol.PiOpSessionClose, protocol.PiOpSessionClone, protocol.PiOpSessionNameRegenerate, protocol.PiOpChatCancel, protocol.PiOpChatCompact, protocol.PiOpModelList, protocol.PiOpApprovalList, protocol.PiOpApprovalClear:
		dst = &piSessionActionRequest{}
	case protocol.PiOpSessionFork:
		dst = &piSessionForkRequest{}
	case protocol.PiOpChatReplay:
		dst = &piChatReplayRequest{}
	case protocol.PiOpChatHistory:
		dst = &piChatHistoryRequest{}
	case protocol.PiOpApprovalHistory:
		dst = &piApprovalHistoryRequest{}
	case protocol.PiOpChatPrompt:
		dst = &piChatPromptRequest{}
	case protocol.PiOpModelSet:
		dst = &piModelSetRequest{}
	case protocol.PiOpApprovalRespond:
		dst = &piApprovalRespondRequest{}
	default:
		return "", nil, fmt.Errorf("unsupported operation: %s", operation)
	}
	if err := decodeJSONStrict(dst, body); err != nil {
		return "", nil, err
	}
	if operation == protocol.PiOpModelSet {
		setModel := dst.(*piModelSetRequest)
		if err := (protocol.PiModelRef{ProviderID: setModel.ProviderID, ModelID: setModel.ModelID, ThinkingLevel: setModel.ThinkingLevel}).Validate(); err != nil {
			return "", nil, err
		}
	}
	if operation == protocol.PiOpApprovalList || operation == protocol.PiOpApprovalRespond || operation == protocol.PiOpApprovalClear || operation == protocol.PiOpApprovalHistory {
		var sessionID string
		if operation == protocol.PiOpApprovalRespond {
			respond := dst.(*piApprovalRespondRequest)
			sessionID = respond.SessionID
			if err := (protocol.PiApprovalRespondResult{Ok: true, ApprovalID: respond.ApprovalID}).Validate(); err != nil {
				return "", nil, err
			}
			if respond.Decision != protocol.PiApprovalDecisionOnce && respond.Decision != protocol.PiApprovalDecisionSession && respond.Decision != protocol.PiApprovalDecisionReject {
				return "", nil, errors.New("invalid approval decision")
			}
			if err := protocol.ValidatePiApprovalNote(respond.Note); err != nil {
				return "", nil, err
			}
			if err := protocol.ValidatePiApprovalAnswers(respond.Answers); err != nil {
				return "", nil, err
			}
		} else if operation == protocol.PiOpApprovalHistory {
			history := dst.(*piApprovalHistoryRequest)
			sessionID = history.SessionID
			if history.Offset < 0 || history.Limit < 1 || history.Limit > protocol.MaxPiApprovalHistoryItems {
				return "", nil, errors.New("invalid approval history page")
			}
		} else {
			sessionID = dst.(*piSessionActionRequest).SessionID
		}
		if !protocol.ValidPiSessionID(sessionID) {
			return "", nil, errors.New("sessionId is invalid")
		}
	}
	return operation, json.RawMessage(body), nil
}

func validatePiRequestKeys(body []byte, mandatory, optional, noNull map[string]bool) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return err
	}
	allowed := make(map[string]bool, len(mandatory)+len(optional))
	for k := range mandatory {
		allowed[k] = true
	}
	for k := range optional {
		allowed[k] = true
	}
	for key, val := range raw {
		if !allowed[key] {
			return fmt.Errorf("unexpected key %q", key)
		}
		if (mandatory[key] || noNull[key]) && isJSONNull(val) {
			return fmt.Errorf("null value for key %q", key)
		}
	}
	for key := range mandatory {
		if _, ok := raw[key]; !ok {
			return fmt.Errorf("missing required key %q", key)
		}
	}
	return nil
}

func isJSONNull(val json.RawMessage) bool {
	return len(val) == 4 && string(val) == "null"
}

func hasNonNullJSONMember(body []byte, member string) bool {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return false
	}
	val, ok := raw[member]
	if !ok {
		return false
	}
	return !isJSONNull(val)
}

// decodeJSONStrict decodes into dst with DisallowUnknownFields and requires that
// the body contain exactly one JSON value (io.EOF follows the first decode).
func decodeJSONStrict(dst any, body []byte) error {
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

// hasDuplicateJSONKeys recursively scans the JSON value and reports whether any
// object contains a repeated key. Malformed input is reported as not having
// duplicates (the strict decode surfaces the real error). Null, scalars, and
// empty structures are clean.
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

type piErrorCode string

const (
	piErrForbidden piErrorCode = "forbidden"
	piErrNotFound  piErrorCode = "not_found"
)

type piAuthError struct {
	code    piErrorCode
	status  int
	message string
}

func (e *piAuthError) Error() string {
	return e.message
}

func piForbidden(msg string) *piAuthError {
	return &piAuthError{code: piErrForbidden, status: http.StatusForbidden, message: msg}
}

func piNotFound(msg string) *piAuthError {
	return &piAuthError{code: piErrNotFound, status: http.StatusNotFound, message: msg}
}

func piInternalServerError(msg string) error {
	return &piAuthError{status: http.StatusInternalServerError, message: msg}
}

func piAuthErrorStatus(err error) (int, string, string) {
	var pae *piAuthError
	if errors.As(err, &pae) {
		code := string(pae.code)
		if code == "" {
			code = "coding_agent_error"
		}
		return pae.status, code, pae.message
	}
	if err == sql.ErrNoRows {
		return http.StatusNotFound, string(piErrNotFound), "resource not found"
	}
	return http.StatusForbidden, string(piErrForbidden), err.Error()
}

type piAuthContext struct {
	projectID       string
	projectPath     string
	backend         string
	nativeID        string
	sessionID       string
	deviceOwner     string
	projectViewer   bool
	grantedSessions map[string]bool
	providerID      string
	modelID         string
	thinkingLevel   string
	approvalID      string
	messageID       string
	chatReplay      *protocol.ChatReplayCursor
}

func (s *Server) authorizeAndResolve(user User, deviceID string, operation string, body json.RawMessage) (piAuthContext, error) {
	ctx := piAuthContext{}
	ownerUserID := s.devices.ownerUserID(deviceID)
	if ownerUserID == "" {
		ownerUserID = user.ID
	}
	ctx.deviceOwner = ownerUserID

	switch operation {
	case protocol.PiOpProjectList:
		var req piPublicRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return ctx, err
		}
		return ctx, nil
	case protocol.PiOpSessionList:
		var req piSessionListRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return ctx, err
		}
		projectID := strings.TrimSpace(req.ProjectID)
		if projectID == "" {
			return ctx, piForbidden("projectId is required")
		}
		project, err := s.resources.projectByID(projectID)
		if err != nil || project.DeviceID != deviceID {
			// Wrong project or device returns the same non-disclosing 404 as a
			// nonexistent id: the coding-agent only operates on Pi-backed projects.
			return ctx, piNotFound("project not found")
		}
		ctx.projectID = project.ID
		ctx.projectPath = project.Directory
		if s.projectDirectAccessRole(user, project) != "" {
			ctx.projectViewer = true
		} else {
			grants := s.resources.piSessionGrantsForProject(user.ID, project.ID)
			if len(grants) == 0 {
				// No project role and no session grant on this project: the
				// user cannot see it, so return 404 rather than disclose
				// existence with 403.
				return ctx, piNotFound("project not found")
			}
			ctx.grantedSessions = grants
		}
		return ctx, nil
	case protocol.PiOpSessionCreate:
		var req piSessionCreateRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return ctx, err
		}
		projectID := strings.TrimSpace(req.ProjectID)
		if projectID == "" {
			return ctx, piForbidden("projectId is required")
		}
		project, err := s.getProjectAndAuthorize(user, deviceID, projectID, resourceRoleOperator)
		if err != nil {
			return ctx, err
		}
		ctx.projectID = project.ID
		ctx.projectPath = project.Directory
		if len(req.Title) > protocol.MaxPiTitleBytes {
			return ctx, piForbidden("title too long")
		}
		backend := protocol.NormalizeBackend(req.Backend)
		if err := protocol.ValidateBackendID(backend); err != nil {
			return ctx, piForbidden(err.Error())
		}
		ctx.backend = backend
		return ctx, nil
	case protocol.PiOpSessionGet, protocol.PiOpSessionClose, protocol.PiOpSessionClone, protocol.PiOpSessionNameRegenerate, protocol.PiOpChatHistory, protocol.PiOpChatReplay, protocol.PiOpChatPrompt, protocol.PiOpChatCancel, protocol.PiOpChatCompact, protocol.PiOpModelList, protocol.PiOpModelSet, protocol.PiOpApprovalList, protocol.PiOpApprovalRespond, protocol.PiOpApprovalClear, protocol.PiOpApprovalHistory, protocol.PiOpSessionFork:
		var req piSessionActionRequest
		if operation == protocol.PiOpChatPrompt {
			var prompt piChatPromptRequest
			if err := decodeJSONStrict(&prompt, body); err != nil {
				return ctx, err
			}
			req.SessionID = prompt.SessionID
			// 纯附件提示合法；空文本加空附件仍然拒绝。附件校验在授权前完成，
			// 畸形数据不会进入隧道。
			if (len(prompt.Prompt) == 0 && len(prompt.Attachments) == 0) || len(prompt.Prompt) > protocol.MaxPiPromptBytes || strings.Contains(prompt.Prompt, "\x00") {
				return ctx, piForbidden("invalid prompt")
			}
			if err := protocol.ValidatePiPromptAttachments(prompt.Attachments); err != nil {
				return ctx, piForbidden("invalid attachments")
			}
		} else if operation == protocol.PiOpModelSet {
			var setModel piModelSetRequest
			if err := decodeJSONStrict(&setModel, body); err != nil {
				return ctx, err
			}
			req.SessionID = setModel.SessionID
			if err := (protocol.PiModelRef{ProviderID: setModel.ProviderID, ModelID: setModel.ModelID, ThinkingLevel: setModel.ThinkingLevel}).Validate(); err != nil {
				return ctx, piForbidden(err.Error())
			}
			ctx.providerID, ctx.modelID, ctx.thinkingLevel = setModel.ProviderID, setModel.ModelID, setModel.ThinkingLevel
		} else if operation == protocol.PiOpApprovalRespond {
			var respond piApprovalRespondRequest
			if err := decodeJSONStrict(&respond, body); err != nil {
				return ctx, err
			}
			req.SessionID = respond.SessionID
			ctx.approvalID = respond.ApprovalID
		} else if operation == protocol.PiOpApprovalHistory {
			var history piApprovalHistoryRequest
			if err := decodeJSONStrict(&history, body); err != nil {
				return ctx, err
			}
			req.SessionID = history.SessionID
		} else if operation == protocol.PiOpChatReplay {
			var replay piChatReplayRequest
			if err := decodeJSONStrict(&replay, body); err != nil {
				return ctx, err
			}
			req.SessionID = replay.SessionID
			ctx.chatReplay = &replay.Replay
		} else if operation == protocol.PiOpChatHistory {
			// chat.history 可携带增量锚点，必须用 piChatHistoryRequest 解码，
			// 否则严格解码会把 afterMessageId 当作未知字段。
			var history piChatHistoryRequest
			if err := decodeJSONStrict(&history, body); err != nil {
				return ctx, err
			}
			req.SessionID = history.SessionID
		} else if operation == protocol.PiOpSessionFork {
			var fork piSessionForkRequest
			if err := decodeJSONStrict(&fork, body); err != nil {
				return ctx, err
			}
			req.SessionID = fork.SessionID
			if !protocol.ValidPiChatMessageID(fork.MessageID) {
				return ctx, piForbidden("invalid messageId")
			}
			ctx.messageID = fork.MessageID
		} else if err := decodeJSONStrict(&req, body); err != nil {
			return ctx, err
		}
		sessionID := strings.TrimSpace(req.SessionID)
		if !protocol.ValidPiSessionID(sessionID) {
			return ctx, piForbidden("sessionId is required")
		}
		meta, err := s.piSessionByID(sessionID)
		if err != nil {
			return ctx, piNotFound("session not found")
		}
		if meta.DeviceID != deviceID {
			return ctx, piNotFound("session not found")
		}
		requiredRole := resourceRoleViewer
		if operation == protocol.PiOpSessionClose || operation == protocol.PiOpSessionFork || operation == protocol.PiOpSessionClone || operation == protocol.PiOpSessionNameRegenerate || operation == protocol.PiOpChatPrompt || operation == protocol.PiOpChatCancel || operation == protocol.PiOpChatCompact || operation == protocol.PiOpModelSet || operation == protocol.PiOpApprovalRespond || operation == protocol.PiOpApprovalClear || operation == protocol.PiOpApprovalHistory {
			requiredRole = resourceRoleOperator
		}
		if s.canAccessPiSession(user, meta, resourceRoleViewer) && !s.canAccessPiSession(user, meta, requiredRole) {
			return ctx, piForbidden("operator access required")
		}
		if !s.canAccessPiSession(user, meta, requiredRole) {
			return ctx, piNotFound("session not found")
		}
		// fork 和 clone 会在项目下创建新会话。仅有会话授权不足以授予项目级
		// 新资源；必须同时具备项目 operator 权限。
		if operation == protocol.PiOpSessionFork || operation == protocol.PiOpSessionClone {
			if !s.canAccessProject(user, meta.ProjectID, resourceRoleOperator) {
				if s.canAccessProject(user, meta.ProjectID, resourceRoleViewer) {
					return ctx, piForbidden("project operator access required")
				}
				return ctx, piNotFound("session not found")
			}
		}
		ctx.nativeID = meta.NativeID
		ctx.projectID = meta.ProjectID
		ctx.projectPath = meta.Cwd
		ctx.sessionID = meta.ID
		ctx.backend = protocol.NormalizeBackend(meta.Backend)
		return ctx, nil
	default:
		return ctx, piForbidden("unknown operation")
	}
}

func (s *Server) getProjectAndAuthorize(user User, deviceID string, projectID string, role string) (projectResource, error) {
	project, err := s.resources.projectByID(projectID)
	if err != nil || project.DeviceID != deviceID {
		return projectResource{}, piNotFound("project not found")
	}
	// Do not disclose project existence to someone who cannot see it at all: a
	// user with no viewer access gets the same 404 as a nonexistent project.
	// Only a viewer who lacks the required role is told about the shortfall.
	if !s.canAccessProject(user, projectID, resourceRoleViewer) {
		return projectResource{}, piNotFound("project not found")
	}
	if !s.canAccessProject(user, projectID, role) {
		return projectResource{}, piForbidden("access denied")
	}
	return project, nil
}

// wireBackend 返回需要写进 Agent 报文的 backend 值。pi 是缺省值，不写进报文，
// 这样升级后的 Cloud 仍然能向旧 Agent 发送 pi 请求。
func wireBackend(value string) string {
	backend := protocol.NormalizeBackend(value)
	if backend == protocol.BackendPi {
		return ""
	}
	return backend
}

func (s *Server) buildAgentCommand(operation string, authCtx piAuthContext, body json.RawMessage) (protocol.PiAgentCommand, error) {
	cmd := protocol.PiAgentCommand{Operation: operation}
	// 只有非 pi 后端才在线上携带 backend：旧 Agent 使用严格解码，会拒绝未知
	// 字段；pi 会话因此保持与升级前完全一致的报文。
	if backend := wireBackend(authCtx.backend); backend != "" {
		cmd.Backend = backend
	}
	switch operation {
	case protocol.PiOpProjectList:
		return cmd, nil
	case protocol.PiOpSessionList:
		cmd.Cwd = authCtx.projectPath
		return cmd, nil
	case protocol.PiOpSessionCreate:
		cmd.Cwd = authCtx.projectPath
		var req piSessionCreateRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return cmd, err
		}
		cmd.Title = req.Title
		return cmd, nil
	case protocol.PiOpSessionGet, protocol.PiOpSessionClose, protocol.PiOpSessionClone, protocol.PiOpSessionNameRegenerate, protocol.PiOpChatCancel, protocol.PiOpChatCompact, protocol.PiOpModelList, protocol.PiOpApprovalList, protocol.PiOpApprovalClear:
		cmd.Cwd = authCtx.projectPath
		cmd.NativeID = authCtx.nativeID
		return cmd, nil
	case protocol.PiOpSessionFork:
		cmd.Cwd = authCtx.projectPath
		cmd.NativeID = authCtx.nativeID
		cmd.MessageID = authCtx.messageID
		return cmd, nil
	case protocol.PiOpChatReplay:
		var req piChatReplayRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return cmd, err
		}
		cmd.Cwd, cmd.NativeID, cmd.Replay = authCtx.projectPath, authCtx.nativeID, &req.Replay
		return cmd, nil
	case protocol.PiOpChatHistory:
		cmd.Cwd = authCtx.projectPath
		cmd.NativeID = authCtx.nativeID
		if len(bytes.TrimSpace(body)) > 0 {
			var req piChatHistoryRequest
			if err := decodeJSONStrict(&req, body); err != nil {
				return cmd, err
			}
			cmd.AfterMessageID = req.AfterMessageID
		}
		return cmd, nil
	case protocol.PiOpChatPrompt:
		var req piChatPromptRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return cmd, err
		}
		cmd.Cwd, cmd.NativeID, cmd.Prompt = authCtx.projectPath, authCtx.nativeID, req.Prompt
		cmd.Attachments = req.Attachments
		return cmd, nil
	case protocol.PiOpModelSet:
		var req piModelSetRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return cmd, err
		}
		cmd.Cwd, cmd.NativeID, cmd.ProviderID, cmd.ModelID, cmd.ThinkingLevel = authCtx.projectPath, authCtx.nativeID, req.ProviderID, req.ModelID, req.ThinkingLevel
		return cmd, nil
	case protocol.PiOpApprovalHistory:
		var req piApprovalHistoryRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return cmd, err
		}
		cmd.Cwd, cmd.NativeID, cmd.Offset, cmd.Limit = authCtx.projectPath, authCtx.nativeID, req.Offset, req.Limit
		return cmd, nil
	case protocol.PiOpApprovalRespond:
		var req piApprovalRespondRequest
		if err := decodeJSONStrict(&req, body); err != nil {
			return cmd, err
		}
		cmd.Cwd, cmd.NativeID, cmd.ApprovalID, cmd.Decision, cmd.Note, cmd.Answers = authCtx.projectPath, authCtx.nativeID, req.ApprovalID, req.Decision, req.Note, req.Answers
		return cmd, nil
	default:
		return cmd, errors.New("unknown operation")
	}
}

// piSidecarFailureMessage turns a fixed Agent error code into readable words.
// Only lowercase snake_case tokens are accepted, so a malformed or hostile
// Agent cannot inject paths, URLs or free text into a user-facing message.
// Unknown text returns ok=false and the caller keeps its own fallback.
func piSidecarFailureMessage(code string) (string, bool) {
	if len(code) < 2 || len(code) > 64 || code[0] < 'a' || code[0] > 'z' {
		return "", false
	}
	for i := 0; i < len(code); i++ {
		c := code[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '_' {
			return "", false
		}
	}
	return strings.ReplaceAll(code, "_", " "), true
}

// piSidecarFailureDetail appends the readable sidecar failure to a fixed
// operation message. Unknown codes keep only the operation context.
func piSidecarFailureDetail(base string, code string) string {
	if detail, ok := piSidecarFailureMessage(code); ok {
		return base + ": " + detail
	}
	return base
}

// piSidecarLogCode keeps logs bounded to a fixed token. Free text from older
// Agents is reported as "other" so no session id, path or provider message is
// written to the log.
func piSidecarLogCode(code string) string {
	if _, ok := piSidecarFailureMessage(code); ok {
		return code
	}
	return "other"
}

func (s *Server) respondCodingAgent(w *codedAgentResponseWriter, operation string, deviceID string, user User, authCtx piAuthContext, response protocol.Envelope, tunnel *agentTunnel) error {
	if len(response.Body) == 0 {
		return piInternalServerError("sidecar returned empty body")
	}
	switch operation {
	case protocol.PiOpProjectList:
		return s.respondProjectList(w, deviceID, user, response.Body)
	case protocol.PiOpSessionList:
		return s.respondSessionList(w, deviceID, user, authCtx, response.Body)
	case protocol.PiOpSessionCreate:
		return s.respondSessionCreate(w, deviceID, user, authCtx, response.Body, tunnel)
	case protocol.PiOpSessionGet:
		return s.respondSessionGet(w, deviceID, user, authCtx, response.Body)
	case protocol.PiOpSessionFork:
		return s.respondSessionFork(w, deviceID, user, authCtx, response.Body)
	case protocol.PiOpSessionClone:
		return s.respondSessionClone(w, deviceID, user, authCtx, response.Body)
	case protocol.PiOpSessionNameRegenerate:
		if err := s.respondSessionGet(w, deviceID, user, authCtx, response.Body); err != nil {
			return err
		}
		s.invalidatePiCatalogProject(deviceID, authCtx.projectPath)
		return nil
	case protocol.PiOpSessionClose:
		if err := s.respondSessionClose(w, deviceID, user, authCtx, response.Body); err != nil {
			return err
		}
		s.invalidatePiCatalogProject(deviceID, authCtx.projectPath)
		return nil
	case protocol.PiOpChatReplay:
		return respondChatReplay(w, response.Body, authCtx)
	case protocol.PiOpChatHistory:
		return respondPiChatHistory(w, response.Body)
	case protocol.PiOpChatPrompt:
		return respondPiChatPrompt(w, response.Body)
	case protocol.PiOpChatCancel:
		return respondPiChatCancel(w, response.Body)
	case protocol.PiOpChatCompact:
		return respondPiChatCompact(w, response.Body)
	case protocol.PiOpModelList:
		return respondPiModelList(w, response.Body)
	case protocol.PiOpModelSet:
		return respondPiModelSet(w, response.Body, authCtx.providerID, authCtx.modelID, authCtx.thinkingLevel)
	case protocol.PiOpApprovalList:
		return respondPiApprovalList(w, response.Body, authCtx.nativeID, authCtx.sessionID)
	case protocol.PiOpApprovalRespond:
		return respondPiApprovalRespond(w, response.Body, authCtx.approvalID)
	case protocol.PiOpApprovalClear:
		return respondPiApprovalClear(w, response.Body)
	case protocol.PiOpApprovalHistory:
		return respondPiApprovalHistory(w, response.Body, authCtx.nativeID, authCtx.sessionID)
	default:
		return piInternalServerError("unknown operation")
	}
}

// decodeSidecarResponse unwraps the sidecar body into the operation-specific
// protocol struct with DisallowUnknownFields plus an EOF check. Any failure is a
// 502 for the whole operation.
func decodeSidecarResponse(dst any, body json.RawMessage) error {
	if len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
		return errors.New("sidecar response body too large")
	}
	if hasDuplicateJSONKeys(body) {
		return errors.New("duplicate JSON keys")
	}
	return decodeJSONStrict(dst, body)
}

// 补发不使用客户端给出的身份。返回前检查每帧仍属于已授权的会话并移除目录。
func respondChatReplay(w http.ResponseWriter, body json.RawMessage, auth piAuthContext) error {
	var result protocol.ChatReplayResult
	if len(body) > protocol.MaxChatReplayBytes+1024 || decodeSidecarResponse(&result, body) != nil ||
		result.Events == nil || len(result.Events) > protocol.MaxChatReplayEvents ||
		(!result.Available && (len(result.Events) != 0 || result.More)) || (result.More && len(result.Events) == 0) {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat replay response")
		return nil
	}
	if auth.chatReplay == nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "missing chat replay cursor")
		return nil
	}
	previous := auth.chatReplay.EventID
	for i := range result.Events {
		event := &result.Events[i]
		encoded, err := json.Marshal(event)
		if err != nil || len(encoded) > protocol.MaxPiEventBytes || event.Validate() != nil || event.Type != "chat.patch" ||
			event.SessionID != auth.nativeID || event.Cwd != auth.projectPath || event.Epoch != auth.chatReplay.Epoch ||
			event.PrevEventID != previous || (i > 0 && event.Sequence <= result.Events[i-1].Sequence) {
			writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat replay event")
			return nil
		}
		previous = event.EventID
		event.Cwd = ""
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiChatHistory(w http.ResponseWriter, body json.RawMessage) error {
	var result protocol.PiChatHistoryResult
	if err := decodeSidecarResponse(&result, body); err != nil || len(result.Messages) > protocol.MaxPiHistoryMessages {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat.history response")
		return nil
	}
	for _, message := range result.Messages {
		if err := message.Validate(); err != nil {
			writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat message")
			return nil
		}
	}
	if err := result.Cursor.Validate(); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat history cursor")
		return nil
	}
	if result.ContextUsage != nil {
		if err := result.ContextUsage.Validate(); err != nil {
			writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat history context usage")
			return nil
		}
	}
	if result.Status != "busy" && result.Status != "idle" {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat history status")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiChatPrompt(w http.ResponseWriter, body json.RawMessage) error {
	var result protocol.PiChatPromptResult
	if err := decodeSidecarResponse(&result, body); err != nil || !result.Accepted {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat.prompt response")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiChatCancel(w http.ResponseWriter, body json.RawMessage) error {
	var result protocol.PiChatCancelResult
	if err := decodeSidecarResponse(&result, body); err != nil || !result.Canceled {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat.cancel response")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiChatCompact(w http.ResponseWriter, body json.RawMessage) error {
	var result protocol.PiChatCompactResult
	if err := decodeSidecarResponse(&result, body); err != nil || !result.Compacted {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid chat.compact response")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiModelList(w http.ResponseWriter, body json.RawMessage) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || len(fields) != 2 || !hasNonNullJSONMember(body, "models") {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid model.list response")
		return nil
	}
	if _, ok := fields["current"]; !ok {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid model.list response")
		return nil
	}
	var result protocol.PiModelListResult
	if err := decodeSidecarResponse(&result, body); err != nil || result.Validate() != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid model.list response")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiModelSet(w http.ResponseWriter, body json.RawMessage, providerID, modelID, thinkingLevel string) error {
	var result protocol.PiModelSetResult
	if err := decodeSidecarResponse(&result, body); err != nil || result.Validate() != nil || result.Model.ProviderID != providerID || result.Model.ModelID != modelID || (thinkingLevel != "" && result.Model.ThinkingLevel == "") {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid model.set response")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiApprovalList(w http.ResponseWriter, body json.RawMessage, nativeID, sessionID string) error {
	var result protocol.PiApprovalListResult
	if err := decodeSidecarResponse(&result, body); err != nil || result.Validate(nativeID) != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid approval.list response")
		return nil
	}
	for i := range result.Approvals {
		result.Approvals[i].SessionID = sessionID
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiApprovalHistory(w http.ResponseWriter, body json.RawMessage, nativeID, sessionID string) error {
	var result protocol.PiApprovalHistoryResult
	if err := decodeSidecarResponse(&result, body); err != nil || result.Validate(nativeID) != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid approval.history response")
		return nil
	}
	for i := range result.Items {
		result.Items[i].SessionID = sessionID
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiApprovalRespond(w http.ResponseWriter, body json.RawMessage, approvalID string) error {
	var result protocol.PiApprovalRespondResult
	if err := decodeSidecarResponse(&result, body); err != nil || result.Validate() != nil || result.ApprovalID != approvalID {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid approval.respond response")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func respondPiApprovalClear(w http.ResponseWriter, body json.RawMessage) error {
	var result protocol.PiApprovalClearResult
	if err := decodeSidecarResponse(&result, body); err != nil || result.Validate() != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid approval.clear response")
		return nil
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func (s *Server) respondProjectList(w http.ResponseWriter, deviceID string, user User, body json.RawMessage) error {
	if len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "project.list response too large")
		return nil
	}
	// Require a non-null "projects" array; a missing or null member means the
	// response schema is violated.
	if !hasNonNullJSONMember(body, "projects") {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid project.list response")
		return nil
	}
	var results protocol.PiProjectListResults
	if err := decodeSidecarResponse(&results, body); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid project.list response")
		return nil
	}
	if len(results.Projects) > maxPiListItems {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "project.list response too large")
		return nil
	}
	type pub struct {
		ID         string `json:"id"`
		Title      string `json:"title"`
		DeviceID   string `json:"deviceId"`
		AccessRole string `json:"accessRole"`
		UpdatedAt  string `json:"updatedAt,omitempty"`
		// Directory is the project working directory. The Browser uses it to
		// route session-scoped operations over the direct data plane (ADR-0097).
		Directory string `json:"directory"`
	}
	type validatedProject struct {
		public pub
		cwd    string
	}
	validated := make([]validatedProject, 0, len(results.Projects))
	seen := make(map[string]struct{}, len(results.Projects))
	for _, p := range results.Projects {
		if err := p.Validate(); err != nil {
			writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid project")
			return nil
		}
		cwd := cleanDirectory(p.Cwd)
		// Resolve the actual persisted id for the (device, directory) tuple BEFORE
		// authorization, filtering and emission.
		// Migration 025 preserves arbitrary pre-existing Pi project ids, so we
		// must use the stored id (via projectByDirectory) when a row already
		// exists and only fall back to the deterministic derived id for fresh
		// discovery. Using the derived id here would emit a ghost that
		// mismatches the persisted row and breaks both the response and later
		// authorization.
		resolvedID := s.resources.projectMetadataID(deviceID, cwd)
		existing, err := s.resources.projectByDirectory(deviceID, cwd)
		switch {
		case err == nil:
			resolvedID = existing.ID
		case !errors.Is(err, sql.ErrNoRows):
			zap.L().Error("failed to look up project by directory", zap.Error(err))
			writeError(w, http.StatusInternalServerError, "project_lookup_failed", "could not look up project")
			return nil
		}
		// Reject duplicate resolved ids (e.g. many projects collapsing onto
		// the same cwd) so a malicious sidecar cannot force pointless
		// upserts.
		if _, dup := seen[resolvedID]; dup {
			writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "duplicate project id")
			return nil
		}
		seen[resolvedID] = struct{}{}
		updatedAt := p.ModifiedAt
		if err == nil {
			if existing.LastSessionAt != nil {
				lastSessionAt := existing.LastSessionAt.Format(time.RFC3339Nano)
				if updatedAt == "" || lastSessionAt > updatedAt {
					updatedAt = lastSessionAt
				}
			}
		}
		validated = append(validated, validatedProject{
			public: pub{
				ID: resolvedID, Title: piProjectTitle(cwd), DeviceID: deviceID,
				UpdatedAt: updatedAt, Directory: cwd,
			},
			cwd: cwd,
		})
	}
	owner := s.devices.ownerUserID(deviceID)

	// Build the exact public response before any side effect, then preflight its
	// size against the bounded response writer so a catalog that would overflow
	// the buffer is rejected without persisting anything (req #4).
	out := make([]pub, 0, len(validated))
	for _, p := range validated {
		role := s.piProjectCatalogAccessRole(user, projectResource{ID: p.public.ID, DeviceID: deviceID, OwnerUserID: owner, Directory: p.cwd})
		if role != "" {
			p.public.AccessRole = role
			out = append(out, p.public)
		}
	}
	responseBody, err := json.Marshal(map[string]any{"projects": out})
	if err != nil {
		zap.L().Error("failed to encode project.list response", zap.Error(err))
		return piInternalServerError("could not encode response")
	}
	if len(responseBody) > maxCodedAgentBufferBody {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "project.list response too large")
		return nil
	}

	// Persist using the resolved ids so a pre-existing (preserved) id is
	// never replaced by a freshly derived one. Fresh discovery still gets the
	// deterministic derived id (resolvedID == derived id when no row exists).
	batch := make([]projectMetadata, 0, len(validated))
	for _, p := range validated {
		batch = append(batch, projectMetadata{ID: p.public.ID, Worktree: p.cwd, Title: p.public.Title})
	}
	if err := s.resources.upsertPiProjectBatch(context.Background(), owner, deviceID, batch); err != nil {
		zap.L().Error("failed to upsert pi projects", zap.Error(err))
		return piInternalServerError("could not persist project")
	}
	// The body was preflighted to fit the bounded writer, so this cannot
	// overflow; writing the exact bytes avoids a second marshal.
	w.Header().Set("Content-Type", "application/json")
	if _, err := w.Write(responseBody); err != nil {
		zap.L().Error("failed to write project.list response", zap.Error(err))
		return piInternalServerError("could not write response")
	}
	return nil
}

// filterDeletedSessions 从会话列表响应中移除已删除（墓碑命中）的会话。
func (s *Server) filterDeletedSessions(deviceID string, metas []*piSessionRow) []*piSessionRow {
	if len(metas) == 0 || s.resources == nil || s.resources.db == nil {
		return metas
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(metas)), ",")
	args := make([]any, 0, len(metas)+1)
	args = append(args, deviceID)
	for _, meta := range metas {
		args = append(args, meta.ID)
	}
	rows, err := s.resources.db.Query(`SELECT session_id FROM session_deletion_tombstones WHERE device_id = ? AND session_id IN (`+placeholders+`)`, args...)
	if err != nil {
		return metas
	}
	defer rows.Close()
	deleted := make(map[string]bool, len(metas))
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			deleted[id] = true
		}
	}
	if len(deleted) == 0 {
		return metas
	}
	filtered := make([]*piSessionRow, 0, len(metas))
	for _, meta := range metas {
		if !deleted[meta.ID] {
			filtered = append(filtered, meta)
		}
	}
	return filtered
}

func (s *Server) respondSessionList(w http.ResponseWriter, deviceID string, user User, authCtx piAuthContext, body json.RawMessage) error {
	if len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "session.list response too large")
		return nil
	}
	// Require a non-null "sessions" array; a missing or null member means the
	// response schema is violated.
	if !hasNonNullJSONMember(body, "sessions") {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid session.list response")
		return nil
	}
	var results protocol.PiSessionListResults
	if err := decodeSidecarResponse(&results, body); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid session.list response")
		return nil
	}
	if len(results.Sessions) > maxPiListItems {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "session.list response too large")
		return nil
	}
	type pub = publicPiSession
	metas := make([]*piSessionRow, 0, len(results.Sessions))
	seenIDs := make(map[string]struct{}, len(results.Sessions))
	for _, sc := range results.Sessions {
		meta := s.piSessionFromSidecar(deviceID, authCtx, sc)
		if meta == nil {
			writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned invalid session")
			return nil
		}
		if _, dup := seenIDs[meta.ID]; dup {
			writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "duplicate session id")
			return nil
		}
		seenIDs[meta.ID] = struct{}{}
		metas = append(metas, meta)
	}
	// 已删除的会话仍可能留在 agy 本地存储；墓碑命中时不再返回给前端。
	metas = s.filterDeletedSessions(deviceID, metas)

	// Build the exact public response before any side effect, then preflight its
	// size against the bounded response writer so a catalog that would overflow
	// the buffer is rejected without persisting anything (req #4).
	publicSessions := make([]pub, 0, len(metas))
	for _, meta := range metas {
		role := s.piSessionAccessRole(user, meta)
		if role == "" {
			continue
		}
		if !authCtx.projectViewer {
			if authCtx.grantedSessions == nil || !authCtx.grantedSessions[meta.ID] {
				continue
			}
		}
		public := toPublicSession(meta)
		public.AccessRole = role
		publicSessions = append(publicSessions, public)
	}
	responseBody, err := json.Marshal(map[string]any{"sessions": publicSessions})
	if err != nil {
		zap.L().Error("failed to encode session.list response", zap.Error(err))
		return piInternalServerError("could not encode response")
	}
	if len(responseBody) > maxCodedAgentBufferBody {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "session.list response too large")
		return nil
	}

	if err := s.upsertAndReconcilePiSessions(deviceID, authCtx, metas); err != nil {
		zap.L().Error("failed to upsert pi sessions", zap.Error(err))
		return piInternalServerError("could not persist session")
	}
	// The body was preflighted to fit the bounded writer, so this cannot
	// overflow; writing the exact bytes avoids a second marshal.
	w.Header().Set("Content-Type", "application/json")
	if _, err := w.Write(responseBody); err != nil {
		zap.L().Error("failed to write session.list response", zap.Error(err))
		return piInternalServerError("could not write response")
	}
	return nil
}

// errPiCompensateSessionCreate signals that a session.create, session.fork, or
// session.clone response was successfully decoded but persistence failed, so
// the caller must release all locks and send a best-effort close for the given
// native ID before returning the wrapped status to the client. Performing the
// compensation close while holding the device/lifecycle locks would block peers
// on the same device and risks tunnel-level deadlock.
type errPiCompensateSessionCreate struct {
	nativeID string
	status   int
	code     string
	message  string
}

func (e *errPiCompensateSessionCreate) Error() string { return e.message }

func (s *Server) respondSessionCreate(w http.ResponseWriter, deviceID string, user User, authCtx piAuthContext, body json.RawMessage, tunnel *agentTunnel) error {
	var result protocol.PiSessionResult
	if err := decodeSidecarResponse(&result, body); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid session.create response")
		return nil
	}
	meta := s.piSessionFromSidecar(deviceID, authCtx, result.Session)
	if meta == nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned invalid session")
		return nil
	}
	if meta.NativeID == "" {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned empty native id")
		return nil
	}
	meta.Active = true
	if err := s.upsertPiSession(meta); err != nil {
		zap.L().Error("failed to upsert pi session on create", zap.Error(err))
		return &errPiCompensateSessionCreate{
			nativeID: result.Session.NativeID,
			status:   http.StatusInternalServerError,
			code:     "session_persist_failed",
			message:  "could not persist session",
		}
	}
	s.invalidatePiCatalogProject(deviceID, authCtx.projectPath)
	public := toPublicSession(meta)
	public.AccessRole = s.piSessionAccessRole(user, meta)
	writeJSON(w, http.StatusOK, map[string]any{"session": public})
	return nil
}

func (s *Server) bestEffortCloseSession(authCtx piAuthContext, nativeID string, tunnel *agentTunnel) {
	if tunnel == nil || nativeID == "" || authCtx.projectPath == "" {
		return
	}
	cmd := protocol.PiAgentCommand{Operation: protocol.PiOpSessionClose, Backend: wireBackend(authCtx.backend), Cwd: authCtx.projectPath, NativeID: nativeID}
	body, err := json.Marshal(cmd)
	if err != nil {
		return
	}
	forward := protocol.Envelope{
		Type:        protocol.MessageTypeRequest,
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Target:      protocol.RouteTargetPi,
		ProjectPath: authCtx.projectPath,
		ProjectID:   authCtx.projectID,
		Body:        body,
		TimeoutMS:   5000,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _ = tunnel.request(ctx, forward)
}

func (s *Server) respondSessionGet(w http.ResponseWriter, deviceID string, user User, authCtx piAuthContext, body json.RawMessage) error {
	var result protocol.PiSessionResult
	if err := decodeSidecarResponse(&result, body); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid session.get response")
		return nil
	}
	if result.Session.NativeID == "" {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned empty native id")
		return nil
	}
	meta := s.piSessionFromSidecar(deviceID, authCtx, result.Session)
	if meta == nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned invalid session")
		return nil
	}
	if meta.NativeID != authCtx.nativeID {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "get returned unexpected native id")
		return nil
	}
	if err := s.upsertPiSession(meta); err != nil {
		zap.L().Error("failed to upsert pi session on get", zap.Error(err))
		return piInternalServerError("could not persist session")
	}
	public := toPublicSession(meta)
	public.AccessRole = s.piSessionAccessRole(user, meta)
	writeJSON(w, http.StatusOK, map[string]any{"session": public})
	return nil
}

func (s *Server) respondSessionFork(w http.ResponseWriter, deviceID string, user User, authCtx piAuthContext, body json.RawMessage) error {
	var result protocol.PiSessionForkResult
	if err := decodeSidecarResponse(&result, body); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid session.fork response")
		return nil
	}
	if err := result.Validate(); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned invalid fork result")
		return nil
	}
	if result.Session.NativeID == authCtx.nativeID {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "fork returned source native id")
		return nil
	}
	meta := s.piSessionFromSidecar(deviceID, authCtx, result.Session)
	if meta == nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned invalid session")
		return nil
	}
	meta.Active = true
	if err := s.upsertPiSession(meta); err != nil {
		zap.L().Error("failed to upsert pi session on fork", zap.Error(err))
		return &errPiCompensateSessionCreate{
			nativeID: result.Session.NativeID,
			status:   http.StatusInternalServerError,
			code:     "session_persist_failed",
			message:  "could not persist session",
		}
	}
	s.invalidatePiCatalogProject(deviceID, authCtx.projectPath)
	public := toPublicSession(meta)
	public.AccessRole = s.piSessionAccessRole(user, meta)
	writeJSON(w, http.StatusOK, map[string]any{"session": public, "text": result.Text})
	return nil
}

func (s *Server) respondSessionClone(w http.ResponseWriter, deviceID string, user User, authCtx piAuthContext, body json.RawMessage) error {
	var result protocol.PiSessionResult
	if err := decodeSidecarResponse(&result, body); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid session.clone response")
		return nil
	}
	if err := result.Session.Validate(); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned invalid clone result")
		return nil
	}
	if result.Session.NativeID == authCtx.nativeID {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "clone returned source native id")
		return nil
	}
	meta := s.piSessionFromSidecar(deviceID, authCtx, result.Session)
	if meta == nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "sidecar returned invalid session")
		return nil
	}
	meta.Active = true
	if err := s.upsertPiSession(meta); err != nil {
		zap.L().Error("failed to upsert pi session on clone", zap.Error(err))
		return &errPiCompensateSessionCreate{
			nativeID: result.Session.NativeID,
			status:   http.StatusInternalServerError,
			code:     "session_persist_failed",
			message:  "could not persist session",
		}
	}
	s.invalidatePiCatalogProject(deviceID, authCtx.projectPath)
	public := toPublicSession(meta)
	public.AccessRole = s.piSessionAccessRole(user, meta)
	writeJSON(w, http.StatusOK, map[string]any{"session": public})
	return nil
}

func (s *Server) respondSessionClose(w http.ResponseWriter, deviceID string, user User, authCtx piAuthContext, body json.RawMessage) error {
	var result protocol.PiSessionCloseResult
	if err := decodeSidecarResponse(&result, body); err != nil {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "invalid session.close response")
		return nil
	}
	if !result.Ok {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "close returned not ok")
		return nil
	}
	if result.SessionID != authCtx.nativeID {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "close returned unexpected native id")
		return nil
	}
	if authCtx.sessionID == "" {
		writeError(w, http.StatusBadGateway, "coding_agent_invalid_response", "close session not found")
		return nil
	}
	// Clearing active for a row that was already inactive is not an error: the
	// session is inactive either way. Only a query failure is fatal.
	res, err := s.resources.db.Exec(
		"UPDATE coding_sessions SET active = 0, seen_at = ? WHERE id = ? AND active = 1",
		time.Now().UTC().Format(time.RFC3339Nano), authCtx.sessionID)
	if err != nil {
		zap.L().Error("failed to mark pi session inactive", zap.Error(err))
		return piInternalServerError("could not update session")
	}
	if _, err := res.RowsAffected(); err != nil {
		zap.L().Error("failed to read pi session update rows", zap.Error(err))
		return piInternalServerError("could not update session")
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "sessionId": authCtx.sessionID})
	return nil
}

func (s *Server) piSessionByID(id string) (*piSessionRow, error) {
	if s.resources == nil || s.resources.db == nil {
		return nil, errors.New("no resource store")
	}
	var row piSessionRow
	var createdAt, modifiedAt, seenAt string
	var projectID, title sql.NullString
	err := s.resources.db.QueryRow(`
SELECT id, device_id, COALESCE(project_id, ''), COALESCE(backend, 'pi'), owner_user_id, native_id, cwd, COALESCE(title, ''), message_count, persisted, active, created_at, modified_at, seen_at
FROM coding_sessions WHERE id = ?`, id).Scan(
		&row.ID, &row.DeviceID, &projectID, &row.Backend, &row.OwnerUserID, &row.NativeID, &row.Cwd, &title,
		&row.MessageCount, &row.Persisted, &row.Active, &createdAt, &modifiedAt, &seenAt)
	if err != nil {
		return nil, err
	}
	row.ProjectID = projectID.String
	row.Title = title.String
	row.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt)
	row.ModifiedAt, _ = time.Parse(time.RFC3339Nano, modifiedAt)
	row.SeenAt, _ = time.Parse(time.RFC3339Nano, seenAt)
	return &row, nil
}

func (s *Server) piSessionFromSidecar(deviceID string, authCtx piAuthContext, sc protocol.PiSession) *piSessionRow {
	if err := sc.Validate(); err != nil {
		return nil
	}
	cwd := sc.Cwd
	if authCtx.projectPath != "" && cwd != authCtx.projectPath {
		return nil
	}
	nativeID := sc.NativeID
	projectID := strings.TrimSpace(authCtx.projectID)
	if projectID == "" {
		return nil
	}
	title := sc.Title
	if title == "" {
		title = defaultSessionTitle(authCtx.backend)
	}
	now := time.Now().UTC()
	createdAt, createdAtErr := time.Parse(time.RFC3339Nano, sc.CreatedAt)
	if createdAt.IsZero() {
		createdAt = now
	}
	modifiedAt, _ := time.Parse(time.RFC3339Nano, sc.ModifiedAt)
	if modifiedAt.IsZero() {
		modifiedAt = now
	}
	// Agent 上报的 backend 优先；旧 sidecar 不带该字段时回落到会话上下文。
	backend := protocol.NormalizeBackend(authCtx.backend)
	if sc.Backend != "" {
		backend = protocol.NormalizeBackend(sc.Backend)
	}
	return &piSessionRow{
		ID:                     nativeID,
		DeviceID:               deviceID,
		ProjectID:              projectID,
		Backend:                backend,
		NativeID:               nativeID,
		Cwd:                    cwd,
		Title:                  title,
		Commands:               sc.Commands,
		MessageCount:           sc.MessageCount,
		SizeBytes:              sc.SizeBytes,
		Persisted:              sc.Persisted,
		Active:                 sc.Active,
		CreatedAt:              createdAt,
		CreatedAtAuthoritative: createdAtErr == nil,
		ModifiedAt:             modifiedAt,
		SeenAt:                 now,
		OwnerUserID:            authCtx.deviceOwner,
	}
}

func (s *Server) upsertPiSession(meta *piSessionRow) error {
	if strings.TrimSpace(meta.ProjectID) == "" {
		return errors.New("pi session project id is required")
	}
	return s.upsertPiSessionBatch([]*piSessionRow{meta})
}

// upsertPiSessionBatch writes all rows in a single transaction. Immutable scope
// (ID/device/project/owner/native/cwd) is preserved: if a conflicting row exists
// whose immutable scope differs, the transaction rolls back. On success every
// row must affect exactly one row.
func (s *Server) upsertPiSessionBatch(metas []*piSessionRow) error {
	if len(metas) == 0 {
		return nil
	}
	if s.resources == nil || s.resources.db == nil {
		return errors.New("pi session store unavailable")
	}
	for _, meta := range metas {
		if strings.TrimSpace(meta.ProjectID) == "" {
			return errors.New("pi session project id is required")
		}
		// Pi 会话的公开 id 就是 SDK 原生 id（ADR-0131）。两者偏离会让
		// 后续按 id 的授权和幂等更新落到错误的作用域。
		if meta.ID != meta.NativeID {
			return errors.New("pi session id must equal native id")
		}
	}
	tx, err := s.resources.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, meta := range metas {
		if err := piSessionUpsertTx(context.Background(), tx, meta, legacyPiSessionID(meta.DeviceID, meta.Cwd, meta.NativeID, s.resources.hmacSecret)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func piSessionUpsertTx(ctx context.Context, tx *sql.Tx, meta *piSessionRow, legacyID string) error {
	if meta.ID != meta.NativeID {
		return errors.New("pi session id must equal native id")
	}
	var tombstoned int
	// 迁移前写入的删除墓碑存的是旧的 pis_ 规范 id。重新发现同一原生会话
	// 时必须继续被墓碑拦住，否则已删除的会话会被目录扫描复活。
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM session_deletion_tombstones WHERE session_id = ? OR session_id = ?`, meta.ID, legacyID).Scan(&tombstoned); err == nil {
		return nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	res, err := tx.ExecContext(ctx, `
INSERT INTO coding_sessions (id, device_id, project_id, backend, owner_user_id, native_id, cwd, title, message_count, persisted, active, created_at, modified_at, seen_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, cwd, native_id) DO UPDATE SET
  backend = excluded.backend,
  title = excluded.title,
  message_count = excluded.message_count,
  persisted = excluded.persisted,
  active = excluded.active,
  created_at = CASE WHEN ? THEN excluded.created_at ELSE created_at END,
  modified_at = excluded.modified_at,
  seen_at = excluded.seen_at
WHERE device_id = excluded.device_id
  AND project_id = excluded.project_id
  AND owner_user_id = excluded.owner_user_id
  AND native_id = excluded.native_id
  AND cwd = excluded.cwd
  AND id = excluded.id`,
		meta.ID, meta.DeviceID, meta.ProjectID, protocol.NormalizeBackend(meta.Backend), meta.OwnerUserID, meta.NativeID,
		meta.Cwd, nullString(meta.Title), meta.MessageCount, piBoolToInt(meta.Persisted), piBoolToInt(meta.Active),
		meta.CreatedAt.Format(time.RFC3339Nano), meta.ModifiedAt.Format(time.RFC3339Nano), meta.SeenAt.Format(time.RFC3339Nano), meta.CreatedAtAuthoritative)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return fmt.Errorf("pi session upsert scope conflict for %q: rows=%d err=%v", meta.ID, n, err)
	}
	return nil
}

// piSessionReconcileActiveTx marks every active row for the same
// device+project as inactive. It runs at the start of the reconciling
// transaction, before the sidecar results are upserted; the upserts then
// restore each returned row to its supplied active value. Keeping the marker
// unconditional avoids an unbounded IN (...) clause while preserving the same
// end state, and rollback atomicity is intact because everything shares one
// transaction. The session.list request is serialized behind the per-device Pi
// operation lock, so the returned set is authoritative.
func piSessionReconcileActiveTx(ctx context.Context, tx *sql.Tx, deviceID, projectID, backend string) error {
	if deviceID == "" || projectID == "" {
		return nil
	}
	_, err := tx.ExecContext(ctx, `UPDATE coding_sessions SET active = 0, seen_at = ? WHERE device_id = ? AND project_id = ? AND backend = ? AND active = 1`,
		time.Now().UTC().Format(time.RFC3339Nano), deviceID, projectID, protocol.NormalizeBackend(backend))
	return err
}

// upsertAndReconcilePiSessions upserts listed sessions and reconciles active
// state in a single transaction. Any previously active row for the same
// device+project absent from the returned session ID set is marked inactive.
func (s *Server) upsertAndReconcilePiSessions(deviceID string, authCtx piAuthContext, metas []*piSessionRow) error {
	return s.upsertAndReconcilePiSessionsContext(context.Background(), deviceID, authCtx, metas)
}

func (s *Server) upsertAndReconcilePiSessionsContext(ctx context.Context, deviceID string, authCtx piAuthContext, metas []*piSessionRow) error {
	if s.resources == nil || s.resources.db == nil {
		return errors.New("pi session store unavailable")
	}
	for _, meta := range metas {
		if strings.TrimSpace(meta.ProjectID) == "" {
			return errors.New("pi session project id is required")
		}
	}
	projectID := strings.TrimSpace(authCtx.projectID)
	tx, err := s.resources.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Mark all active rows inactive first; the upserts below restore the
	// active value for each returned row. This ordering is what lets the
	// reconciliation stay bounded (no unbounded IN clause).
	if projectID != "" {
		if err := piSessionReconcileActiveTx(ctx, tx, deviceID, projectID, authCtx.backend); err != nil {
			return err
		}
	}
	for _, meta := range metas {
		if err := piSessionUpsertTx(ctx, tx, meta, legacyPiSessionID(meta.DeviceID, meta.Cwd, meta.NativeID, s.resources.hmacSecret)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Server) canAccessPiSession(user User, row *piSessionRow, minRole string) bool {
	if row == nil {
		return false
	}
	if user.Role == "admin" || row.OwnerUserID == user.ID {
		return true
	}
	if s.canAccessDevice(user, row.DeviceID, minRole) {
		return true
	}
	if row.ProjectID != "" && s.canAccessProject(user, row.ProjectID, minRole) {
		return true
	}
	if s.resources.hasGrant(resourceTypeSession, row.ID, user.ID, minRole) {
		return true
	}
	return false
}

func (s *Server) piSessionAccessRole(user User, row *piSessionRow) string {
	if row == nil {
		return ""
	}
	if user.Role == "admin" || row.OwnerUserID == user.ID {
		return "owner"
	}
	if s.canAccessPiSession(user, row, resourceRoleOperator) {
		return resourceRoleOperator
	}
	if s.canAccessPiSession(user, row, resourceRoleViewer) {
		return resourceRoleViewer
	}
	return ""
}

func (s *Server) piProjectCatalogAccessRole(user User, project projectResource) string {
	if role := s.projectDirectAccessRole(user, project); role != "" {
		return role
	}
	if s.resources.sessionGrantRoleForProject(project.ID, user.ID) != "" {
		return resourceRoleViewer
	}
	return ""
}

// defaultSessionTitle 为没有标题的会话提供后端相关的占位名。
func defaultSessionTitle(backend string) string {
	switch protocol.NormalizeBackend(backend) {
	case protocol.BackendAgy:
		return "Antigravity session"
	case protocol.BackendCodex:
		return "Codex session"
	default:
		return "Pi session"
	}
}

func toPublicSession(meta *piSessionRow) publicPiSession {
	title := strings.TrimSpace(meta.Title)
	normalizedCWD := strings.TrimRight(strings.ReplaceAll(strings.TrimSpace(meta.Cwd), `\`, "/"), "/")
	cwdParts := strings.Split(normalizedCWD, "/")
	cwdBase := cwdParts[len(cwdParts)-1]
	flattenedCWD := flattenLegacyPiPath(meta.Cwd)
	lowerTitle := strings.ToLower(title)
	if title == "" ||
		strings.ContainsAny(title, `/\`) ||
		(normalizedCWD != "" && strings.Contains(lowerTitle, strings.ToLower(normalizedCWD))) ||
		(cwdBase != "" && strings.EqualFold(title, cwdBase)) ||
		(flattenedCWD != "" && collapseUnderscores(lowerTitle) == collapseUnderscores(strings.ToLower(flattenedCWD))) {
		title = defaultSessionTitle(meta.Backend)
	}
	return publicPiSession{
		ID:           meta.ID,
		DeviceID:     meta.DeviceID,
		ProjectID:    meta.ProjectID,
		Backend:      protocol.NormalizeBackend(meta.Backend),
		Title:        title,
		MessageCount: meta.MessageCount,
		SizeBytes:    meta.SizeBytes,
		CreatedAt:    meta.CreatedAt.Format(time.RFC3339Nano),
		ModifiedAt:   meta.ModifiedAt.Format(time.RFC3339Nano),
		Persisted:    meta.Persisted,
		Active:       meta.Active,
		Commands:     append([]protocol.PiCommand(nil), meta.Commands...),
		NativeID:     meta.NativeID,
		Directory:    meta.Cwd,
	}
}

func flattenLegacyPiPath(value string) string {
	var result strings.Builder
	for _, r := range strings.TrimSpace(value) {
		if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '.' || r == '-' {
			result.WriteRune(r)
		} else {
			result.WriteByte('_')
		}
	}
	return result.String()
}

func collapseUnderscores(value string) string {
	for strings.Contains(value, "__") {
		value = strings.ReplaceAll(value, "__", "_")
	}
	return value
}

// legacyPiSessionID reproduces the retired ADR-0052 opaque session id. It is
// never exposed: it only matches deletion tombstones written before the
// migration to native Pi session ids (ADR-0131).
func legacyPiSessionID(deviceID string, cwd string, nativeID string, hmacSecret string) string {
	mac := hmac.New(sha256.New, []byte(hmacSecret))
	mac.Write([]byte(deviceID + "\x00" + cwd + "\x00" + nativeID))
	sum := mac.Sum(nil)
	return "pis_" + base64.RawURLEncoding.EncodeToString(sum[:24])
}

func piBoolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
