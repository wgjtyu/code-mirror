package acp

import (
	"context"
	"encoding/json"
)

// AgentInfo identifies the ACP server.
type AgentInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// PromptCapabilities describes the content types the agent accepts.
type PromptCapabilities struct {
	Image           bool `json:"image"`
	Audio           bool `json:"audio"`
	EmbeddedContext bool `json:"embeddedContext"`
}

// SessionCapabilities lists the optional session methods the agent supports.
type SessionCapabilities struct {
	Resume         json.RawMessage `json:"resume,omitempty"`
	Close          json.RawMessage `json:"close,omitempty"`
	Load           json.RawMessage `json:"load,omitempty"`
	List           json.RawMessage `json:"list,omitempty"`
	AdditionalDirs json.RawMessage `json:"additionalDirectories,omitempty"`
}

// Capabilities mirrors the agentCapabilities object from initialize.
type Capabilities struct {
	LoadSession bool                `json:"loadSession"`
	Prompt      PromptCapabilities  `json:"promptCapabilities"`
	Session     SessionCapabilities `json:"sessionCapabilities"`
}

// AuthMethod is one sign-in option advertised by the agent.
type AuthMethod struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// InitializeResult is the initialize response payload.
type InitializeResult struct {
	ProtocolVersion   int          `json:"protocolVersion"`
	AgentInfo         AgentInfo    `json:"agentInfo"`
	AgentCapabilities Capabilities `json:"agentCapabilities"`
	AuthMethods       []AuthMethod `json:"authMethods"`
}

// ModelInfo is one selectable model.
type ModelInfo struct {
	ModelID string `json:"modelId"`
	Name    string `json:"name"`
}

// SessionModelState is the model picker state.
type SessionModelState struct {
	CurrentModelID  string      `json:"currentModelId"`
	AvailableModels []ModelInfo `json:"availableModels"`
}

// SessionMode is one execution mode (default, accept-edits, auto, plan).
type SessionMode struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// SessionModeState is the mode picker state.
type SessionModeState struct {
	CurrentModeID  string        `json:"currentModeId"`
	AvailableModes []SessionMode `json:"availableModes"`
}

// ConfigOption is a generic session configuration selector. Antigravity exposes
// model, thought_level and mode through this structure.
type ConfigOption struct {
	ID           string              `json:"id"`
	Name         string              `json:"name"`
	Category     string              `json:"category"`
	Type         string              `json:"type"`
	CurrentValue string              `json:"currentValue"`
	Options      []ConfigOptionValue `json:"options"`
}

// ConfigOptionValue is one value of a ConfigOption.
type ConfigOptionValue struct {
	Value string `json:"value"`
	Name  string `json:"name"`
}

// NewSessionResult is the session/new response payload.
type NewSessionResult struct {
	SessionID     string             `json:"sessionId"`
	Models        *SessionModelState `json:"models,omitempty"`
	Modes         *SessionModeState  `json:"modes,omitempty"`
	ConfigOptions []ConfigOption     `json:"configOptions,omitempty"`
}

// SessionSummary is one entry of session/list.
type SessionSummary struct {
	SessionID string `json:"sessionId"`
	Cwd       string `json:"cwd"`
	Title     string `json:"title"`
	UpdatedAt string `json:"updatedAt"`
}

// ListSessionsResult is the session/list response payload.
type ListSessionsResult struct {
	Sessions []SessionSummary `json:"sessions"`
}

// Usage is the token accounting returned by session/prompt.
type Usage struct {
	InputTokens       int64 `json:"inputTokens"`
	OutputTokens      int64 `json:"outputTokens"`
	ThoughtTokens     int64 `json:"thoughtTokens"`
	CachedReadTokens  int64 `json:"cachedReadTokens"`
	CachedWriteTokens int64 `json:"cachedWriteTokens"`
	TotalTokens       int64 `json:"totalTokens"`
}

// PromptResult is the session/prompt response payload.
type PromptResult struct {
	StopReason string `json:"stopReason"`
	Usage      *Usage `json:"usage,omitempty"`
}

// ContentBlock is one prompt or update content block.
type ContentBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MIMEType string `json:"mimeType,omitempty"`
	URI      string `json:"uri,omitempty"`
}

// ToolLocation is a file touched by a tool call.
type ToolLocation struct {
	Path string `json:"path"`
}

// ToolCall is a tool invocation reported by session/update.
type ToolCall struct {
	ToolCallID string          `json:"toolCallId"`
	Name       string          `json:"name,omitempty"`
	Title      string          `json:"title"`
	Kind       string          `json:"kind"`
	Status     string          `json:"status"`
	Content    json.RawMessage `json:"content,omitempty"`
	Locations  []ToolLocation  `json:"locations,omitempty"`
	RawInput   json.RawMessage `json:"rawInput,omitempty"`
	RawOutput  json.RawMessage `json:"rawOutput,omitempty"`
}

// PlanEntry is one task in an agent plan.
type PlanEntry struct {
	Content  string `json:"content"`
	Priority string `json:"priority,omitempty"`
	Status   string `json:"status,omitempty"`
}

// AvailableCommand is one slash command exposed by the agent.
type AvailableCommand struct {
	Name        string `json:"name"`
	Description string `json:"description"`
}

// Update is one session/update notification payload.
type Update struct {
	SessionUpdate string             `json:"sessionUpdate"`
	Content       *ContentBlock      `json:"content,omitempty"`
	ToolCall      *ToolCall          `json:"toolCall,omitempty"`
	ToolCallID    string             `json:"toolCallId,omitempty"`
	Title         string             `json:"title,omitempty"`
	Used          int64              `json:"used,omitempty"`
	Size          int64              `json:"size,omitempty"`
	Entries       []PlanEntry        `json:"entries,omitempty"`
	Commands      []AvailableCommand `json:"availableCommands,omitempty"`
	Raw           json.RawMessage    `json:"-"`
}

// UnmarshalJSON 按通知类型解释 content：消息块是对象，工具结果则是数组。
func (u *Update) UnmarshalJSON(data []byte) error {
	type plain Update
	var wire struct {
		plain
		Content json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	*u = Update(wire.plain)
	switch u.SessionUpdate {
	case "tool_call", "tool_call_update":
		if u.ToolCall == nil {
			var call ToolCall
			if err := json.Unmarshal(data, &call); err != nil {
				return err
			}
			u.ToolCall = &call
		}
	case "user_message_chunk", "agent_message_chunk", "agent_thought_chunk":
		if len(wire.Content) != 0 {
			return json.Unmarshal(wire.Content, &u.Content)
		}
	}
	return nil
}

// PermissionOption is one choice in a permission prompt.
type PermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

// PermissionRequest is the session/request_permission request payload.
type PermissionRequest struct {
	SessionID string             `json:"sessionId"`
	ToolCall  *ToolCall          `json:"toolCall"`
	Options   []PermissionOption `json:"options"`
}

// PermissionOutcome is the client's answer to a permission request.
type PermissionOutcome struct {
	Outcome  string `json:"outcome"`
	OptionID string `json:"optionId,omitempty"`
}

// PermissionResponse is the session/request_permission response payload.
type PermissionResponse struct {
	Outcome PermissionOutcome `json:"outcome"`
}

// Initialize performs the ACP handshake.
func (c *Client) Initialize(ctx context.Context) (*InitializeResult, error) {
	result, err := c.Call(ctx, "initialize", map[string]any{
		"protocolVersion": ProtocolVersion,
		"clientCapabilities": map[string]any{
			// Go 侧不实现编辑器文件系统与终端方法；工具由 agy 自行执行（ADR-0165）。
			"fs":       map[string]any{"readTextFile": false, "writeTextFile": false},
			"terminal": false,
		},
	})
	if err != nil {
		return nil, err
	}
	var payload InitializeResult
	if err := json.Unmarshal(result, &payload); err != nil {
		return nil, err
	}
	return &payload, nil
}

// NewSession creates a session rooted at cwd.
func (c *Client) NewSession(ctx context.Context, cwd string, additionalDirs []string, systemPromptAppend string) (*NewSessionResult, error) {
	params := map[string]any{"cwd": cwd, "mcpServers": []any{}}
	if len(additionalDirs) > 0 {
		params["additionalDirectories"] = additionalDirs
	}
	if systemPromptAppend != "" {
		params["_meta"] = map[string]any{
			"antigravity": map[string]any{
				"systemPrompt": map[string]any{"append": systemPromptAppend},
			},
		}
	}
	result, err := c.Call(ctx, "session/new", params)
	if err != nil {
		return nil, err
	}
	var payload NewSessionResult
	if err := json.Unmarshal(result, &payload); err != nil {
		return nil, err
	}
	return &payload, nil
}

// LoadSession loads a session and asks the agent to replay its history.
func (c *Client) LoadSession(ctx context.Context, sessionID, cwd string) (*NewSessionResult, error) {
	result, err := c.Call(ctx, "session/load", map[string]any{"sessionId": sessionID, "cwd": cwd, "mcpServers": []any{}})
	if err != nil {
		return nil, err
	}
	var payload NewSessionResult
	if err := json.Unmarshal(result, &payload); err != nil {
		return nil, err
	}
	return &payload, nil
}

// ListSessions returns every conversation cached by the agent.
func (c *Client) ListSessions(ctx context.Context) ([]SessionSummary, error) {
	result, err := c.Call(ctx, "session/list", map[string]any{})
	if err != nil {
		return nil, err
	}
	var payload ListSessionsResult
	if err := json.Unmarshal(result, &payload); err != nil {
		return nil, err
	}
	return payload.Sessions, nil
}

// CloseSession releases one session in the agent.
func (c *Client) CloseSession(ctx context.Context, sessionID string) error {
	_, err := c.Call(ctx, "session/close", map[string]any{"sessionId": sessionID})
	return err
}

// Prompt runs one turn. Streaming output arrives through OnNotification.
func (c *Client) Prompt(ctx context.Context, sessionID string, content []ContentBlock) (*PromptResult, error) {
	result, err := c.Call(ctx, "session/prompt", map[string]any{"sessionId": sessionID, "prompt": content})
	if err != nil {
		return nil, err
	}
	var payload PromptResult
	if err := json.Unmarshal(result, &payload); err != nil {
		return nil, err
	}
	return &payload, nil
}

// Cancel asks the agent to stop the running turn.
func (c *Client) Cancel(ctx context.Context, sessionID string) error {
	return c.Notify("session/cancel", map[string]any{"sessionId": sessionID})
}

// SetModel switches the model for one session.
func (c *Client) SetModel(ctx context.Context, sessionID, modelID string) error {
	_, err := c.Call(ctx, "session/set_model", map[string]any{"sessionId": sessionID, "modelId": modelID})
	return err
}

// SetMode switches the execution mode for one session.
func (c *Client) SetMode(ctx context.Context, sessionID, modeID string) error {
	_, err := c.Call(ctx, "session/set_mode", map[string]any{"sessionId": sessionID, "modeId": modeID})
	return err
}

// Authenticate starts one of the advertised sign-in flows.
func (c *Client) Authenticate(ctx context.Context, methodID string) error {
	_, err := c.Call(ctx, "authenticate", map[string]any{"methodId": methodID})
	return err
}

// Logout clears the cached credentials.
func (c *Client) Logout(ctx context.Context) error {
	_, err := c.Call(ctx, "logout", map[string]any{})
	return err
}
