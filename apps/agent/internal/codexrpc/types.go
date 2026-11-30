// Package codexrpc 实现 OpenAI Codex App Server 的 stdio JSON-RPC 客户端（ADR-0172）。
//
// 客户端管理一个常驻的 `codex app-server --stdio` 子进程，通过按行分隔的
// JSON-RPC 进行双向通信：服务端发起的审批与提问请求分发到独立 goroutine，
// 通知流式事件回调给调用方。
package codexrpc

import "encoding/json"

type ClientInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type InitializeParams struct {
	ClientInfo ClientInfo `json:"clientInfo"`
}

type InitializeResult struct {
	UserAgent      string `json:"userAgent,omitempty"`
	CodexHome      string `json:"codexHome,omitempty"`
	PlatformFamily string `json:"platformFamily,omitempty"`
	PlatformOs     string `json:"platformOs,omitempty"`
}

type AccountReadParams struct {
	RefreshToken bool `json:"refreshToken"`
}

type Account struct {
	Type     string `json:"type"`
	Email    string `json:"email,omitempty"`
	PlanType string `json:"planType,omitempty"`
}

type AccountReadResult struct {
	Account            *Account `json:"account"`
	RequiresOpenaiAuth bool     `json:"requiresOpenaiAuth"`
}

type ReasoningEffortOption struct {
	ReasoningEffort string `json:"reasoningEffort"`
	Description     string `json:"description,omitempty"`
}

type Model struct {
	ID                        string                  `json:"id"`
	Model                     string                  `json:"model,omitempty"`
	DisplayName               string                  `json:"displayName,omitempty"`
	Description               string                  `json:"description,omitempty"`
	Hidden                    bool                    `json:"hidden,omitempty"`
	IsDefault                 bool                    `json:"isDefault,omitempty"`
	DefaultReasoningEffort    string                  `json:"defaultReasoningEffort,omitempty"`
	SupportedReasoningEfforts []ReasoningEffortOption `json:"supportedReasoningEfforts,omitempty"`
}

type ModelListParams struct {
	Cursor        *string `json:"cursor,omitempty"`
	Limit         *int    `json:"limit,omitempty"`
	IncludeHidden *bool   `json:"includeHidden,omitempty"`
}

type ModelListResult struct {
	Data       []Model `json:"data"`
	NextCursor *string `json:"nextCursor,omitempty"`
}

type Skill struct {
	Name             string `json:"name"`
	Description      string `json:"description,omitempty"`
	ShortDescription string `json:"shortDescription,omitempty"`
	Enabled          bool   `json:"enabled"`
}

type SkillsListEntry struct {
	Cwd    string  `json:"cwd"`
	Skills []Skill `json:"skills"`
}

type SkillsListParams struct {
	Cwds []string `json:"cwds,omitempty"`
}

type SkillsListResult struct {
	Data []SkillsListEntry `json:"data"`
}

type ThreadStatus struct {
	Type        string   `json:"type"`
	ActiveFlags []string `json:"activeFlags,omitempty"`
}

type Thread struct {
	ID              string       `json:"id"`
	SessionID       string       `json:"sessionId,omitempty"`
	Cwd             string       `json:"cwd,omitempty"`
	Name            string       `json:"name,omitempty"`
	Preview         string       `json:"preview,omitempty"`
	Ephemeral       bool         `json:"ephemeral,omitempty"`
	Model           string       `json:"model,omitempty"`
	ModelProvider   string       `json:"modelProvider,omitempty"`
	ReasoningEffort string       `json:"reasoningEffort,omitempty"`
	CreatedAt       int64        `json:"createdAt,omitempty"`
	UpdatedAt       int64        `json:"updatedAt,omitempty"`
	Status          ThreadStatus `json:"status,omitempty"`
	Turns           []Turn       `json:"turns,omitempty"`
}

type ThreadListParams struct {
	Archived *bool   `json:"archived,omitempty"`
	Cursor   *string `json:"cursor,omitempty"`
	Cwd      *string `json:"cwd,omitempty"`
	Limit    *int    `json:"limit,omitempty"`
}

type ThreadListResult struct {
	Data       []Thread `json:"data"`
	NextCursor *string  `json:"nextCursor,omitempty"`
}

type ThreadStartParams struct {
	ModelProvider     string         `json:"modelProvider,omitempty"`
	BaseInstructions  string         `json:"baseInstructions,omitempty"`
	Ephemeral         bool           `json:"ephemeral,omitempty"`
	Config            map[string]any `json:"config,omitempty"`
	Cwd               string         `json:"cwd,omitempty"`
	Model             string         `json:"model,omitempty"`
	ApprovalPolicy    string         `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer string         `json:"approvalsReviewer,omitempty"`
	Sandbox           string         `json:"sandbox,omitempty"`
}

type ThreadStartResult struct {
	Thread          Thread `json:"thread"`
	Model           string `json:"model,omitempty"`
	ModelProvider   string `json:"modelProvider,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	Cwd             string `json:"cwd,omitempty"`
}

type ThreadResumeParams struct {
	ThreadID          string `json:"threadId"`
	Cwd               string `json:"cwd,omitempty"`
	Model             string `json:"model,omitempty"`
	ApprovalPolicy    string `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer string `json:"approvalsReviewer,omitempty"`
	Sandbox           string `json:"sandbox,omitempty"`
	ExcludeTurns      bool   `json:"excludeTurns,omitempty"`
}

type ThreadResumeResult struct {
	Thread          Thread `json:"thread"`
	Model           string `json:"model,omitempty"`
	ModelProvider   string `json:"modelProvider,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	Cwd             string `json:"cwd,omitempty"`
}

type ThreadReadParams struct {
	ThreadID     string `json:"threadId"`
	IncludeTurns bool   `json:"includeTurns"`
}

type ThreadReadResult struct {
	Thread Thread `json:"thread"`
}

type ThreadForkParams struct {
	ThreadID          string  `json:"threadId"`
	LastTurnID        *string `json:"lastTurnId,omitempty"`
	Cwd               string  `json:"cwd,omitempty"`
	Model             string  `json:"model,omitempty"`
	ApprovalPolicy    string  `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer string  `json:"approvalsReviewer,omitempty"`
	Sandbox           string  `json:"sandbox,omitempty"`
}

type ThreadForkResult struct {
	Thread          Thread `json:"thread"`
	Model           string `json:"model,omitempty"`
	ModelProvider   string `json:"modelProvider,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	Cwd             string `json:"cwd,omitempty"`
}

type ThreadIDParams struct {
	ThreadID string `json:"threadId"`
}

type ThreadNameSetParams struct {
	ThreadID string `json:"threadId"`
	Name     string `json:"name"`
}

type UserInput struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
	Path string `json:"path,omitempty"`
	URL  string `json:"url,omitempty"`
}

type TurnStartParams struct {
	ThreadID          string      `json:"threadId"`
	Input             []UserInput `json:"input"`
	Cwd               string      `json:"cwd,omitempty"`
	Model             string      `json:"model,omitempty"`
	Effort            string      `json:"effort,omitempty"`
	ApprovalPolicy    string      `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer string      `json:"approvalsReviewer,omitempty"`
}

type TurnStartResult struct {
	Turn Turn `json:"turn"`
}

type TurnInterruptParams struct {
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
}

type TurnError struct {
	Message           string `json:"message"`
	AdditionalDetails string `json:"additionalDetails,omitempty"`
}

type Turn struct {
	ID          string       `json:"id"`
	Status      string       `json:"status,omitempty"`
	Error       *TurnError   `json:"error,omitempty"`
	StartedAt   int64        `json:"startedAt,omitempty"`
	CompletedAt int64        `json:"completedAt,omitempty"`
	Items       []ThreadItem `json:"items,omitempty"`
}

type FileUpdateChange struct {
	Path string          `json:"path"`
	Diff string          `json:"diff,omitempty"`
	Kind json.RawMessage `json:"kind,omitempty"`
}

type ThreadItem struct {
	Type             string             `json:"type"`
	ID               string             `json:"id,omitempty"`
	Text             string             `json:"text,omitempty"`
	Content          json.RawMessage    `json:"content,omitempty"`
	Summary          []string           `json:"summary,omitempty"`
	Command          string             `json:"command,omitempty"`
	Cwd              string             `json:"cwd,omitempty"`
	AggregatedOutput string             `json:"aggregatedOutput,omitempty"`
	ExitCode         *int               `json:"exitCode,omitempty"`
	Status           string             `json:"status,omitempty"`
	Changes          []FileUpdateChange `json:"changes,omitempty"`
	Server           string             `json:"server,omitempty"`
	Tool             string             `json:"tool,omitempty"`
	Arguments        json.RawMessage    `json:"arguments,omitempty"`
	Result           json.RawMessage    `json:"result,omitempty"`
	Error            json.RawMessage    `json:"error,omitempty"`
	Query            string             `json:"query,omitempty"`
	Path             string             `json:"path,omitempty"`
	Prompt           string             `json:"prompt,omitempty"`
	AgentPath        string             `json:"agentPath,omitempty"`
	Kind             string             `json:"kind,omitempty"`
	StartedAtMs      int64              `json:"startedAtMs,omitempty"`
	CompletedAtMs    int64              `json:"completedAtMs,omitempty"`
}

// 通知载荷结构体。

type ItemNotification struct {
	ThreadID string     `json:"threadId"`
	TurnID   string     `json:"turnId"`
	Item     ThreadItem `json:"item"`
}

type DeltaNotification struct {
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
	ItemID   string `json:"itemId"`
	Delta    string `json:"delta"`
}

type TurnNotification struct {
	ThreadID string `json:"threadId"`
	Turn     Turn   `json:"turn"`
}

type TurnPlanStep struct {
	Step   string `json:"step"`
	Status string `json:"status"`
}

type TurnPlanNotification struct {
	ThreadID    string         `json:"threadId"`
	TurnID      string         `json:"turnId"`
	Explanation string         `json:"explanation,omitempty"`
	Plan        []TurnPlanStep `json:"plan"`
}

type TokenUsageBreakdown struct {
	TotalTokens  int64 `json:"totalTokens"`
	InputTokens  int64 `json:"inputTokens"`
	OutputTokens int64 `json:"outputTokens"`
}

type ThreadTokenUsage struct {
	Last               TokenUsageBreakdown `json:"last"`
	Total              TokenUsageBreakdown `json:"total"`
	ModelContextWindow *int64              `json:"modelContextWindow,omitempty"`
}

type TokenUsageNotification struct {
	ThreadID   string           `json:"threadId"`
	TurnID     string           `json:"turnId"`
	TokenUsage ThreadTokenUsage `json:"tokenUsage"`
}

type ThreadNameUpdatedNotification struct {
	ThreadID   string `json:"threadId"`
	ThreadName string `json:"threadName,omitempty"`
}

type ThreadStatusChangedNotification struct {
	ThreadID string       `json:"threadId"`
	Status   ThreadStatus `json:"status"`
}

type ThreadIDNotification struct {
	ThreadID string `json:"threadId"`
}

// 服务端审批与提问请求载荷。

type CommandExecutionApprovalParams struct {
	ThreadID   string `json:"threadId"`
	TurnID     string `json:"turnId"`
	ItemID     string `json:"itemId"`
	ApprovalID string `json:"approvalId,omitempty"`
	Command    string `json:"command,omitempty"`
	Cwd        string `json:"cwd,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

type CommandExecutionApprovalResponse struct {
	Decision string `json:"decision"`
}

type FileChangeApprovalParams struct {
	ThreadID  string `json:"threadId"`
	TurnID    string `json:"turnId"`
	ItemID    string `json:"itemId"`
	GrantRoot string `json:"grantRoot,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

type FileChangeApprovalResponse struct {
	Decision string `json:"decision"`
}

type PermissionsApprovalParams struct {
	ThreadID    string          `json:"threadId"`
	TurnID      string          `json:"turnId"`
	ItemID      string          `json:"itemId"`
	Cwd         string          `json:"cwd,omitempty"`
	Reason      string          `json:"reason,omitempty"`
	Permissions json.RawMessage `json:"permissions,omitempty"`
}

type PermissionsApprovalResponse struct {
	Permissions json.RawMessage `json:"permissions"`
	Scope       string          `json:"scope,omitempty"`
}

type ToolRequestUserInputOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type ToolRequestUserInputQuestion struct {
	ID       string                       `json:"id"`
	Header   string                       `json:"header,omitempty"`
	Question string                       `json:"question"`
	Options  []ToolRequestUserInputOption `json:"options,omitempty"`
	IsOther  bool                         `json:"isOther,omitempty"`
	IsSecret bool                         `json:"isSecret,omitempty"`
}

type ToolRequestUserInputParams struct {
	ThreadID   string                         `json:"threadId"`
	TurnID     string                         `json:"turnId"`
	ItemID     string                         `json:"itemId"`
	IsBlocking bool                           `json:"isBlocking"`
	Questions  []ToolRequestUserInputQuestion `json:"questions"`
}

type ToolRequestUserInputAnswer struct {
	Answers []string `json:"answers"`
}

type ToolRequestUserInputResponse struct {
	Answers map[string]ToolRequestUserInputAnswer `json:"answers"`
}
