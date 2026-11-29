package agent

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"code-mirror/apps/agent/internal/acp"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// handleNotification maps one ACP session/update into the runtime's message
// state and broadcasts a Pi-compatible chat event.
func (r *AgyRuntime) handleNotification(method string, params json.RawMessage) {
	if method != "session/update" {
		return
	}
	var notification struct {
		SessionID string     `json:"sessionId"`
		Update    acp.Update `json:"update"`
	}
	if err := json.Unmarshal(params, &notification); err != nil || notification.SessionID == "" {
		return
	}
	r.mu.Lock()
	if r.deleted[notification.SessionID] {
		r.mu.Unlock()
		return
	}
	session := r.sessions[notification.SessionID]
	if session == nil {
		session = r.newSessionLocked(notification.SessionID, "")
	}
	// 收到实时更新说明会话已经在运行；后续读取不应再次 load。
	session.Loaded = true
	changed := r.applyUpdateLocked(session, notification.Update)
	if !changed {
		r.mu.Unlock()
		return
	}
	r.bumpLocked(session)
	snapshot := *session
	snapshot.Messages = append([]protocol.PiChatMessage(nil), session.Messages...)
	r.mu.Unlock()
	r.emitChat(&snapshot)
}

func (r *AgyRuntime) applyUpdateLocked(session *agySession, update acp.Update) bool {
	switch update.SessionUpdate {
	case "user_message_chunk":
		if update.Content == nil || update.Content.Type != "text" || update.Content.Text == "" {
			return false
		}
		session.Messages = append(session.Messages, protocol.PiChatMessage{
			ID: r.nextMessageIDLocked(), Role: "user", Text: truncateText(update.Content.Text, protocol.MaxPiPromptBytes), CreatedAt: agyTimestamp(),
		})
		session.AssistantID = ""
		r.trimMessagesLocked(session)
		return true
	case "agent_message_chunk":
		if update.Content == nil || update.Content.Type != "text" || update.Content.Text == "" {
			return false
		}
		index := r.assistantIndexLocked(session)
		session.Messages[index].Text = truncateText(session.Messages[index].Text+update.Content.Text, protocol.MaxPiPromptBytes)
		return true
	case "agent_thought_chunk":
		if update.Content == nil || update.Content.Type != "text" || update.Content.Text == "" {
			return false
		}
		index := r.assistantIndexLocked(session)
		session.Messages[index].Thinking = truncateText(session.Messages[index].Thinking+update.Content.Text, protocol.MaxPiThinkingBytes)
		return true
	case "tool_call", "tool_call_update":
		if update.ToolCall == nil {
			return false
		}
		index := r.assistantIndexLocked(session)
		r.applyToolCallLocked(session, index, *update.ToolCall)
		return true
	case "usage_update":
		if update.Size > 0 {
			session.ContextUsed = update.Used
			session.ContextSize = update.Size
		}
		return false
	case "session_info_update":
		if update.Title == "" {
			return false
		}
		session.Title = truncateText(update.Title, protocol.MaxPiTitleBytes)
		return true
	case "available_commands_update":
		commands := make([]protocol.PiCommand, 0, len(update.Commands))
		seen := make(map[string]struct{}, len(update.Commands))
		for _, command := range update.Commands {
			converted := protocol.PiCommand{Name: command.Name, Description: command.Description}
			if converted.Validate() != nil {
				continue
			}
			if _, duplicate := seen[converted.Name]; duplicate {
				continue
			}
			seen[converted.Name] = struct{}{}
			commands = append(commands, converted)
			if len(commands) >= protocol.MaxPiCommands {
				break
			}
		}
		session.Commands = commands
		return false
	case "plan":
		if len(update.Entries) == 0 {
			return false
		}
		index := r.planMessageIndexLocked(session)
		session.Messages[index].Text = truncateText(renderAgyPlan(update.Entries), protocol.MaxPiPromptBytes)
		return true
	default:
		return false
	}
}

func (r *AgyRuntime) assistantIndexLocked(session *agySession) int {
	if session.AssistantID != "" {
		for index := len(session.Messages) - 1; index >= 0; index-- {
			if session.Messages[index].ID == session.AssistantID {
				return index
			}
		}
	}
	session.AssistantID = r.nextMessageIDLocked()
	session.Messages = append(session.Messages, protocol.PiChatMessage{ID: session.AssistantID, Role: "assistant", CreatedAt: agyTimestamp()})
	r.trimMessagesLocked(session)
	return len(session.Messages) - 1
}

// planMessageIndexLocked 返回计划消息的位置；没有就新建一条助手消息。
func (r *AgyRuntime) planMessageIndexLocked(session *agySession) int {
	if session.PlanMessage != "" {
		for index := len(session.Messages) - 1; index >= 0; index-- {
			if session.Messages[index].ID == session.PlanMessage {
				return index
			}
		}
	}
	session.PlanMessage = r.nextMessageIDLocked()
	session.Messages = append(session.Messages, protocol.PiChatMessage{
		ID: session.PlanMessage, Role: "assistant", CreatedAt: agyTimestamp(),
	})
	r.trimMessagesLocked(session)
	return len(session.Messages) - 1
}

// renderAgyPlan 把 ACP 计划渲染成 Markdown 任务列表，直接复用现有消息渲染。
func renderAgyPlan(entries []acp.PlanEntry) string {
	var builder strings.Builder
	builder.WriteString("**Plan**\n\n")
	for _, entry := range entries {
		content := strings.TrimSpace(entry.Content)
		if content == "" {
			continue
		}
		switch entry.Status {
		case "completed":
			builder.WriteString("- [x] ")
		case "in_progress":
			builder.WriteString("- [ ] **→ ")
		default:
			builder.WriteString("- [ ] ")
		}
		builder.WriteString(content)
		if entry.Status == "in_progress" {
			builder.WriteString("**")
		}
		if entry.Priority == "high" {
			builder.WriteString(" (high)")
		}
		builder.WriteString("\n")
	}
	return builder.String()
}

func (r *AgyRuntime) trimMessagesLocked(session *agySession) {
	if len(session.Messages) <= agyMaxMessages {
		return
	}
	session.Messages = session.Messages[len(session.Messages)-agyMaxMessages:]
}

func (r *AgyRuntime) applyToolCallLocked(session *agySession, messageIndex int, call acp.ToolCall) {
	message := &session.Messages[messageIndex]
	id := sanitizeToolID(call.ToolCallID)
	if id == "" || id == "call" {
		id = sanitizeToolID(call.Title)
	}
	// ACP 的 tool_call_update 可以只带变化的字段；已有条目要保留未变化的
	// 名称、输入与输出，否则一个只带 status 的更新会把工具改写成 read。
	if state, ok := session.Tools[id]; ok && state.index < len(message.Tools) {
		tool := message.Tools[state.index]
		if call.Kind != "" || call.Name != "" {
			tool.Name = agyToolName(call)
			tool.Input = agyToolInput(call, session.Cwd)
		}
		if call.Status != "" {
			tool.Status = agyToolStatus(call.Status)
		}
		if tool.Name != "write" && tool.Name != "edit" && tool.Status == "completed" && len(call.RawOutput) > 0 {
			tool.Output = truncateText(string(call.RawOutput), protocol.MaxPiToolOutputBytes)
		}
		message.Tools[state.index] = tool
		return
	}
	tool := protocol.PiToolCall{
		ID: id, Name: agyToolName(call), Input: agyToolInput(call, session.Cwd),
	}
	if call.Status != "" {
		tool.Status = agyToolStatus(call.Status)
	} else {
		tool.Status = "running"
	}
	if tool.Name != "write" && tool.Name != "edit" && tool.Status == "completed" && len(call.RawOutput) > 0 {
		tool.Output = truncateText(string(call.RawOutput), protocol.MaxPiToolOutputBytes)
	}
	if len(message.Tools) >= protocol.MaxPiToolCallsPerMessage {
		return
	}
	session.Tools[id] = agyToolState{index: len(message.Tools)}
	message.Tools = append(message.Tools, tool)
}

func (r *AgyRuntime) emitChat(session *agySession) {
	if session == nil || len(session.Messages) == 0 {
		return
	}
	envelope, status, err := agyChatEnvelope(session)
	if err != nil {
		r.logger.Debug("agy chat event rejected", zap.Error(err))
		return
	}
	r.broadcast(envelope)
	if r.piNotify != nil {
		r.piNotify.ObserveChatStatus(session.Cwd, session.ID, status, session.Epoch, session.Sequence)
	}
}

func agyChatEnvelope(session *agySession) (protocol.Envelope, string, error) {
	status := "idle"
	if session.Busy {
		status = "busy"
	}
	event := protocol.PiChatEvent{
		Type: "chat.replaced", SessionID: session.ID, Cwd: session.Cwd,
		Epoch: session.Epoch, Sequence: session.Sequence, Status: status,
		Messages: session.Messages, ContextUsage: agyContextUsage(session),
	}
	if err := event.Validate(); err != nil {
		return protocol.Envelope{}, "", err
	}
	body, err := json.Marshal(event)
	if err != nil {
		return protocol.Envelope{}, "", err
	}
	if len(body) > protocol.MaxPiEventBytes {
		// 大消息窗口走历史接口，避免直连和中继处理超限的正文帧。
		event.Type = "chat.resync"
		event.Messages = []protocol.PiChatMessage{}
		body, err = json.Marshal(event)
		if err != nil {
			return protocol.Envelope{}, "", err
		}
	}
	return protocol.Envelope{Event: "pi", ProjectPath: session.Cwd, Body: body}, status, nil
}

func (r *AgyRuntime) broadcast(envelope protocol.Envelope) {
	r.mu.Lock()
	subscribers := make([]*agySubscriber, 0, len(r.subscribers))
	for _, subscriber := range r.subscribers {
		subscribers = append(subscribers, subscriber)
	}
	r.mu.Unlock()
	for _, subscriber := range subscribers {
		select {
		case subscriber.events <- envelope:
		default:
			// 保留最新事件；Web 会用权威历史快照修复序号缺口。
			select {
			case <-subscriber.events:
			default:
			}
			select {
			case subscriber.events <- envelope:
			default:
			}
		}
	}
}

// emitSessionIndex 推送 Antigravity 后端的完整会话目录快照。Cloud 按后端合并，
// 因此 Pi 的快照不会被覆盖（ADR-0164）。
func (r *AgyRuntime) emitSessionIndex() {
	r.mu.Lock()
	if r.state != AgyStateReady && r.indexEpoch == "" {
		r.mu.Unlock()
		return
	}
	r.indexSeq++
	epoch := r.indexEpoch
	sequence := r.indexSeq
	refs := make([]protocol.PiSessionStatusIndexRef, 0, len(r.sessions))
	for _, session := range r.sessions {
		if _, ok := r.canonicalCwd(session.Cwd); !ok {
			continue
		}
		status := "idle"
		if session.Busy {
			status = "busy"
		}
		ref := protocol.PiSessionStatusIndexRef{
			SessionID: session.ID, Backend: protocol.BackendAgy, Cwd: session.Cwd,
			Status: status, Title: session.Title,
		}
		if ref.Validate() == nil {
			refs = append(refs, ref)
		}
	}
	r.mu.Unlock()
	event := protocol.PiSessionStatusIndexEvent{
		Type: protocol.PiSessionStatusIndexEventReplaced, Backend: protocol.BackendAgy,
		Epoch: epoch, Sequence: sequence, Refs: refs,
	}
	if err := event.Validate(); err != nil {
		r.logger.Debug("agy session index rejected", zap.Error(err))
		return
	}
	body, err := json.Marshal(event)
	if err != nil {
		return
	}
	r.broadcast(protocol.Envelope{Event: "pi-session-status-index", Body: body})
}

// SubscribeEvents registers one event stream. Pi 的事件信封被复用，因为会话
// ID 在全设备范围内唯一（ADR-0163）。
func (r *AgyRuntime) SubscribeEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	if request.Method != http.MethodGet || request.Path != "/event" || request.SubscriptionID == "" || request.Target != protocol.RouteTargetPi {
		return errors.New("invalid agy event subscription")
	}
	if r.Status().State != AgyStateReady {
		return errors.New("agy backend is not available")
	}
	token := r.registerSubscriber(request.SubscriptionID)
	// 订阅函数必须在注册后立即返回：隧道要收到 OK 才建立中继流。事件循环放到
	// 后台，否则 BackendRouter.EventHandler 的 wg.Wait 会一直阻塞（ADR-0164）。
	go func() {
		defer r.unregisterSubscriber(request.SubscriptionID, token)
		r.emitSessionIndex()
		r.mu.Lock()
		snapshots := make([]protocol.Envelope, 0, len(r.sessions))
		for _, session := range r.sessions {
			if len(session.Messages) == 0 {
				continue
			}
			if envelope, _, err := agyChatEnvelope(session); err == nil {
				snapshots = append(snapshots, envelope)
			}
		}
		r.mu.Unlock()

		r.mu.Lock()
		subscriber := r.subscribers[request.SubscriptionID]
		r.mu.Unlock()
		if subscriber == nil {
			return
		}
		for _, snapshot := range snapshots {
			if err := emit(snapshot); err != nil {
				return
			}
		}
		for {
			select {
			case <-ctx.Done():
				return
			case event, ok := <-subscriber.events:
				if !ok {
					return
				}
				if err := emit(event); err != nil {
					return
				}
			}
		}
	}()
	return nil
}

func (r *AgyRuntime) registerSubscriber(id string) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.nextSub++
	r.subscribers[id] = &agySubscriber{token: r.nextSub, events: make(chan protocol.Envelope, 16)}
	return r.nextSub
}

func (r *AgyRuntime) unregisterSubscriber(id string, token uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if subscriber := r.subscribers[id]; subscriber == nil || subscriber.token != token {
		return
	}
	delete(r.subscribers, id)
}

// handlePermissionRequest turns an ACP permission request into a pending
// approval and blocks this request handler until the user answers. It runs on
// its own goroutine, so the ACP reader keeps processing updates (ADR-0165).
func (r *AgyRuntime) handlePermissionRequest(method string, params json.RawMessage) (any, error) {
	if method != "session/request_permission" {
		return nil, &acp.RPCError{Code: -32601, Message: "unsupported request " + method}
	}
	var request acp.PermissionRequest
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, &acp.RPCError{Code: -32602, Message: "invalid permission request"}
	}
	sessionCwd := ""
	r.mu.Lock()
	if session := r.sessions[request.SessionID]; session != nil {
		sessionCwd = session.Cwd
	}
	r.mu.Unlock()
	approval, err := agyApproval(request, sessionCwd)
	if err != nil {
		return nil, &acp.RPCError{Code: -32602, Message: err.Error()}
	}
	pending := &agyPendingApproval{approval: approval, options: request.Options, outcome: make(chan acp.PermissionResponse, 1), session: request.SessionID}
	r.mu.Lock()
	r.approvals[approval.ID] = pending
	session := r.sessions[request.SessionID]
	if session != nil {
		r.bumpLocked(session)
	}
	r.mu.Unlock()
	r.emitApprovals(request.SessionID)
	if r.piNotify != nil {
		r.piNotify.EmitApprovalPending(sessionCwd, request.SessionID, approval.ID)
	}

	select {
	case response := <-pending.outcome:
		r.emitApprovals(request.SessionID)
		return response, nil
	case <-time.After(agyApprovalLimit):
		r.mu.Lock()
		delete(r.approvals, approval.ID)
		r.mu.Unlock()
		r.emitApprovals(request.SessionID)
		return acp.PermissionResponse{Outcome: acp.PermissionOutcome{Outcome: "cancelled"}}, nil
	}
}

// cancelApprovals 结束某个会话的所有待审批请求，并广播空快照。
// 取消、关闭、删除与清空审批都必须走这里，避免 Web 一直显示旧卡片。
func (r *AgyRuntime) cancelApprovals(sessionID string) {
	if sessionID == "" {
		return
	}
	changed := false
	r.mu.Lock()
	for approvalID, pending := range r.approvals {
		if pending.session != sessionID {
			continue
		}
		delete(r.approvals, approvalID)
		select {
		case pending.outcome <- acp.PermissionResponse{Outcome: acp.PermissionOutcome{Outcome: "cancelled"}}:
		default:
		}
		changed = true
	}
	r.mu.Unlock()
	if changed {
		r.emitApprovals(sessionID)
	}
}

func (r *AgyRuntime) emitApprovals(sessionID string) {
	r.mu.Lock()
	session := r.sessions[sessionID]
	epoch, sequence := newAgyEpoch(), uint64(1)
	cwd := ""
	if session != nil {
		epoch, sequence, cwd = session.Epoch, session.Sequence+1, session.Cwd
	}
	approvals := make([]protocol.PiApproval, 0)
	for _, pending := range r.approvals {
		if pending.session == sessionID {
			approvals = append(approvals, pending.approval)
		}
	}
	r.mu.Unlock()
	event := protocol.PiApprovalEvent{Type: protocol.PiApprovalEventReplaced, SessionID: sessionID, Cwd: cwd, Epoch: epoch, Sequence: sequence, Approvals: approvals}
	if err := event.Validate(); err != nil {
		r.logger.Debug("agy approval event rejected", zap.Error(err))
		return
	}
	body, err := json.Marshal(event)
	if err != nil {
		return
	}
	r.broadcast(protocol.Envelope{Event: "pi-approval", ProjectPath: cwd, Body: body})
}

func agyApproval(request acp.PermissionRequest, cwd string) (protocol.PiApproval, error) {
	call := request.ToolCall
	if call == nil {
		call = &acp.ToolCall{}
	}
	path, command := agyApprovalScope(*call)
	var tool string
	switch agyEffectiveKind(*call) {
	case "execute":
		tool = "bash"
	case "read", "search":
		tool = "read"
	case "edit", "create", "delete", "move", "write":
		tool = "edit"
	default:
		// 其他工具（浏览器、MCP 等）没有对应的 Pi 工具；用 bash 形态展示，
		// 让审批卡片仍然显示来源（ADR-0165）。
		tool = "bash"
	}
	if tool == "bash" && command == "" {
		command = "antigravity:" + sanitizeToolID(call.Title)
	}
	approval := protocol.PiApproval{
		ID:        newApprovalID(),
		SessionID: request.SessionID,
		Backend:   protocol.BackendAgy,
		Tool:      tool,
		CreatedAt: agyTimestamp(),
	}
	if tool == "bash" {
		approval.Command = truncateText(command, protocol.MaxPiApprovalCommandBytes)
	} else {
		// 审批路径必须是绝对且 clean 的路径；工具卡片仍使用工作区相对路径。
		if path == "" {
			path = cwd
		}
		if !filepath.IsAbs(path) && cwd != "" {
			path = filepath.Join(cwd, path)
		}
		approval.Path = truncateText(filepath.Clean(path), protocol.MaxPiApprovalPathBytes)
	}
	if err := approval.Validate(); err != nil {
		return protocol.PiApproval{}, err
	}
	return approval, nil
}

func agyApprovalScope(call acp.ToolCall) (path string, command string) {
	// 优先使用工具参数里的路径；locations 可能是 file:// URI。
	var input map[string]any
	_ = json.Unmarshal(call.RawInput, &input)
	for _, key := range []string{"Path", "path", "TargetFile", "file_path", "directory_path"} {
		if value, ok := input[key].(string); ok && value != "" {
			path = agyWirePath(value)
			break
		}
	}
	if path == "" && len(call.Locations) > 0 {
		path = agyWirePath(call.Locations[0].Path)
	}
	for _, key := range []string{"CommandLine", "command", "Command"} {
		if value, ok := input[key].(string); ok && value != "" {
			command = value
			break
		}
	}
	return path, command
}

func newApprovalID() string {
	buffer := make([]byte, 8)
	if _, err := rand.Read(buffer); err != nil {
		return "pia_agy00000000"
	}
	return "pia_" + hex.EncodeToString(buffer)
}

func sanitizeToolID(value string) string {
	var builder strings.Builder
	for _, char := range value {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char == '_' || char == '-' || char == '.' {
			builder.WriteRune(char)
		}
	}
	id := builder.String()
	if id == "" {
		id = "call"
	}
	if len(id) > 64 {
		id = id[:64]
	}
	return id
}

func agyEffectiveKind(call acp.ToolCall) string {
	if call.Kind != "" {
		return call.Kind
	}
	name := strings.ToLower(call.Name)
	switch {
	case strings.Contains(name, "run_command"), strings.Contains(name, "execute"), strings.Contains(name, "subagent"):
		return "execute"
	case strings.Contains(name, "read"), strings.Contains(name, "view_file"):
		return "read"
	case strings.Contains(name, "grep"), strings.Contains(name, "search"), strings.Contains(name, "find"):
		return "search"
	case strings.Contains(name, "write"), strings.Contains(name, "edit"), strings.Contains(name, "create"), strings.Contains(name, "delete"):
		return "edit"
	default:
		return "other"
	}
}

func agyToolName(call acp.ToolCall) string {
	switch agyEffectiveKind(call) {
	case "read":
		return "read"
	case "search":
		return "grep"
	case "edit", "delete", "move":
		return "write"
	case "execute":
		return "bash"
	default:
		// 未知工具（MCP、浏览器等）以命令形式展示，名称里保留来源。
		return "bash"
	}
}

func agyToolStatus(status string) string {
	switch status {
	case "completed":
		return "completed"
	case "failed":
		return "error"
	default:
		return "running"
	}
}

func agyToolInput(call acp.ToolCall, cwd string) map[string]any {
	path := ""
	var raw map[string]any
	_ = json.Unmarshal(call.RawInput, &raw)
	for _, key := range []string{"Path", "path", "TargetFile", "file_path", "directory_path"} {
		if value, ok := raw[key].(string); ok && value != "" {
			path = agyWirePath(value)
			break
		}
	}
	if path == "" && len(call.Locations) > 0 {
		path = agyWirePath(call.Locations[0].Path)
	}
	path = publicToolPath(path, cwd)
	if strings.Contains(strings.ToLower(call.Name+" "+call.Title), "subagent") {
		return map[string]any{"command": truncateText("subagent: "+call.Title, protocol.MaxPiToolCommandBytes)}
	}
	switch agyToolName(call) {
	case "bash":
		command := ""
		for _, key := range []string{"CommandLine", "command", "Command"} {
			if value, ok := raw[key].(string); ok && value != "" {
				command = value
				break
			}
		}
		if command == "" {
			command = "antigravity:" + sanitizeToolID(call.Title)
		}
		return map[string]any{"command": truncateText(command, protocol.MaxPiToolCommandBytes)}
	case "grep":
		pattern := "*"
		for _, key := range []string{"Query", "query", "Pattern", "pattern"} {
			if value, ok := raw[key].(string); ok && value != "" {
				pattern = value
				break
			}
		}
		return map[string]any{"path": path, "pattern": truncateText(pattern, 200)}
	default:
		return map[string]any{"path": path}
	}
}

func publicToolPath(path, cwd string) string {
	if path == "" {
		return "."
	}
	if cwd != "" {
		if relative, err := filepath.Rel(cwd, path); err == nil && !strings.HasPrefix(relative, "..") {
			if relative == "." {
				return "."
			}
			return filepath.ToSlash(relative)
		}
	}
	return filepath.Base(path)
}

// agyWirePath 把 file:// URI 归一化成文件系统路径。
func agyWirePath(value string) string {
	if strings.HasPrefix(value, "file://") {
		if parsed, err := url.Parse(value); err == nil && parsed.Path != "" {
			return parsed.Path
		}
	}
	return value
}

func truncateText(value string, limit int) string {
	if limit <= 0 || len(value) <= limit {
		return value
	}
	return value[:limit]
}
