package agent

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"code-mirror/apps/agent/internal/codexrpc"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// handleNotification 将 Codex App Server 推送的流式通知映射到会话消息并广播 chat.patch。
func (r *CodexRuntime) handleNotification(method string, params json.RawMessage) {
	switch method {
	case "turn/started":
		var n codexrpc.TurnNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" {
			return
		}
		var indexChanged bool
		r.mu.Lock()
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil {
				s.Busy = true
				s.ActiveTurnID = n.Turn.ID
				s.AssistantID = ""
				s.PlanMessage = ""
				s.LastEmit = time.Now()
				if n.Turn.ID != "" && s.LastTurnID != n.Turn.ID {
					s.PendingPrevTurnID = s.LastTurnID
				}
				indexChanged = true
			}
		}
		r.mu.Unlock()
		if indexChanged {
			r.emitSessionIndex()
		}

	case "turn/completed":
		var n codexrpc.TurnNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" {
			return
		}
		var cleanupPaths []string
		var indexChanged bool
		var titleJob func()
		r.mu.Lock()
		if titleThread := r.titleThreads[n.ThreadID]; titleThread != nil {
			titleThread.complete(n.Turn)
			r.mu.Unlock()
			return
		}
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil {
				before := cloneCodexMessages(s.Messages)
				s.Busy = false
				if n.Turn.ID != "" {
					s.LastTurnID = n.Turn.ID
				}
				s.ActiveTurnID = ""
				s.ModifiedAt = agyTimestamp()
				if s.cancelWatchdog != nil {
					s.cancelWatchdog()
					s.cancelWatchdog = nil
				}
				cleanupPaths = append(cleanupPaths, s.tempFiles...)
				s.tempFiles = nil
				if n.Turn.Status == "failed" && n.Turn.Error != nil && n.Turn.Error.Message != "" {
					idx := r.assistantIndexLocked(s)
					s.Messages[idx].Error = &protocol.PiChatMessageError{
						Reason:  "error",
						Message: truncateText(strings.ReplaceAll(n.Turn.Error.Message, "\x00", ""), protocol.MaxPiMessageErrorBytes),
					}
				}
				if s.Loaded {
					r.publishChatLocked(s, before, true)
					if n.Turn.Status == "completed" {
						titleJob = r.prepareCodexTitleLocked(s)
					}
				}
				indexChanged = true
			}
		}
		r.mu.Unlock()
		removeCodexTempFiles(cleanupPaths)
		if indexChanged {
			r.emitSessionIndex()
		}
		if titleJob != nil {
			go titleJob()
		}

	case "item/started":
		var n codexrpc.ItemNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" {
			return
		}
		r.mu.Lock()
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil && s.Loaded {
				before := cloneCodexMessages(s.Messages)
				if r.applyItemLocked(s, n.TurnID, n.Item, false) {
					r.publishChatLocked(s, before, false)
				}
			}
		}
		r.mu.Unlock()

	case "item/completed":
		var n codexrpc.ItemNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" {
			return
		}
		r.mu.Lock()
		if titleThread := r.titleThreads[n.ThreadID]; titleThread != nil {
			titleThread.record(n.Item)
			r.mu.Unlock()
			return
		}
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil && s.Loaded {
				before := cloneCodexMessages(s.Messages)
				if r.applyItemLocked(s, n.TurnID, n.Item, true) {
					r.publishChatLocked(s, before, false)
				}
			}
		}
		r.mu.Unlock()

	case "item/agentMessage/delta":
		var n codexrpc.DeltaNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" || n.Delta == "" {
			return
		}
		r.mu.Lock()
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil && s.Loaded {
				before := cloneCodexMessages(s.Messages)
				s.StreamedItems[n.ItemID] = true
				r.appendAssistantTextLocked(s, n.Delta, false)
				r.publishChatLocked(s, before, false)
			}
		}
		r.mu.Unlock()

	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
		var n codexrpc.DeltaNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" || n.Delta == "" {
			return
		}
		r.mu.Lock()
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil && s.Loaded {
				before := cloneCodexMessages(s.Messages)
				s.StreamedItems[n.ItemID] = true
				r.appendAssistantTextLocked(s, n.Delta, true)
				r.publishChatLocked(s, before, false)
			}
		}
		r.mu.Unlock()

	case "item/commandExecution/outputDelta":
		var n codexrpc.DeltaNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" || n.ItemID == "" || n.Delta == "" {
			return
		}
		r.mu.Lock()
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil && s.Loaded {
				// 运行中的工具按协议不能带 output；先暂存，待工具完成时一次性写入。
				id := codexSafeToolID(n.ItemID, "bash")
				cleaned := strings.ReplaceAll(n.Delta, "\x00", "")
				s.ToolOutputs[id] = truncateText(s.ToolOutputs[id]+cleaned, protocol.MaxPiToolOutputBytes)
				s.LastEmit = time.Now()
			}
		}
		r.mu.Unlock()

	case "turn/plan/updated":
		var n codexrpc.TurnPlanNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" || len(n.Plan) == 0 {
			return
		}
		r.mu.Lock()
		if !r.deleted[n.ThreadID] {
			if s := r.sessions[n.ThreadID]; s != nil && s.Loaded {
				before := cloneCodexMessages(s.Messages)
				idx := r.planMessageIndexLocked(s)
				s.Messages[idx].Text = truncateText(renderCodexPlan(n.Explanation, n.Plan), protocol.MaxPiPromptBytes)
				r.publishChatLocked(s, before, false)
			}
		}
		r.mu.Unlock()

	case "thread/tokenUsage/updated":
		var n codexrpc.TokenUsageNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" {
			return
		}
		r.mu.Lock()
		if s := r.sessions[n.ThreadID]; s != nil {
			used := n.TokenUsage.Last.TotalTokens
			if used == 0 {
				used = n.TokenUsage.Total.TotalTokens
			}
			if used > 0 {
				s.ContextUsed = used
			}
			if n.TokenUsage.ModelContextWindow != nil && *n.TokenUsage.ModelContextWindow > 0 {
				s.ContextSize = *n.TokenUsage.ModelContextWindow
			}
		}
		r.mu.Unlock()

	case "thread/name/updated":
		var n codexrpc.ThreadNameUpdatedNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" || n.ThreadName == "" {
			return
		}
		changed := false
		r.mu.Lock()
		if s := r.sessions[n.ThreadID]; s != nil && !r.deleted[n.ThreadID] {
			changed = setCodexNameLocked(s, n.ThreadName)
		}
		r.mu.Unlock()
		if changed {
			r.emitSessionIndex()
		}

	case "thread/deleted", "thread/archived":
		var n codexrpc.ThreadIDNotification
		if json.Unmarshal(params, &n) != nil || n.ThreadID == "" {
			return
		}
		r.mu.Lock()
		delete(r.sessions, n.ThreadID)
		r.deleted[n.ThreadID] = true
		r.mu.Unlock()
		r.emitSessionIndex()
	}
}

// hydrateThreadLocked 用 thread/read 返回的结构化 turns/items 重建会话消息与 fork 锚点。
func (r *CodexRuntime) hydrateThreadLocked(s *codexSession, thread *codexrpc.Thread) {
	if thread == nil {
		return
	}
	if thread.Name != "" {
		setCodexNameLocked(s, thread.Name)
	} else if s.Title == "" && thread.Preview != "" {
		s.Title = truncateText(sanitizeTitle(thread.Preview), protocol.MaxPiTitleBytes)
	}
	if thread.Model != "" {
		s.Model = thread.Model
	}
	if thread.ReasoningEffort != "" {
		s.Effort = thread.ReasoningEffort
	}
	if thread.CreatedAt > 0 {
		s.CreatedAt = time.Unix(thread.CreatedAt, 0).UTC().Format(time.RFC3339Nano)
	}
	if thread.UpdatedAt > 0 {
		s.ModifiedAt = time.Unix(thread.UpdatedAt, 0).UTC().Format(time.RFC3339Nano)
	}
	s.Busy = thread.Status.Type == "active"

	s.Messages = nil
	s.Tools = map[string]codexToolState{}
	s.ToolOutputs = map[string]string{}
	s.StreamedItems = map[string]bool{}
	s.MessageTurns = map[string]codexTurnAnchor{}
	s.AssistantID = ""
	s.PlanMessage = ""
	s.LastTurnID = ""

	prevTurnID := ""
	for _, turn := range thread.Turns {
		s.AssistantID = ""
		s.PlanMessage = ""
		for _, item := range turn.Items {
			if item.Type == "userMessage" {
				text := extractCodexUserText(item.Content)
				if text == "" {
					text = "[attachment]"
				}
				msgID := r.appendUserMessageLocked(s, text, item.StartedAtMs)
				if msgID != "" {
					s.MessageTurns[msgID] = codexTurnAnchor{
						TurnID:     turn.ID,
						PrevTurnID: prevTurnID,
						Text:       text,
					}
				}
				continue
			}
			r.applyItemLocked(s, turn.ID, item, true)
		}
		if turn.Status == "failed" && turn.Error != nil && turn.Error.Message != "" {
			idx := r.assistantIndexLocked(s)
			s.Messages[idx].Error = &protocol.PiChatMessageError{
				Reason:  "error",
				Message: truncateText(strings.ReplaceAll(turn.Error.Message, "\x00", ""), protocol.MaxPiMessageErrorBytes),
			}
		}
		if turn.Status == "inProgress" {
			s.Busy = true
			s.ActiveTurnID = turn.ID
		}
		if turn.ID != "" {
			prevTurnID = turn.ID
			s.LastTurnID = turn.ID
		}
	}
	s.Loaded = true
}

func (r *CodexRuntime) applyItemLocked(s *codexSession, turnID string, item codexrpc.ThreadItem, completed bool) bool {
	switch item.Type {
	case "userMessage":
		// 我们在 chat.prompt 时已经先写过乐观用户消息；这里只补登记 turn 锚点，避免重复显示。
		text := extractCodexUserText(item.Content)
		if text == "" {
			text = "[attachment]"
		}
		for i := len(s.Messages) - 1; i >= 0; i-- {
			if s.Messages[i].Role == "user" {
				if _, exists := s.MessageTurns[s.Messages[i].ID]; !exists && turnID != "" {
					s.MessageTurns[s.Messages[i].ID] = codexTurnAnchor{
						TurnID:     turnID,
						PrevTurnID: s.PendingPrevTurnID,
						Text:       s.Messages[i].Text,
					}
				}
				return false
			}
		}
		msgID := r.appendUserMessageLocked(s, text, item.StartedAtMs)
		if msgID != "" && turnID != "" {
			s.MessageTurns[msgID] = codexTurnAnchor{
				TurnID:     turnID,
				PrevTurnID: s.PendingPrevTurnID,
				Text:       text,
			}
		}
		return true

	case "agentMessage":
		if item.Text == "" {
			return false
		}
		if completed && item.ID != "" && s.StreamedItems[item.ID] {
			delete(s.StreamedItems, item.ID)
			return false
		}
		r.appendAssistantTextLocked(s, item.Text, false)
		return true

	case "reasoning":
		if completed && item.ID != "" && s.StreamedItems[item.ID] {
			delete(s.StreamedItems, item.ID)
			return false
		}
		text := extractCodexReasoningText(item)
		if text == "" {
			return false
		}
		r.appendAssistantTextLocked(s, text, true)
		return true

	case "plan":
		if strings.TrimSpace(item.Text) == "" {
			return false
		}
		idx := r.planMessageIndexLocked(s)
		s.Messages[idx].Text = truncateText(item.Text, protocol.MaxPiPromptBytes)
		return true

	case "commandExecution":
		cmd := strings.TrimSpace(item.Command)
		if cmd == "" {
			cmd = "command"
		}
		input := map[string]any{"command": truncateText(cmd, protocol.MaxPiToolCommandBytes)}
		isError := item.Status == "failed" || item.Status == "declined" || (item.ExitCode != nil && *item.ExitCode != 0)
		status := codexToolStatus(item.Status, completed, isError)
		output := item.AggregatedOutput
		if output == "" && status != "running" {
			output = s.ToolOutputs[codexSafeToolID(item.ID, "bash")]
		}
		return r.upsertToolCallLocked(s, item.ID, "bash", input, status, output)

	case "fileChange":
		path := ""
		for _, ch := range item.Changes {
			if ch.Path != "" {
				path = publicToolPath(ch.Path, s.Cwd)
				break
			}
		}
		if path == "" {
			path = "."
		}
		input := map[string]any{"path": path}
		isError := item.Status == "failed" || item.Status == "declined"
		status := codexToolStatus(item.Status, completed, isError)
		// 协议要求 edit/write 工具不携带 output。
		return r.upsertToolCallLocked(s, item.ID, "edit", input, status, "")

	case "mcpToolCall":
		label := strings.TrimSpace(item.Server + "/" + item.Tool)
		if label == "/" {
			label = "mcp"
		}
		input := map[string]any{"command": truncateText("mcp: "+label, protocol.MaxPiToolCommandBytes)}
		isError := item.Status == "failed" || (len(item.Error) > 0 && string(item.Error) != "null")
		status := codexToolStatus(item.Status, completed, isError)
		output := ""
		if isError && len(item.Error) > 0 && string(item.Error) != "null" {
			output = string(item.Error)
		} else if len(item.Result) > 0 && string(item.Result) != "null" {
			output = string(item.Result)
		}
		return r.upsertToolCallLocked(s, item.ID, "bash", input, status, output)

	case "webSearch":
		query := strings.TrimSpace(item.Query)
		if query == "" {
			query = "web_search"
		}
		input := map[string]any{"path": ".", "pattern": truncateText(query, 200)}
		return r.upsertToolCallLocked(s, item.ID, "grep", input, codexToolStatus(item.Status, completed, false), "")

	case "imageView":
		path := publicToolPath(item.Path, s.Cwd)
		input := map[string]any{"path": path}
		return r.upsertToolCallLocked(s, item.ID, "read", input, codexToolStatus(item.Status, completed, false), "")

	case "collabAgentToolCall", "subAgentActivity":
		title := strings.TrimSpace(item.Tool)
		if title == "" {
			title = strings.TrimSpace(item.AgentPath)
		}
		if title == "" {
			title = "subagent"
		}
		input := map[string]any{"command": truncateText("subagent: "+title, protocol.MaxPiToolCommandBytes)}
		return r.upsertToolCallLocked(s, item.ID, "bash", input, codexToolStatus(item.Status, completed, item.Status == "failed"), "")

	default:
		return false
	}
}

func (r *CodexRuntime) appendUserMessageLocked(s *codexSession, text string, startedAtMs int64) string {
	createdAt := agyTimestamp()
	if startedAtMs > 0 {
		createdAt = time.UnixMilli(startedAtMs).UTC().Format(time.RFC3339Nano)
	}
	firstID := ""
	for remain := text; remain != ""; {
		part := utf8Prefix(remain, protocol.MaxPiPromptBytes)
		msgID := r.nextMessageIDLocked()
		if firstID == "" {
			firstID = msgID
		}
		s.Messages = append(s.Messages, protocol.PiChatMessage{
			ID:        msgID,
			Role:      "user",
			Text:      part,
			CreatedAt: createdAt,
		})
		r.trimMessagesLocked(s)
		remain = remain[len(part):]
	}
	s.AssistantID = ""
	return firstID
}

func (r *CodexRuntime) appendAssistantTextLocked(s *codexSession, text string, thinking bool) {
	for text != "" {
		i := r.assistantIndexLocked(s)
		field, limit := &s.Messages[i].Text, protocol.MaxPiPromptBytes
		if thinking {
			field, limit = &s.Messages[i].Thinking, protocol.MaxPiThinkingBytes
		}
		part := utf8Prefix(text, limit-len(*field))
		*field += part
		text = text[len(part):]
		if text != "" {
			s.AssistantID = ""
		}
	}
}

func (r *CodexRuntime) assistantIndexLocked(s *codexSession) int {
	if s.AssistantID != "" {
		for index := len(s.Messages) - 1; index >= 0; index-- {
			if s.Messages[index].ID == s.AssistantID {
				return index
			}
		}
	}
	s.AssistantID = r.nextMessageIDLocked()
	s.Messages = append(s.Messages, protocol.PiChatMessage{ID: s.AssistantID, Role: "assistant", CreatedAt: agyTimestamp()})
	r.trimMessagesLocked(s)
	return len(s.Messages) - 1
}

func (r *CodexRuntime) planMessageIndexLocked(s *codexSession) int {
	if s.PlanMessage != "" {
		for index := len(s.Messages) - 1; index >= 0; index-- {
			if s.Messages[index].ID == s.PlanMessage {
				return index
			}
		}
	}
	s.PlanMessage = r.nextMessageIDLocked()
	s.Messages = append(s.Messages, protocol.PiChatMessage{ID: s.PlanMessage, Role: "assistant", CreatedAt: agyTimestamp()})
	r.trimMessagesLocked(s)
	return len(s.Messages) - 1
}

func (r *CodexRuntime) trimMessagesLocked(s *codexSession) {
	if len(s.Messages) <= codexMaxMessages {
		return
	}
	removed := s.Messages[:len(s.Messages)-codexMaxMessages]
	for _, msg := range removed {
		delete(s.MessageTurns, msg.ID)
		for _, tool := range msg.Tools {
			if s.Tools[tool.ID].messageID == msg.ID {
				delete(s.Tools, tool.ID)
			}
		}
	}
	s.Messages = s.Messages[len(removed):]
}

func (r *CodexRuntime) upsertToolCallLocked(s *codexSession, rawID, name string, input map[string]any, status, output string) bool {
	id := codexSafeToolID(rawID, name)
	if input == nil {
		input = map[string]any{}
	}
	truncatedOutput := ""
	if status != "running" && name != "write" && name != "edit" {
		truncatedOutput = truncateText(strings.ReplaceAll(output, "\x00", ""), protocol.MaxPiToolOutputBytes)
		delete(s.ToolOutputs, id)
	}

	if state, ok := s.Tools[id]; ok {
		for i := len(s.Messages) - 1; i >= 0; i-- {
			if s.Messages[i].ID == state.messageID && state.index < len(s.Messages[i].Tools) {
				s.Messages[i].Tools = append([]protocol.PiToolCall(nil), s.Messages[i].Tools...)
				tool := s.Messages[i].Tools[state.index]
				tool.Status = status
				if len(input) > 0 {
					tool.Input = input
				}
				if truncatedOutput != "" {
					tool.Output = truncatedOutput
				}
				s.Messages[i].Tools[state.index] = tool
				return true
			}
		}
	}

	idx := r.assistantIndexLocked(s)
	if len(s.Messages[idx].Tools) >= protocol.MaxPiToolCallsPerMessage {
		s.AssistantID = ""
		idx = r.assistantIndexLocked(s)
	}
	tool := protocol.PiToolCall{
		ID:     id,
		Name:   name,
		Input:  input,
		Status: status,
		Output: truncatedOutput,
	}
	s.Tools[id] = codexToolState{messageID: s.Messages[idx].ID, index: len(s.Messages[idx].Tools)}
	s.Messages[idx].Tools = append(s.Messages[idx].Tools, tool)
	return true
}

// handleServerRequest 处理 Codex App Server 发起的审批与提问请求（ADR-0172）。
func (r *CodexRuntime) handleServerRequest(method string, params json.RawMessage) (any, error) {
	switch method {
	case "item/commandExecution/requestApproval":
		return r.handleCommandApproval(params)
	case "item/fileChange/requestApproval":
		return r.handleFileChangeApproval(params)
	case "item/permissions/requestApproval":
		return r.handlePermissionsApproval(params)
	case "item/tool/requestUserInput":
		return r.handleUserInputRequest(params)
	default:
		return nil, &codexrpc.RPCError{Code: -32601, Message: "unsupported server request " + method}
	}
}

func (r *CodexRuntime) handleCommandApproval(params json.RawMessage) (any, error) {
	var req codexrpc.CommandExecutionApprovalParams
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, &codexrpc.RPCError{Code: -32602, Message: "invalid command approval request"}
	}
	command := strings.TrimSpace(req.Command)
	if command == "" {
		command = "codex command"
	}
	approval := protocol.PiApproval{
		ID:        newApprovalID(),
		SessionID: req.ThreadID,
		Backend:   protocol.BackendCodex,
		Tool:      protocol.PiApprovalToolBash,
		Command:   truncateText(strings.ReplaceAll(command, "\x00", ""), protocol.MaxPiApprovalCommandBytes),
		CreatedAt: agyTimestamp(),
	}
	res := r.awaitToolApproval(req.ThreadID, approval)
	switch {
	case res.canceled:
		return codexrpc.CommandExecutionApprovalResponse{Decision: "cancel"}, nil
	case res.decision == protocol.PiApprovalDecisionSession:
		return codexrpc.CommandExecutionApprovalResponse{Decision: "acceptForSession"}, nil
	case res.decision == protocol.PiApprovalDecisionOnce:
		return codexrpc.CommandExecutionApprovalResponse{Decision: "accept"}, nil
	default:
		return codexrpc.CommandExecutionApprovalResponse{Decision: "decline"}, nil
	}
}

func (r *CodexRuntime) handleFileChangeApproval(params json.RawMessage) (any, error) {
	var req codexrpc.FileChangeApprovalParams
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, &codexrpc.RPCError{Code: -32602, Message: "invalid fileChange approval request"}
	}
	path := strings.TrimSpace(req.GrantRoot)
	if path == "" {
		r.mu.Lock()
		if s := r.sessions[req.ThreadID]; s != nil {
			path = s.Cwd
		}
		r.mu.Unlock()
	}
	if path == "" {
		path = agyWorkDir(r.workspace)
	}
	approval := protocol.PiApproval{
		ID:        newApprovalID(),
		SessionID: req.ThreadID,
		Backend:   protocol.BackendCodex,
		Tool:      protocol.PiApprovalToolEdit,
		Path:      truncateText(filepath.Clean(path), protocol.MaxPiApprovalPathBytes),
		CreatedAt: agyTimestamp(),
	}
	res := r.awaitToolApproval(req.ThreadID, approval)
	switch {
	case res.canceled:
		return codexrpc.FileChangeApprovalResponse{Decision: "cancel"}, nil
	case res.decision == protocol.PiApprovalDecisionSession:
		return codexrpc.FileChangeApprovalResponse{Decision: "acceptForSession"}, nil
	case res.decision == protocol.PiApprovalDecisionOnce:
		return codexrpc.FileChangeApprovalResponse{Decision: "accept"}, nil
	default:
		return codexrpc.FileChangeApprovalResponse{Decision: "decline"}, nil
	}
}

func (r *CodexRuntime) handlePermissionsApproval(params json.RawMessage) (any, error) {
	var req codexrpc.PermissionsApprovalParams
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, &codexrpc.RPCError{Code: -32602, Message: "invalid permissions approval request"}
	}
	desc := strings.TrimSpace(req.Reason)
	if desc == "" {
		desc = "codex permissions: " + string(req.Permissions)
	}
	approval := protocol.PiApproval{
		ID:        newApprovalID(),
		SessionID: req.ThreadID,
		Backend:   protocol.BackendCodex,
		Tool:      protocol.PiApprovalToolBash,
		Command:   truncateText(strings.ReplaceAll(desc, "\x00", ""), protocol.MaxPiApprovalCommandBytes),
		CreatedAt: agyTimestamp(),
	}
	res := r.awaitToolApproval(req.ThreadID, approval)
	if res.canceled || res.decision == protocol.PiApprovalDecisionReject || res.decision == "" {
		return codexrpc.PermissionsApprovalResponse{Permissions: json.RawMessage(`{}`)}, nil
	}
	scope := "turn"
	if res.decision == protocol.PiApprovalDecisionSession {
		scope = "session"
	}
	granted := req.Permissions
	if len(granted) == 0 {
		granted = json.RawMessage(`{}`)
	}
	return codexrpc.PermissionsApprovalResponse{Permissions: granted, Scope: scope}, nil
}

// handleUserInputRequest 将 Codex 的模型提问直接送往人工收件箱，不走 LLM 自动审查（ADR-0172）。
func (r *CodexRuntime) handleUserInputRequest(params json.RawMessage) (any, error) {
	var req codexrpc.ToolRequestUserInputParams
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, &codexrpc.RPCError{Code: -32602, Message: "invalid user input request"}
	}
	questions := make([]protocol.PiApprovalQuestion, 0, len(req.Questions))
	for _, q := range req.Questions {
		pq := protocol.PiApprovalQuestion{
			ID:       truncateText(strings.ReplaceAll(q.ID, "\x00", ""), protocol.MaxPiApprovalQuestionIDBytes),
			Header:   truncateText(strings.ReplaceAll(q.Header, "\x00", ""), protocol.MaxPiApprovalQuestionTextBytes),
			Question: truncateText(strings.ReplaceAll(q.Question, "\x00", ""), protocol.MaxPiApprovalQuestionTextBytes),
			IsOther:  q.IsOther,
			IsSecret: q.IsSecret,
		}
		for _, opt := range q.Options {
			if len(pq.Options) >= protocol.MaxPiApprovalQuestionOptions {
				break
			}
			pq.Options = append(pq.Options, protocol.PiApprovalQuestionOption{
				Label:       truncateText(strings.ReplaceAll(opt.Label, "\x00", ""), protocol.MaxPiApprovalQuestionTextBytes),
				Description: truncateText(strings.ReplaceAll(opt.Description, "\x00", ""), protocol.MaxPiApprovalQuestionTextBytes),
			})
		}
		if pq.Validate() == nil {
			questions = append(questions, pq)
		}
		if len(questions) >= protocol.MaxPiApprovalQuestions {
			break
		}
	}
	if len(questions) == 0 {
		return codexrpc.ToolRequestUserInputResponse{Answers: map[string]codexrpc.ToolRequestUserInputAnswer{}}, nil
	}
	approval := protocol.PiApproval{
		ID:        newApprovalID(),
		SessionID: req.ThreadID,
		Backend:   protocol.BackendCodex,
		Tool:      protocol.PiApprovalToolQuestion,
		Questions: questions,
		CreatedAt: agyTimestamp(),
	}
	if err := approval.Validate(); err != nil {
		return nil, &codexrpc.RPCError{Code: -32602, Message: err.Error()}
	}

	pending := &codexPendingApproval{
		approval: approval,
		outcome:  make(chan codexApprovalResolution, 1),
		session:  req.ThreadID,
	}
	sessionCwd := ""
	r.mu.Lock()
	if r.stopped || r.deleted[req.ThreadID] {
		r.mu.Unlock()
		return codexrpc.ToolRequestUserInputResponse{Answers: map[string]codexrpc.ToolRequestUserInputAnswer{}}, nil
	}
	r.approvals[approval.ID] = pending
	if s := r.sessions[req.ThreadID]; s != nil {
		sessionCwd = s.Cwd
		r.bumpLocked(s)
	}
	r.mu.Unlock()

	r.emitApprovals(req.ThreadID)
	if r.piNotify != nil {
		r.piNotify.EmitApprovalPending(sessionCwd, req.ThreadID, approval.ID)
	}

	select {
	case res := <-pending.outcome:
		r.emitApprovals(req.ThreadID)
		answers := map[string]codexrpc.ToolRequestUserInputAnswer{}
		if !res.canceled && res.decision != protocol.PiApprovalDecisionReject {
			for qid, vals := range res.answers {
				answers[qid] = codexrpc.ToolRequestUserInputAnswer{Answers: vals}
			}
			// 兼容旧客户端或单题直接通过 note 回复。
			if len(answers) == 0 && strings.TrimSpace(res.note) != "" && len(questions) == 1 {
				answers[questions[0].ID] = codexrpc.ToolRequestUserInputAnswer{Answers: []string{strings.TrimSpace(res.note)}}
			}
		}
		return codexrpc.ToolRequestUserInputResponse{Answers: answers}, nil
	case <-time.After(codexApprovalLimit):
		r.mu.Lock()
		delete(r.approvals, approval.ID)
		r.mu.Unlock()
		r.emitApprovals(req.ThreadID)
		return codexrpc.ToolRequestUserInputResponse{Answers: map[string]codexrpc.ToolRequestUserInputAnswer{}}, nil
	}
}

// awaitToolApproval 先交给共享 LLM 审查器自动判断；需要人工时推送到收件箱并记录审计。
func (r *CodexRuntime) awaitToolApproval(sessionID string, approval protocol.PiApproval) codexApprovalResolution {
	sessionCwd := ""
	transcript := ""
	r.mu.Lock()
	if r.stopped || r.deleted[sessionID] {
		r.mu.Unlock()
		return codexApprovalResolution{canceled: true}
	}
	if s := r.sessions[sessionID]; s != nil {
		sessionCwd = s.Cwd
		transcript = codexRecentTranscriptLocked(s)
	}
	reviewer := r.reviewer
	r.mu.Unlock()

	if err := approval.Validate(); err != nil {
		return codexApprovalResolution{decision: protocol.PiApprovalDecisionReject}
	}

	auditCwd := ""
	if sessionCwd != "" {
		if canonical, ok := r.canonicalCwd(sessionCwd); ok {
			auditCwd = canonical
		}
	}
	var auditStore *PiApprovalStore
	auditID := ""
	if reviewer != nil && r.config.DeviceID != "" && auditCwd != "" {
		if store, err := reviewer.ApprovalStore(); err == nil && store != nil {
			candidateID := newCodexAuditID()
			audit := protocol.PiApprovalHistoryItem{
				ID:          candidateID,
				SessionID:   sessionID,
				Tool:        approval.Tool,
				Path:        approval.Path,
				Command:     approval.Command,
				Status:      protocol.PiApprovalStatusPending,
				RequestedAt: time.Now().UTC().Format(time.RFC3339Nano),
			}
			if recordErr := store.RecordHistory(r.config.DeviceID, sessionID, auditCwd, audit); recordErr == nil {
				auditStore = store
				auditID = candidateID
			}
		}
	}

	if reviewer != nil {
		reviewKey := approval.ID
		reviewCtx, reviewCancel, ok := r.registerReview(sessionID, reviewKey)
		if !ok {
			r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusCanceled, "tool_canceled")
			return codexApprovalResolution{canceled: true}
		}
		reviewCwd := auditCwd
		if reviewCwd == "" {
			reviewCwd = sessionCwd
		}
		if reviewCwd == "" {
			reviewCwd = agyWorkDir(r.workspace)
		}
		review := reviewer.ReviewExternalApproval(reviewCtx, agyApprovalReviewRequest{
			SessionID:  sessionID,
			CWD:        reviewCwd,
			Tool:       approval.Tool,
			Path:       approval.Path,
			Command:    approval.Command,
			Transcript: transcript,
		})
		r.unregisterReview(sessionID, reviewKey)
		reviewCanceled := reviewCtx.Err() != nil
		reviewCancel()
		if reviewCanceled {
			r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusCanceled, "tool_canceled")
			return codexApprovalResolution{canceled: true}
		}
		if review.Enabled {
			now := time.Now().UTC()
			if auditStore != nil && auditID != "" {
				_ = auditStore.RecordReview(r.config.DeviceID, auditID, review.Outcome, review.ProviderID, review.ModelID, review.Policy, review.Reason, review.DurationMs, now)
			}
			switch review.Outcome {
			case protocol.PiApprovalReviewAllow:
				r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusSucceeded, "")
				return codexApprovalResolution{decision: protocol.PiApprovalDecisionOnce}
			case protocol.PiApprovalReviewEscalate:
				approval.ReviewerFeedback = truncateText(strings.ReplaceAll(review.Reason, "\x00", ""), protocol.MaxPiApprovalFeedbackBytes)
			}
		}
	}

	pending := &codexPendingApproval{
		approval: approval,
		outcome:  make(chan codexApprovalResolution, 1),
		session:  sessionID,
	}
	r.mu.Lock()
	if r.stopped || r.deleted[sessionID] {
		r.mu.Unlock()
		r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusCanceled, "tool_canceled")
		return codexApprovalResolution{canceled: true}
	}
	r.approvals[approval.ID] = pending
	if s := r.sessions[sessionID]; s != nil {
		r.bumpLocked(s)
	}
	r.mu.Unlock()
	r.emitApprovals(sessionID)
	if r.piNotify != nil {
		r.piNotify.EmitApprovalPending(sessionCwd, sessionID, approval.ID)
	}

	select {
	case res := <-pending.outcome:
		if auditStore != nil && auditID != "" {
			now := time.Now().UTC()
			switch {
			case res.canceled:
				r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusCanceled, "tool_canceled")
			case res.decision == protocol.PiApprovalDecisionReject:
				_ = auditStore.DecideHistory(r.config.DeviceID, auditID, protocol.PiApprovalDecisionReject, protocol.PiApprovalSourceUser, now)
			case res.decision == protocol.PiApprovalDecisionSession:
				_ = auditStore.DecideHistory(r.config.DeviceID, auditID, protocol.PiApprovalDecisionSession, protocol.PiApprovalSourceUser, now)
				r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusSucceeded, "")
			default:
				_ = auditStore.DecideHistory(r.config.DeviceID, auditID, protocol.PiApprovalDecisionOnce, protocol.PiApprovalSourceUser, now)
				r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusSucceeded, "")
			}
		}
		r.emitApprovals(sessionID)
		return res
	case <-time.After(codexApprovalLimit):
		r.mu.Lock()
		delete(r.approvals, approval.ID)
		r.mu.Unlock()
		r.completeCodexAudit(auditStore, auditID, protocol.PiApprovalStatusExpired, "approval_expired")
		r.emitApprovals(sessionID)
		return codexApprovalResolution{canceled: true}
	}
}

func (r *CodexRuntime) registerReview(sessionID, key string) (context.Context, context.CancelFunc, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped || r.deleted[sessionID] {
		return nil, nil, false
	}
	ctx, cancel := context.WithCancel(context.Background())
	if r.reviewCancels[sessionID] == nil {
		r.reviewCancels[sessionID] = map[string]context.CancelFunc{}
	}
	r.reviewCancels[sessionID][key] = cancel
	return ctx, cancel, true
}

func (r *CodexRuntime) unregisterReview(sessionID, key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if byKey := r.reviewCancels[sessionID]; byKey != nil {
		delete(byKey, key)
		if len(byKey) == 0 {
			delete(r.reviewCancels, sessionID)
		}
	}
}

func (r *CodexRuntime) cancelSessionReviewsLocked(sessionID string) {
	byKey := r.reviewCancels[sessionID]
	for _, cancel := range byKey {
		cancel()
	}
	delete(r.reviewCancels, sessionID)
}

func (r *CodexRuntime) cancelAllReviewsLocked() {
	for sessionID, byKey := range r.reviewCancels {
		for _, cancel := range byKey {
			cancel()
		}
		delete(r.reviewCancels, sessionID)
	}
}

func (r *CodexRuntime) completeCodexAudit(store *PiApprovalStore, auditID, status, errorCode string) {
	if store == nil || auditID == "" || r.config.DeviceID == "" {
		return
	}
	_ = store.CompleteHistory(r.config.DeviceID, auditID, status, errorCode, time.Now().UTC())
}

func (r *CodexRuntime) cancelApprovals(sessionID string) {
	if sessionID == "" {
		return
	}
	changed := false
	r.mu.Lock()
	r.cancelSessionReviewsLocked(sessionID)
	for approvalID, pending := range r.approvals {
		if pending.session != sessionID {
			continue
		}
		delete(r.approvals, approvalID)
		select {
		case pending.outcome <- codexApprovalResolution{canceled: true}:
		default:
		}
		changed = true
	}
	r.mu.Unlock()
	if changed {
		r.emitApprovals(sessionID)
	}
}

func (r *CodexRuntime) emitApprovals(sessionID string) {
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
	event := protocol.PiApprovalEvent{
		Type: protocol.PiApprovalEventReplaced, SessionID: sessionID, Cwd: cwd,
		Epoch: epoch, Sequence: sequence, Approvals: approvals,
	}
	if err := event.Validate(); err != nil {
		r.logger.Debug("codex approval event rejected", zap.Error(err))
		return
	}
	body, err := json.Marshal(event)
	if err != nil {
		return
	}
	r.broadcast(protocol.Envelope{Event: "pi-approval", ProjectPath: cwd, Body: body})
}

func (r *CodexRuntime) emitSessionIndex() {
	r.mu.Lock()
	if r.state != CodexStateReady && r.indexEpoch == "" {
		r.mu.Unlock()
		return
	}
	r.indexSeq++
	epoch := r.indexEpoch
	sequence := r.indexSeq
	refs := make([]protocol.PiSessionStatusIndexRef, 0, len(r.sessions))
	for _, session := range r.sessions {
		if r.deleted[session.ID] {
			continue
		}
		if _, ok := r.canonicalCwd(session.Cwd); !ok {
			continue
		}
		status := "idle"
		if session.Busy {
			status = "busy"
		}
		ref := protocol.PiSessionStatusIndexRef{
			SessionID: session.ID, Backend: protocol.BackendCodex, Cwd: session.Cwd,
			Status: status, Title: session.Title,
		}
		if ref.Validate() == nil {
			refs = append(refs, ref)
		}
	}
	r.mu.Unlock()
	event := protocol.PiSessionStatusIndexEvent{
		Type: protocol.PiSessionStatusIndexEventReplaced, Backend: protocol.BackendCodex,
		Epoch: epoch, Sequence: sequence, Refs: refs,
	}
	if err := event.Validate(); err != nil {
		r.logger.Debug("codex session index rejected", zap.Error(err))
		return
	}
	body, err := json.Marshal(event)
	if err != nil {
		return
	}
	r.broadcast(protocol.Envelope{Event: "pi-session-status-index", Body: body})
}

func (r *CodexRuntime) SubscribeEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	if request.Method != http.MethodGet || request.Path != "/event" || request.SubscriptionID == "" || request.Target != protocol.RouteTargetPi {
		return errors.New("invalid codex event subscription")
	}
	if r.Status().State != CodexStateReady {
		return errors.New("codex backend is not available")
	}
	token := r.registerSubscriber(request.SubscriptionID)
	go func() {
		defer r.unregisterSubscriber(request.SubscriptionID, token)
		r.emitSessionIndex()
		r.mu.Lock()
		subscriber := r.subscribers[request.SubscriptionID]
		r.mu.Unlock()
		if subscriber == nil || subscriber.token != token {
			return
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

func (r *CodexRuntime) registerSubscriber(id string) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.nextSub++
	r.subscribers[id] = &codexSubscriber{token: r.nextSub, events: make(chan protocol.Envelope, 64)}
	return r.nextSub
}

func (r *CodexRuntime) unregisterSubscriber(id string, token uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if subscriber := r.subscribers[id]; subscriber == nil || subscriber.token != token {
		return
	}
	delete(r.subscribers, id)
}

func (r *CodexRuntime) broadcast(envelope protocol.Envelope) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.broadcastLocked(envelope)
}

func (r *CodexRuntime) broadcastLocked(envelope protocol.Envelope) {
	for _, subscriber := range r.subscribers {
		select {
		case subscriber.events <- envelope:
		default:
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

func codexRecentTranscriptLocked(s *codexSession) string {
	if s == nil || len(s.Messages) == 0 {
		return ""
	}
	parts := make([]string, 0, agyReviewerMaxMessages)
	for i := len(s.Messages) - 1; i >= 0 && len(parts) < agyReviewerMaxMessages; i-- {
		msg := s.Messages[i]
		text := strings.TrimSpace(msg.Text)
		if text == "" {
			continue
		}
		parts = append(parts, msg.Role+": "+text)
	}
	for left, right := 0, len(parts)-1; left < right; left, right = left+1, right-1 {
		parts[left], parts[right] = parts[right], parts[left]
	}
	joined := strings.ReplaceAll(strings.Join(parts, "\n\n"), "\x00", "")
	return truncateText(joined, agyReviewerMaxTranscriptBytes)
}

func newCodexAuditID() string {
	buffer := make([]byte, 8)
	if _, err := rand.Read(buffer); err != nil {
		return "pitr_codex0000"
	}
	return "pitr_codex_" + hex.EncodeToString(buffer)
}

func codexSafeToolID(rawID, fallback string) string {
	id := rawID
	if id == "" {
		id = fallback
	}
	if safe := sanitizeToolID(id); safe != id || id == "" {
		sum := sha256.Sum256([]byte(id))
		return "tool_" + hex.EncodeToString(sum[:16])
	}
	return id
}

func codexToolStatus(status string, completed, isError bool) string {
	if isError {
		return "error"
	}
	switch status {
	case "completed":
		return "completed"
	case "failed", "declined":
		return "error"
	case "inProgress":
		if completed {
			return "completed"
		}
		return "running"
	default:
		if completed {
			return "completed"
		}
		return "running"
	}
}

func codexDisplayPath(path, cwd string) string {
	if path == "" {
		return ""
	}
	cleaned := filepath.Clean(path)
	if cwd != "" && filepath.IsAbs(cleaned) {
		if rel, err := filepath.Rel(cwd, cleaned); err == nil && !strings.HasPrefix(rel, "..") && rel != "." {
			return rel
		}
	}
	return cleaned
}

func extractCodexUserText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var parts []codexrpc.UserInput
	if err := json.Unmarshal(raw, &parts); err != nil {
		return ""
	}
	var texts []string
	imageCount := 0
	for _, p := range parts {
		switch p.Type {
		case "text":
			if strings.TrimSpace(p.Text) != "" {
				texts = append(texts, p.Text)
			}
		case "image", "localImage":
			imageCount++
		}
	}
	if len(texts) == 0 && imageCount > 0 {
		if imageCount == 1 {
			return "[image]"
		}
		return fmt.Sprintf("[%d images]", imageCount)
	}
	return strings.Join(texts, "\n")
}

func extractCodexReasoningText(item codexrpc.ThreadItem) string {
	if len(item.Summary) > 0 {
		return strings.Join(item.Summary, "\n")
	}
	if len(item.Content) > 0 {
		var lines []string
		if json.Unmarshal(item.Content, &lines) == nil && len(lines) > 0 {
			return strings.Join(lines, "\n")
		}
	}
	return item.Text
}

func renderCodexPlan(explanation string, steps []codexrpc.TurnPlanStep) string {
	var b strings.Builder
	b.WriteString("**Plan**\n\n")
	if strings.TrimSpace(explanation) != "" {
		b.WriteString(strings.TrimSpace(explanation))
		b.WriteString("\n\n")
	}
	for _, step := range steps {
		text := strings.TrimSpace(step.Step)
		if text == "" {
			continue
		}
		switch step.Status {
		case "completed":
			b.WriteString("- [x] ")
		case "inProgress", "in_progress":
			b.WriteString("- [ ] **→ ")
		default:
			b.WriteString("- [ ] ")
		}
		b.WriteString(text)
		if step.Status == "inProgress" || step.Status == "in_progress" {
			b.WriteString("**")
		}
		b.WriteString("\n")
	}
	return b.String()
}

func sanitizeTitle(value string) string {
	value = strings.ReplaceAll(value, "\x00", "")
	value = strings.ReplaceAll(value, "\r", " ")
	value = strings.ReplaceAll(value, "\n", " ")
	value = strings.ReplaceAll(value, "\t", " ")
	return strings.TrimSpace(value)
}

func cloneCodexMessages(src []protocol.PiChatMessage) []protocol.PiChatMessage {
	if len(src) == 0 {
		return nil
	}
	dst := make([]protocol.PiChatMessage, len(src))
	copy(dst, src)
	return dst
}
