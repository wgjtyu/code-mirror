package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	PiOpProjectList           = "project.list"
	PiOpSessionList           = "session.list"
	PiOpSessionCreate         = "session.create"
	PiOpSessionGet            = "session.get"
	PiOpSessionClose          = "session.close"
	PiOpSessionDelete         = "session.delete"
	PiOpSessionFork           = "session.fork"
	PiOpSessionClone          = "session.clone"
	PiOpSessionNameRegenerate = "session.name.regenerate"
	PiOpChatHistory           = "chat.history"
	PiOpChatReplay            = "chat.replay"
	PiOpChatPrompt            = "chat.prompt"
	PiOpChatCancel            = "chat.cancel"
	PiOpChatCompact           = "chat.compact"
	PiOpModelList             = "model.list"
	PiOpModelSet              = "model.set"
	PiOpApprovalList          = "approval.list"
	PiOpApprovalRespond       = "approval.respond"
	PiOpApprovalClear         = "approval.clear"
	PiOpApprovalHistory       = "approval.history"
)

const (
	PiOpDiagnosticsCapabilities = "diagnostics.capabilities"
	PiOpDiagnosticsHealth       = "diagnostics.health"
)

const MaxPiTitleBytes = 256

const MaxPiNativeIDBytes = 256

// ValidPiSessionID reports whether id is a native Pi SDK session id. Pi
// session ids are also the public Cloud session ids (ADR-0131), so every wire
// boundary uses the SDK's own rule: at most MaxPiNativeIDBytes bytes, only
// ASCII letters, digits, '.', '-', and '_', and alphanumeric at both ends.
func ValidPiSessionID(id string) bool {
	if id == "" || len(id) > MaxPiNativeIDBytes {
		return false
	}
	for i := 0; i < len(id); i++ {
		b := id[i]
		alnum := (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
		if !alnum && b != '.' && b != '-' && b != '_' {
			return false
		}
		if (i == 0 || i == len(id)-1) && !alnum {
			return false
		}
	}
	return true
}

// Pi prompt text is bounded separately from prompt attachments. Credentials and
// arbitrary SDK options are not part of this wire contract. Attachments use the
// smaller allowlist and byte bounds in pi_prompt_attachments.go. Read-only tool
// records may appear in responses, but clients cannot submit tool calls.
const MaxPiPromptBytes = 32 << 10

const MaxPiHistoryMessages = 1000

// MaxPiChatMessageIDBytes bounds the opaque message id used as an incremental
// history anchor and as a dedupe key on the Web.
const MaxPiChatMessageIDBytes = 128

const (
	MaxPiToolCallsPerMessage = 32
	MaxPiToolIDBytes         = 128
	MaxPiToolInputBytes      = 16 << 10
	MaxPiToolOutputBytes     = 32 << 10
	MaxPiToolCommandBytes    = 4096
)

// MaxPiEventBytes bounds a complete replacement event. Pi events are ephemeral
// hints; clients repair from chat.history after a gap.
const MaxPiEventBytes = 256 << 10

const MaxPiMessageCount = 1 << 30

// MaxPiSessionSizeBytes bounds the reported Pi session file size. The value
// stays inside the JavaScript safe-integer range so Web clients can compare and
// format it without precision loss.
const MaxPiSessionSizeBytes int64 = (1 << 53) - 1

// Context usage figures are token counts. The bounds are generous so a valid
// value never fails validation while absurd values still get rejected.
const (
	MaxPiContextWindowTokens = 1 << 24
	MaxPiContextTokens       = 1 << 26
)

// 生成速度指标的单位是 tok/s。上限取得很宽松，合法值永远不会被拒，同时拒绝荒谬值。
const (
	MaxPiMessageOutputTokens    = 1 << 30
	MaxPiMessageTokensPerSecond = 1e6
)

// Pi 消息错误说明的字节上限。2 KiB 足以容纳 provider 报错，同时避免单条
// 聊天事件被超长错误文本撑大。
const MaxPiMessageErrorBytes = 2048

// Pi thinking 正文与聊天文本使用同一字节上限。thinking 只出现在助手消息，
// 由 sidecar 截断后进入严格解码的聊天记录。
const MaxPiThinkingBytes = 32 << 10

const (
	PiApprovalIDPrefix         = "pia_"
	MaxPiApprovalIDBytes       = 128
	MaxPiApprovalPathBytes     = 4096
	MaxPiApprovalCommandBytes  = 8192
	MaxPiApprovalFeedbackBytes = 1024
	// MaxPiApprovalNoteBytes 限制用户审批附言的字节数。附言会进入工具结果，
	// 因此需要和 reviewer feedback 一样保持有界。
	MaxPiApprovalNoteBytes     = 1024
	MaxPiApprovalSnapshotBytes = 2 << 20
	MaxPiApprovals             = 1000
	MaxPiApprovalIndexCWDBytes = 4096
	MaxPiApprovalIndexBytes    = 256 << 10
	MaxPiApprovalIndexEntries  = 1000
	MaxPiStatusIndexBytes      = 256 << 10
	MaxPiStatusIndexEntries    = 1000
	MaxPiSessionTitleBytes     = 512
	MaxPiApprovalHistoryItems  = 100
	MaxPiApprovalHistoryTotal  = 10000
	MaxPiApprovalErrorBytes    = 256
)

const (
	PiApprovalDecisionOnce    = "once"
	PiApprovalDecisionSession = "session"
	PiApprovalDecisionReject  = "reject"
)

const (
	PiApprovalToolRead  = "read"
	PiApprovalToolWrite = "write"
	PiApprovalToolEdit  = "edit"
	PiApprovalToolBash  = "bash"
	// PiApprovalToolQuestion 表示模型向用户发起结构化提问（如 Codex requestUserInput，ADR-0172）。
	PiApprovalToolQuestion = "question"
)

const (
	MaxPiApprovalQuestions          = 16
	MaxPiApprovalQuestionOptions    = 16
	MaxPiApprovalQuestionIDBytes    = 128
	MaxPiApprovalQuestionTextBytes  = 2048
	MaxPiApprovalAnswerBytes        = 2048
	MaxPiApprovalAnswersPerQuestion = 16
)

const (
	MaxPiModels          = 4096
	MaxPiProviderIDBytes = 128
	MaxPiModelIDBytes    = 512
	MaxPiModelNameBytes  = 256
	MaxPiModelTokenLimit = 1<<31 - 1
)

const (
	PiThinkingOff     = "off"
	PiThinkingMinimal = "minimal"
	PiThinkingLow     = "low"
	PiThinkingMedium  = "medium"
	PiThinkingHigh    = "high"
	PiThinkingXHigh   = "xhigh"
	PiThinkingMax     = "max"
)

// isDriveLetter reports whether b is an ASCII letter usable as a Windows drive
// letter. Kept to ASCII (not Unicode) to match Windows drive-letter rules and
// keep the wire validator host-OS-independent.
func isDriveLetter(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

// isCleanWirePath reports whether path is an absolute, clean path expressed in
// the canonical Agent->Cloud wire syntax, independent of the host OS path
// rules. It accepts POSIX absolute paths ("/work"), Windows drive paths
// ("C:\work" or "C:/work"), and UNC paths ("\\server\share\dir" or
// "//server/share/dir"). It rejects relative paths, dot/dot-dot segments,
// empty segments (consecutive separators), and trailing separators. UNC paths
// must name both a server and a share ("//server" alone is rejected).
//
// This is a wire-format validator only: it must not use filepath.IsAbs /
// filepath.Clean because those follow host semantics (on Linux, "C:\work" is
// relative). The Agent's real filesystem scope checks stay native and fail
// closed; this lets a Linux Cloud/protocol layer accept Windows paths emitted
// by a Windows Agent.
func isCleanWirePath(path string) bool {
	if path == "" {
		return false
	}
	// Classify the root and strip it, leaving the tail to segment-check.
	tail := path
	unc := false
	switch {
	case len(path) >= 2 && path[0] == '/' && path[1] == '/':
		// UNC with forward slashes: //server/share/...
		unc = true
		tail = path[2:]
	case len(path) >= 2 && path[0] == '\\' && path[1] == '\\':
		// UNC with backslashes: \\server\share\...
		unc = true
		tail = path[2:]
	case len(path) >= 1 && path[0] == '/':
		// POSIX absolute: /work/...
		tail = path[1:]
	case len(path) >= 3 && isDriveLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/'):
		// Windows drive: C:\work or C:/work
		tail = path[3:]
	default:
		return false
	}
	// A bare root ("/", "C:\", "\\server\share") has no usable path segments.
	if tail == "" {
		return false
	}
	// Split the tail on either separator and validate each segment.
	segs := 0
	start := 0
	for i := 0; i <= len(tail); i++ {
		if i == len(tail) || tail[i] == '/' || tail[i] == '\\' {
			seg := tail[start:i]
			if seg == "" || seg == "." || seg == ".." {
				return false
			}
			segs++
			start = i + 1
		}
	}
	// A UNC path must name both a server and a share.
	if unc && segs < 2 {
		return false
	}
	return true
}

// IsNativeFilesystemRoot reports whether an absolute, cleaned host path is a
// bare native filesystem root that must never be allowed as a configured
// workspace scope: the POSIX root ("/"), a Windows drive root ("C:\" or
// "C:/"), or a UNC share root ("\\server\share" or "//server/share"). It is
// host-appropriate: native drive/UNC roots only arise on Windows, while the
// POSIX root is universal. A path with any segment beyond the root is not a
// root. The input is expected to be the cleaned absolute path; UNC detection
// normalizes backslashes to forward slashes so it works regardless of which
// separator the host prefers.
// IsNativeFilesystemRoot reports whether an absolute, cleaned host path is a
// bare native filesystem root that must never be allowed as a configured
// workspace scope: the POSIX root ("/"), a Windows drive root ("C:\" or
// "C:/"), or a UNC share root ("\\server\share" or "//server/share"). It is
// host-appropriate: native drive/UNC roots only arise on Windows, while the
// POSIX root is universal. A path with any segment beyond the root is not a
// root. The input is expected to be the cleaned absolute path; UNC detection
// normalizes backslashes to forward slashes so it works regardless of which
// separator the host prefers.
func IsNativeFilesystemRoot(p string) bool {
	if p == "" {
		return false
	}
	if p == "/" {
		return true
	}
	// Windows drive root: "C:\" , "C:/" , or "C:".
	if len(p) >= 2 && isDriveLetter(p[0]) && p[1] == ':' {
		rest := p[2:]
		if rest == "" || rest == "\\" || rest == "/" {
			return true
		}
		return false
	}
	// UNC share root: normalize to forward slashes, then reject "//server" and
	// "//server/share" (with optional trailing separator) but allow deeper
	// paths like "//server/share/dir".
	norm := strings.ReplaceAll(p, "\\", "/")
	if strings.HasPrefix(norm, "//") {
		tail := strings.TrimPrefix(norm, "/")
		// Collapse any remaining leading slashes so we segment on exactly "//".
		tail = strings.TrimLeft(tail, "/")
		tail = strings.TrimRight(tail, "/")
		segs := strings.Split(tail, "/")
		if len(segs) <= 2 && len(segs) >= 1 && segs[0] != "" {
			return true
		}
	}
	return false
}

type PiProjectListResults struct {
	Projects []PiProject `json:"projects"`
}

type PiSessionListResults struct {
	Sessions        []PiSession `json:"sessions"`
	MissingBackends []string    `json:"missingBackends,omitempty"`
}

type PiSessionResult struct {
	Session PiSession `json:"session"`
}

// PiSessionForkResult 返回新分支会话和原用户消息文本。text 用于 Web 预填
// 输入框；它不会改变源会话。
type PiSessionForkResult struct {
	Session PiSession `json:"session"`
	Text    string    `json:"text"`
}

func (r PiSessionForkResult) Validate() error {
	if err := r.Session.Validate(); err != nil {
		return err
	}
	if len(r.Text) > MaxPiPromptBytes || strings.Contains(r.Text, "\x00") {
		return fmt.Errorf("invalid fork text")
	}
	return nil
}

type PiSessionCloseResult struct {
	Ok        bool   `json:"ok"`
	SessionID string `json:"sessionId"`
}

// PiChatMessageError 描述一次失败或截断的助手回复。reason 只允许 error 与
// length；message 是限长且已脱敏的说明文本，可以缺省。
type PiChatMessageError struct {
	Reason  string `json:"reason"`
	Message string `json:"message,omitempty"`
}

func (e PiChatMessageError) Validate() error {
	if e.Reason != "error" && e.Reason != "length" {
		return fmt.Errorf("invalid chat message error reason")
	}
	if len(e.Message) > MaxPiMessageErrorBytes || strings.Contains(e.Message, "\x00") || !utf8.ValidString(e.Message) {
		return fmt.Errorf("invalid chat message error")
	}
	return nil
}

type PiChatMessage struct {
	ID        string       `json:"id"`
	Role      string       `json:"role"`
	Text      string       `json:"text,omitempty"`
	Thinking  string       `json:"thinking,omitempty"`
	Tools     []PiToolCall `json:"tools,omitempty"`
	CreatedAt string       `json:"createdAt"`
	// 压缩消息可携带压缩前的上下文 token 数，可选。
	TokensBefore *int64 `json:"tokensBefore,omitempty"`
	// 助手消息可携带该次生成的输出 token 数与实测速度。两个字段都可选，
	// 旧版 sidecar 不提供时消息仍然合法，Web 端不展示速度。
	OutputTokens          *int64   `json:"outputTokens,omitempty"`
	OutputTokensPerSecond *float64 `json:"outputTokensPerSecond,omitempty"`
	// 失败或截断的助手回复可以携带错误元数据，可选。
	Error *PiChatMessageError `json:"error,omitempty"`
}

func (m PiChatMessage) Validate() error {
	if m.ID == "" || len(m.ID) > MaxPiChatMessageIDBytes || strings.ContainsAny(m.ID, "\x00\n\r\t /\\") {
		return fmt.Errorf("invalid chat message id")
	}
	if m.Role != "user" && m.Role != "assistant" && m.Role != "compaction" {
		return fmt.Errorf("invalid chat role")
	}
	if len(m.Text) > MaxPiPromptBytes || strings.Contains(m.Text, "\x00") {
		return fmt.Errorf("invalid chat text")
	}
	if len(m.Thinking) > MaxPiThinkingBytes || strings.Contains(m.Thinking, "\x00") || !utf8.ValidString(m.Thinking) {
		return fmt.Errorf("invalid chat thinking")
	}
	if m.Role != "assistant" && m.Thinking != "" {
		return fmt.Errorf("chat thinking requires an assistant message")
	}
	if m.Role == "user" && (m.Text == "" || len(m.Tools) != 0) {
		return fmt.Errorf("invalid user chat message")
	}
	if m.Role == "compaction" && (m.Text == "" || len(m.Tools) != 0 || m.Error != nil || m.OutputTokens != nil || m.OutputTokensPerSecond != nil || m.Thinking != "") {
		return fmt.Errorf("invalid compaction chat message")
	}
	if m.Role != "compaction" && m.TokensBefore != nil {
		return fmt.Errorf("chat message cannot carry compaction tokens")
	}
	if m.TokensBefore != nil && (*m.TokensBefore < 1 || *m.TokensBefore > MaxPiContextTokens) {
		return fmt.Errorf("invalid chat compaction tokens")
	}
	if m.Role == "user" && (m.OutputTokens != nil || m.OutputTokensPerSecond != nil) {
		return fmt.Errorf("user chat message cannot carry token metrics")
	}
	if m.Role == "user" && m.Error != nil {
		return fmt.Errorf("user chat message cannot carry error metadata")
	}
	if m.Error != nil {
		if err := m.Error.Validate(); err != nil {
			return err
		}
	}
	if m.OutputTokens != nil && (*m.OutputTokens < 0 || *m.OutputTokens > MaxPiMessageOutputTokens) {
		return fmt.Errorf("invalid chat output tokens")
	}
	if m.OutputTokensPerSecond != nil && (!(*m.OutputTokensPerSecond > 0) || *m.OutputTokensPerSecond > MaxPiMessageTokensPerSecond) {
		return fmt.Errorf("invalid chat output tokens per second")
	}
	if m.Role == "assistant" && m.Text == "" && m.Thinking == "" && len(m.Tools) == 0 && m.Error == nil {
		return fmt.Errorf("empty assistant chat message")
	}
	if len(m.Tools) > MaxPiToolCallsPerMessage {
		return fmt.Errorf("too many chat tools")
	}
	toolIDs := make(map[string]struct{}, len(m.Tools))
	for _, tool := range m.Tools {
		if err := tool.Validate(); err != nil {
			return err
		}
		if _, exists := toolIDs[tool.ID]; exists {
			return fmt.Errorf("duplicate chat tool id")
		}
		toolIDs[tool.ID] = struct{}{}
	}
	if _, err := time.Parse(time.RFC3339Nano, m.CreatedAt); err != nil {
		return fmt.Errorf("invalid chat timestamp: %w", err)
	}
	return nil
}

type PiToolCall struct {
	ID     string         `json:"id"`
	Name   string         `json:"name"`
	Input  map[string]any `json:"input"`
	Status string         `json:"status"`
	Output string         `json:"output,omitempty"`
}

func (t *PiToolCall) UnmarshalJSON(data []byte) error {
	if err := checkExactObjectKeys(data, "PiToolCall", map[string]bool{
		"id": true, "name": true, "input": true, "status": true, "output": true,
	}); err != nil {
		return err
	}
	type plain PiToolCall
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	if decoded.Input == nil {
		return fmt.Errorf("PiToolCall input is required")
	}
	if decoded.Name == "write" || decoded.Name == "edit" {
		var fields map[string]json.RawMessage
		if err := decodeExactJSONValue(data, &fields); err != nil {
			return err
		}
		if _, hasOutput := fields["output"]; hasOutput {
			return fmt.Errorf("PiToolCall mutation output is not public")
		}
	}
	*t = PiToolCall(decoded)
	return nil
}

func (t PiToolCall) Validate() error {
	if t.ID == "" || len(t.ID) > MaxPiToolIDBytes || strings.ContainsAny(t.ID, "\x00\n\r\t /\\") {
		return fmt.Errorf("invalid pi tool id")
	}
	if t.Name != "read" && t.Name != "grep" && t.Name != "find" && t.Name != "ls" && t.Name != "write" && t.Name != "edit" && t.Name != "bash" {
		return fmt.Errorf("invalid pi tool name")
	}
	if t.Status != "running" && t.Status != "completed" && t.Status != "error" {
		return fmt.Errorf("invalid pi tool status")
	}
	if t.Input == nil {
		return fmt.Errorf("invalid pi tool input")
	}
	if len(t.Output) > MaxPiToolOutputBytes || strings.Contains(t.Output, "\x00") || (t.Status == "running" && t.Output != "") || ((t.Name == "write" || t.Name == "edit") && t.Output != "") {
		return fmt.Errorf("invalid pi tool output")
	}
	encoded, err := json.Marshal(t.Input)
	if err != nil || len(encoded) > MaxPiToolInputBytes {
		return fmt.Errorf("invalid pi tool input")
	}
	return validatePiToolInput(t.Name, t.Input)
}

func validatePiToolInput(name string, input map[string]any) error {
	if name == "bash" {
		// Empty input remains valid for replacement events emitted by older Pi
		// bridges during a rolling deployment. New bridges include command.
		if len(input) == 0 {
			return nil
		}
		if len(input) != 1 {
			return fmt.Errorf("invalid pi bash public input")
		}
		command, ok := input["command"].(string)
		if !ok || command == "" || len(command) > MaxPiToolCommandBytes || strings.Contains(command, "\x00") {
			return fmt.Errorf("invalid pi bash public command")
		}
		return nil
	}
	if name == "write" || name == "edit" {
		if len(input) != 1 {
			return fmt.Errorf("invalid pi mutation public input")
		}
		if external, ok := input["external"]; ok {
			if value, valid := external.(bool); !valid || !value {
				return fmt.Errorf("invalid pi mutation public input")
			}
			return nil
		}
		path, ok := input["path"].(string)
		if !ok || !validPiToolPublicPath(path) {
			return fmt.Errorf("invalid pi mutation public path")
		}
		return nil
	}
	allowed := map[string]string{"path": "string", "limit": "number"}
	switch name {
	case "read":
		allowed["offset"] = "number"
	case "grep":
		allowed["pattern"] = "string"
		allowed["glob"] = "string"
		allowed["ignoreCase"] = "boolean"
		allowed["literal"] = "boolean"
		allowed["context"] = "number"
	case "find":
		allowed["pattern"] = "string"
	}
	for key, value := range input {
		kind, ok := allowed[key]
		if !ok {
			return fmt.Errorf("invalid pi tool input field")
		}
		switch kind {
		case "string":
			text, ok := value.(string)
			if !ok || text == "" || len(text) > 4096 || strings.Contains(text, "\x00") {
				return fmt.Errorf("invalid pi tool string input")
			}
			if key == "path" && !validPiToolPublicPath(text) {
				return fmt.Errorf("invalid pi tool public path")
			}
		case "number":
			if !validPiToolNumber(key, value) {
				return fmt.Errorf("invalid pi tool numeric input")
			}
		case "boolean":
			if _, ok := value.(bool); !ok {
				return fmt.Errorf("invalid pi tool boolean input")
			}
		}
	}
	if name == "read" {
		if _, ok := input["path"]; !ok {
			return fmt.Errorf("read tool path missing")
		}
	}
	if name == "grep" || name == "find" {
		if _, ok := input["pattern"]; !ok {
			return fmt.Errorf("search tool pattern missing")
		}
	}
	return nil
}

func validPiToolPublicPath(path string) bool {
	if path == "" || len(path) > 4096 || strings.Contains(path, "\x00") {
		return false
	}
	normalized := strings.ReplaceAll(path, "\\", "/")
	if strings.HasPrefix(normalized, "/") || (len(normalized) >= 2 && isDriveLetter(normalized[0]) && normalized[1] == ':') {
		return false
	}
	for _, segment := range strings.Split(normalized, "/") {
		if segment == ".." {
			return false
		}
	}
	return true
}

func validPiToolNumber(key string, value any) bool {
	var number float64
	switch typed := value.(type) {
	case float64:
		number = typed
	case int:
		number = float64(typed)
	case int64:
		number = float64(typed)
	default:
		return false
	}
	maximum := float64(10_000)
	if key == "offset" {
		maximum = 1_000_000
	} else if key == "context" {
		maximum = 1000
	}
	return number >= 0 && number <= maximum && number == float64(int64(number))
}

// PiContextUsage reports the estimated context occupancy of one Pi session.
// Tokens is nil when the count is unknown (e.g. right after compaction).
// Percent is derivable as Tokens/ContextWindow and stays off the wire.
type PiContextUsage struct {
	Tokens        *int64 `json:"tokens"`
	ContextWindow int64  `json:"contextWindow"`
}

func (u PiContextUsage) Validate() error {
	if u.ContextWindow < 1 || u.ContextWindow > MaxPiContextWindowTokens {
		return fmt.Errorf("invalid pi context window")
	}
	if u.Tokens != nil && (*u.Tokens < 0 || *u.Tokens > MaxPiContextTokens) {
		return fmt.Errorf("invalid pi context tokens")
	}
	return nil
}

// PiChatEvent 是某个会话的一次变更。chat.delta 只携带新增或变化的消
// 息；chat.resync 不携带消息，要求客户端重新拉取。chat.replaced 仅为兼容
// 旧版 bridge 的整窗替换。Cursor identity 只在 sidecar 进程生命周期内稳定。
type PiChatEvent struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
	Cwd       string `json:"cwd,omitempty"`
	Epoch     string `json:"epoch"`
	Sequence  uint64 `json:"sequence"`
	Status    string `json:"status"`
	// BaseMessageID 是上一次已发送窗口的最后一条消息 id，仅用于 chat.delta。
	BaseMessageID string `json:"baseMessageId,omitempty"`
	// Messages 在 chat.delta 中是新增或内容变化的子集；在 chat.replaced 中是整窗。
	Messages []PiChatMessage `json:"messages"`
	// Removals 是本次增量删除的消息 id。
	Removals     []string        `json:"removals,omitempty"`
	ContextUsage *PiContextUsage `json:"contextUsage,omitempty"`
	// EventID 在真正发送事件时递增；HTTP 读取不推进它。旧版 bridge 缺省为 0。
	EventID uint64 `json:"eventId"`
	// PrevEventID 是同一会话上一条已发送事件的编号；首条事件为 0。
	PrevEventID uint64 `json:"prevEventId"`
	// patch 帧只覆盖提供的字段；流式正文与思考内容可以只追加后缀。
	AppendText     bool `json:"appendText,omitempty"`
	AppendThinking bool `json:"appendThinking,omitempty"`
}

// ValidPiChatMessageID reports whether id is a public Pi chat message id. The
// same rule bounds incremental history anchors, fork message ids, and removal
// ids on every wire boundary.
func ValidPiChatMessageID(id string) bool {
	return id != "" && len(id) <= MaxPiChatMessageIDBytes && !strings.ContainsAny(id, "\x00\n\r\t /\\")
}

func (e PiChatEvent) Validate() error {
	if (e.Type != "chat.replaced" && e.Type != "chat.delta" && e.Type != "chat.resync" && e.Type != "chat.patch") || e.SessionID == "" || len(e.SessionID) > MaxPiNativeIDBytes || e.Sequence == 0 || (e.Status != "busy" && e.Status != "idle") || len(e.Messages) > MaxPiHistoryMessages || len(e.Removals) > MaxPiHistoryMessages {
		return fmt.Errorf("invalid pi chat event")
	}
	if e.Cwd != "" && (len(e.Cwd) > MaxPiApprovalIndexCWDBytes || !utf8.ValidString(e.Cwd) || strings.ContainsRune(e.Cwd, '\x00') || !isCleanWirePath(e.Cwd)) {
		return fmt.Errorf("invalid pi chat event cwd")
	}
	if err := (PiChatCursor{Epoch: e.Epoch, Sequence: e.Sequence}).Validate(); err != nil {
		return err
	}
	if e.Type == "chat.resync" && (len(e.Messages) != 0 || len(e.Removals) != 0) {
		return fmt.Errorf("invalid pi chat resync event")
	}
	if e.Type == "chat.patch" {
		if e.EventID == 0 || e.PrevEventID != e.EventID-1 || e.BaseMessageID != "" || e.Messages == nil || len(e.Messages) > 1 {
			return fmt.Errorf("invalid chat patch")
		}
		if (e.AppendText || e.AppendThinking) && (len(e.Messages) != 1 || e.Messages[0].Role != "assistant" ||
			(e.AppendText && e.Messages[0].Text == "") || (e.AppendThinking && e.Messages[0].Thinking == "")) {
			return fmt.Errorf("invalid chat patch append")
		}
	} else if e.AppendText || e.AppendThinking {
		return fmt.Errorf("append flags require chat patch")
	}
	if e.BaseMessageID != "" && !ValidPiChatMessageID(e.BaseMessageID) {
		return fmt.Errorf("invalid pi chat base message id")
	}
	removals := make(map[string]bool, len(e.Removals))
	for _, id := range e.Removals {
		if !ValidPiChatMessageID(id) || removals[id] {
			return fmt.Errorf("invalid pi chat removal id")
		}
		removals[id] = true
	}
	// EventID 为 0 表示旧版 bridge 未提供事件编号。新事件必须严格递增。
	if e.EventID == 0 && e.PrevEventID != 0 {
		return fmt.Errorf("invalid pi chat event id")
	}
	if e.EventID > 0 && e.PrevEventID >= e.EventID {
		return fmt.Errorf("invalid pi chat event id")
	}
	if e.ContextUsage != nil {
		if err := e.ContextUsage.Validate(); err != nil {
			return err
		}
	}
	for _, message := range e.Messages {
		if err := message.Validate(); err != nil {
			return err
		}
	}
	return nil
}

type PiChatCursor struct {
	Epoch    string `json:"epoch"`
	Sequence uint64 `json:"sequence"`
}

func (c PiChatCursor) Validate() error {
	if len(c.Epoch) < 16 || len(c.Epoch) > 128 {
		return fmt.Errorf("invalid pi chat cursor epoch")
	}
	for _, char := range c.Epoch {
		if !(char >= 'a' && char <= 'z') && !(char >= 'A' && char <= 'Z') && !(char >= '0' && char <= '9') && char != '_' && char != '-' {
			return fmt.Errorf("invalid pi chat cursor epoch")
		}
	}
	return nil
}

type PiApprovalCursor = PiChatCursor

// PiApprovalQuestionOption 是模型向用户提问时的单个可选项（ADR-0172）。
type PiApprovalQuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// PiApprovalQuestion 是模型向用户发起的一道问题，支持选项与自由输入（ADR-0172）。
type PiApprovalQuestion struct {
	ID       string                     `json:"id"`
	Header   string                     `json:"header,omitempty"`
	Question string                     `json:"question"`
	Options  []PiApprovalQuestionOption `json:"options,omitempty"`
	IsOther  bool                       `json:"isOther,omitempty"`
	IsSecret bool                       `json:"isSecret,omitempty"`
}

func (q PiApprovalQuestion) Validate() error {
	if q.ID == "" || len(q.ID) > MaxPiApprovalQuestionIDBytes || !utf8.ValidString(q.ID) || strings.ContainsAny(q.ID, "\x00\n\r\t") {
		return fmt.Errorf("invalid pi approval question id")
	}
	if len(q.Header) > MaxPiApprovalQuestionTextBytes || !utf8.ValidString(q.Header) || strings.Contains(q.Header, "\x00") {
		return fmt.Errorf("invalid pi approval question header")
	}
	if q.Question == "" || len(q.Question) > MaxPiApprovalQuestionTextBytes || !utf8.ValidString(q.Question) || strings.Contains(q.Question, "\x00") {
		return fmt.Errorf("invalid pi approval question text")
	}
	if len(q.Options) > MaxPiApprovalQuestionOptions {
		return fmt.Errorf("too many pi approval question options")
	}
	for _, option := range q.Options {
		if option.Label == "" || len(option.Label) > MaxPiApprovalQuestionTextBytes || !utf8.ValidString(option.Label) || strings.Contains(option.Label, "\x00") {
			return fmt.Errorf("invalid pi approval question option label")
		}
		if len(option.Description) > MaxPiApprovalQuestionTextBytes || !utf8.ValidString(option.Description) || strings.Contains(option.Description, "\x00") {
			return fmt.Errorf("invalid pi approval question option description")
		}
	}
	return nil
}

type PiApproval struct {
	ID        string `json:"id"`
	SessionID string `json:"sessionId"`
	// Backend 让 Web 区分审批来源；Antigravity 不提供「总是允许」（ADR-0165）。
	Backend          string               `json:"backend,omitempty"`
	Tool             string               `json:"tool"`
	Path             string               `json:"path,omitempty"`
	Command          string               `json:"command,omitempty"`
	Questions        []PiApprovalQuestion `json:"questions,omitempty"`
	ReviewerFeedback string               `json:"reviewerFeedback,omitempty"`
	CreatedAt        string               `json:"createdAt"`
	ExpiresAt        string               `json:"expiresAt,omitempty"`
}

func (a PiApproval) Validate() error {
	if err := validatePiApprovalID(a.ID); err != nil {
		return err
	}
	if err := validatePiApprovalSessionID(a.SessionID); err != nil {
		return err
	}
	if a.Backend != "" {
		if err := ValidateBackendID(a.Backend); err != nil {
			return err
		}
	}
	switch a.Tool {
	case PiApprovalToolRead, PiApprovalToolWrite, PiApprovalToolEdit:
		if a.Command != "" || len(a.Questions) > 0 || len(a.Path) > MaxPiApprovalPathBytes || strings.Contains(a.Path, "\x00") || !isCleanWirePath(a.Path) {
			return fmt.Errorf("invalid pi approval file scope")
		}
	case PiApprovalToolBash:
		if a.Path != "" || len(a.Questions) > 0 || a.Command == "" || len(a.Command) > MaxPiApprovalCommandBytes || strings.Contains(a.Command, "\x00") {
			return fmt.Errorf("invalid pi approval command")
		}
	case PiApprovalToolQuestion:
		if a.Path != "" || a.Command != "" || len(a.Questions) == 0 || len(a.Questions) > MaxPiApprovalQuestions {
			return fmt.Errorf("invalid pi approval questions")
		}
		seenIDs := make(map[string]struct{}, len(a.Questions))
		for _, question := range a.Questions {
			if err := question.Validate(); err != nil {
				return err
			}
			if _, duplicate := seenIDs[question.ID]; duplicate {
				return fmt.Errorf("duplicate pi approval question id")
			}
			seenIDs[question.ID] = struct{}{}
		}
	default:
		return fmt.Errorf("invalid pi approval tool")
	}
	if len(a.ReviewerFeedback) > MaxPiApprovalFeedbackBytes || strings.Contains(a.ReviewerFeedback, "\x00") {
		return fmt.Errorf("invalid pi approval reviewer feedback")
	}
	createdAt, err := time.Parse(time.RFC3339Nano, a.CreatedAt)
	if err != nil {
		return fmt.Errorf("invalid pi approval createdAt: %w", err)
	}
	if a.ExpiresAt != "" {
		expiresAt, err := time.Parse(time.RFC3339Nano, a.ExpiresAt)
		if err != nil {
			return fmt.Errorf("invalid pi approval expiresAt: %w", err)
		}
		if !expiresAt.After(createdAt) {
			return fmt.Errorf("pi approval expiresAt must be after createdAt")
		}
	}
	return nil
}

func (a *PiApproval) UnmarshalJSON(data []byte) error {
	allowed := map[string]bool{
		"id": true, "sessionId": true, "backend": true, "tool": true, "path": true,
		"command": true, "questions": true, "reviewerFeedback": true, "createdAt": true, "expiresAt": true,
	}
	if err := checkExactObjectKeys(data, "PiApproval", allowed); err != nil {
		return err
	}
	type plain PiApproval
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"id", "sessionId", "tool", "createdAt"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiApproval missing or null required field %q", required)
		}
	}
	_, hasPath := fields["path"]
	_, hasCommand := fields["command"]
	_, hasQuestions := fields["questions"]
	switch decoded.Tool {
	case PiApprovalToolRead, PiApprovalToolWrite, PiApprovalToolEdit:
		if !hasPath || hasCommand || hasQuestions {
			return fmt.Errorf("PiApproval file tool requires only path")
		}
	case PiApprovalToolBash:
		if hasPath || !hasCommand || hasQuestions {
			return fmt.Errorf("PiApproval bash tool requires only command")
		}
	case PiApprovalToolQuestion:
		if hasPath || hasCommand || !hasQuestions {
			return fmt.Errorf("PiApproval question tool requires only questions")
		}
	}
	*a = PiApproval(decoded)
	return a.Validate()
}

func validatePiApprovalID(id string) error {
	if len(id) <= len(PiApprovalIDPrefix) || len(id) > MaxPiApprovalIDBytes || !strings.HasPrefix(id, PiApprovalIDPrefix) {
		return fmt.Errorf("invalid pi approval id")
	}
	for _, char := range id[len(PiApprovalIDPrefix):] {
		if !(char >= 'a' && char <= 'z') && !(char >= 'A' && char <= 'Z') && !(char >= '0' && char <= '9') && char != '_' && char != '-' {
			return fmt.Errorf("invalid pi approval id")
		}
	}
	return nil
}

func validatePiApprovalSessionID(sessionID string) error {
	if sessionID == "" || len(sessionID) > MaxPiNativeIDBytes || strings.ContainsAny(sessionID, "\x00\n\r\t /\\") {
		return fmt.Errorf("invalid pi approval sessionId")
	}
	return nil
}

func validatePiApprovalDecision(decision string) error {
	if decision != PiApprovalDecisionOnce && decision != PiApprovalDecisionSession && decision != PiApprovalDecisionReject {
		return fmt.Errorf("invalid pi approval decision")
	}
	return nil
}

// ValidatePiApprovalNote 校验用户附言。附言是纯文本，不是授权范围。
func ValidatePiApprovalNote(note string) error {
	if len(note) > MaxPiApprovalNoteBytes || strings.Contains(note, "\x00") {
		return fmt.Errorf("invalid pi approval note")
	}
	return nil
}

// ValidatePiApprovalAnswers 校验结构化提问的回答映射（ADR-0172）。
func ValidatePiApprovalAnswers(answers map[string][]string) error {
	if len(answers) > MaxPiApprovalQuestions {
		return fmt.Errorf("too many pi approval answers")
	}
	for questionID, values := range answers {
		if questionID == "" || len(questionID) > MaxPiApprovalQuestionIDBytes || !utf8.ValidString(questionID) || strings.ContainsAny(questionID, "\x00\n\r\t") {
			return fmt.Errorf("invalid pi approval answer question id")
		}
		if len(values) > MaxPiApprovalAnswersPerQuestion {
			return fmt.Errorf("too many pi approval answer values")
		}
		for _, value := range values {
			if len(value) > MaxPiApprovalAnswerBytes || !utf8.ValidString(value) || strings.Contains(value, "\x00") {
				return fmt.Errorf("invalid pi approval answer value")
			}
		}
	}
	return nil
}

const (
	PiApprovalSourceUser        = "user"
	PiApprovalSourceSessionRule = "session_rule"
	PiApprovalSourceLLM         = "llm"
	PiApprovalSourcePolicy      = "policy"

	PiApprovalStatusPending   = "pending"
	PiApprovalStatusRunning   = "running"
	PiApprovalStatusSucceeded = "succeeded"
	PiApprovalStatusFailed    = "failed"
	PiApprovalStatusCanceled  = "canceled"
	PiApprovalStatusTimedOut  = "timed_out"
	PiApprovalStatusRejected  = "rejected"
	PiApprovalStatusExpired   = "expired"

	PiApprovalReviewAllow = "allow"
	// PiApprovalReviewReject is retained for balanced-v1 audit compatibility.
	// balanced-v2 reviewers cannot reject; Agents normalize legacy reject
	// responses to escalation before recording or deciding a live request.
	PiApprovalReviewReject   = "reject"
	PiApprovalReviewEscalate = "escalate"
	PiApprovalReviewError    = "error"
)

// PiApprovalHistoryItem is the durable Agent-side audit record for a tool call
// governed by approval. Mutation contents and tool output are deliberately not
// included; Path and Command are the complete persisted approval scope.
type PiApprovalHistoryItem struct {
	ID                 string `json:"id"`
	SessionID          string `json:"sessionId"`
	Tool               string `json:"tool"`
	Path               string `json:"path,omitempty"`
	Command            string `json:"command,omitempty"`
	Decision           string `json:"decision,omitempty"`
	DecisionSource     string `json:"decisionSource,omitempty"`
	Status             string `json:"status"`
	Error              string `json:"error,omitempty"`
	RequestedAt        string `json:"requestedAt"`
	DecidedAt          string `json:"decidedAt,omitempty"`
	StartedAt          string `json:"startedAt,omitempty"`
	FinishedAt         string `json:"finishedAt,omitempty"`
	DurationMs         int64  `json:"durationMs,omitempty"`
	ProviderID         string `json:"providerId,omitempty"`
	ModelID            string `json:"modelId,omitempty"`
	Policy             string `json:"policy,omitempty"`
	Reason             string `json:"reason,omitempty"`
	ReviewerOutcome    string `json:"reviewerOutcome,omitempty"`
	ReviewerDurationMs int64  `json:"reviewerDurationMs,omitempty"`
}

func (item PiApprovalHistoryItem) Validate() error {
	if !validPiToolRequestAuditID(item.ID) {
		return fmt.Errorf("invalid pi approval history id")
	}
	if err := validatePiApprovalSessionID(item.SessionID); err != nil {
		return err
	}
	switch item.Tool {
	case PiApprovalToolRead, PiApprovalToolWrite, PiApprovalToolEdit:
		if item.Command != "" || len(item.Path) > MaxPiApprovalPathBytes || strings.Contains(item.Path, "\x00") || !isCleanWirePath(item.Path) {
			return fmt.Errorf("invalid pi approval history file scope")
		}
	case PiApprovalToolBash:
		if item.Path != "" || item.Command == "" || len(item.Command) > MaxPiApprovalCommandBytes || strings.Contains(item.Command, "\x00") {
			return fmt.Errorf("invalid pi approval history command")
		}
	default:
		return fmt.Errorf("invalid pi approval history tool")
	}
	if item.Decision != "" {
		if err := validatePiApprovalDecision(item.Decision); err != nil {
			return err
		}
	}
	if item.DecisionSource != "" && item.DecisionSource != PiApprovalSourceUser && item.DecisionSource != PiApprovalSourceSessionRule && item.DecisionSource != PiApprovalSourceLLM && item.DecisionSource != PiApprovalSourcePolicy {
		return fmt.Errorf("invalid pi approval decision source")
	}
	if (item.Decision == "") != (item.DecisionSource == "") {
		return fmt.Errorf("incomplete pi approval decision")
	}
	if item.DecisionSource == PiApprovalSourceSessionRule && item.Decision != PiApprovalDecisionSession {
		return fmt.Errorf("invalid pi session-rule decision")
	}
	switch item.Status {
	case PiApprovalStatusPending, PiApprovalStatusRunning, PiApprovalStatusSucceeded, PiApprovalStatusFailed, PiApprovalStatusCanceled, PiApprovalStatusTimedOut, PiApprovalStatusRejected, PiApprovalStatusExpired:
	default:
		return fmt.Errorf("invalid pi approval history status")
	}
	if len(item.Error) > MaxPiApprovalErrorBytes || strings.Contains(item.Error, "\x00") || item.DurationMs < 0 {
		return fmt.Errorf("invalid pi approval history result")
	}
	requested, err := time.Parse(time.RFC3339Nano, item.RequestedAt)
	if err != nil {
		return fmt.Errorf("invalid pi approval history requestedAt")
	}
	parseOptional := func(name, value string) (time.Time, error) {
		if value == "" {
			return time.Time{}, nil
		}
		parsed, parseErr := time.Parse(time.RFC3339Nano, value)
		if parseErr != nil || parsed.Before(requested) {
			return time.Time{}, fmt.Errorf("invalid pi approval history %s", name)
		}
		return parsed, nil
	}
	decided, err := parseOptional("decidedAt", item.DecidedAt)
	if err != nil {
		return err
	}
	started, err := parseOptional("startedAt", item.StartedAt)
	if err != nil {
		return err
	}
	finished, err := parseOptional("finishedAt", item.FinishedAt)
	if err != nil {
		return err
	}
	if !decided.IsZero() && !started.IsZero() && started.Before(decided) || !started.IsZero() && !finished.IsZero() && finished.Before(started) || !decided.IsZero() && !finished.IsZero() && finished.Before(decided) {
		return fmt.Errorf("invalid pi approval history timestamp order")
	}
	if item.Status == PiApprovalStatusPending && (!decided.IsZero() || !started.IsZero() || !finished.IsZero()) {
		return fmt.Errorf("pending pi approval history has lifecycle timestamps")
	}
	if item.Status == PiApprovalStatusRunning && (item.Decision == "" || started.IsZero() || !finished.IsZero()) {
		return fmt.Errorf("invalid running pi approval history")
	}
	if item.Status == PiApprovalStatusSucceeded && (item.Decision == "" || started.IsZero() || finished.IsZero()) {
		return fmt.Errorf("invalid successful pi approval history")
	}
	if item.Status == PiApprovalStatusRejected && (item.Decision != PiApprovalDecisionReject || decided.IsZero() || !started.IsZero() || finished.IsZero()) {
		return fmt.Errorf("invalid rejected pi approval history")
	}
	if item.Status != PiApprovalStatusPending && item.Status != PiApprovalStatusRunning && finished.IsZero() {
		return fmt.Errorf("terminal pi approval history is unfinished")
	}
	for _, value := range []string{item.ProviderID, item.ModelID, item.Policy, item.Reason} {
		if len(value) > 1024 || strings.Contains(value, "\x00") {
			return fmt.Errorf("invalid pi approval automation metadata")
		}
	}
	if item.ReviewerOutcome != "" && item.ReviewerOutcome != PiApprovalReviewAllow && item.ReviewerOutcome != PiApprovalReviewReject && item.ReviewerOutcome != PiApprovalReviewEscalate && item.ReviewerOutcome != PiApprovalReviewError {
		return fmt.Errorf("invalid pi approval reviewer outcome")
	}
	if item.ReviewerDurationMs < 0 || (item.ReviewerOutcome == "" && item.ReviewerDurationMs != 0) {
		return fmt.Errorf("invalid pi approval reviewer duration")
	}
	if item.DecisionSource == PiApprovalSourceLLM {
		if (item.ReviewerOutcome != PiApprovalReviewAllow && item.ReviewerOutcome != PiApprovalReviewReject) || (item.ReviewerOutcome == PiApprovalReviewAllow && item.Decision != PiApprovalDecisionOnce) || (item.ReviewerOutcome == PiApprovalReviewReject && item.Decision != PiApprovalDecisionReject) {
			return fmt.Errorf("invalid pi approval LLM decision")
		}
	}
	return nil
}

func validPiToolRequestAuditID(id string) bool {
	if len(id) <= len("pitr_") || len(id) > MaxPiApprovalIDBytes || !strings.HasPrefix(id, "pitr_") {
		return false
	}
	for _, char := range id[len("pitr_"):] {
		if !(char >= 'a' && char <= 'z') && !(char >= 'A' && char <= 'Z') && !(char >= '0' && char <= '9') && char != '_' && char != '-' {
			return false
		}
	}
	return true
}

type PiApprovalHistoryResult struct {
	Items  []PiApprovalHistoryItem `json:"items"`
	Offset int                     `json:"offset"`
	Total  int                     `json:"total"`
}

func (result PiApprovalHistoryResult) Validate(expectedSessionID ...string) error {
	if len(expectedSessionID) > 1 {
		return fmt.Errorf("too many expected pi approval history session IDs")
	}
	if result.Items == nil || len(result.Items) > MaxPiApprovalHistoryItems || result.Offset < 0 || result.Total < result.Offset+len(result.Items) || result.Total > MaxPiApprovalHistoryTotal {
		return fmt.Errorf("invalid pi approval history result")
	}
	for _, item := range result.Items {
		if err := item.Validate(); err != nil {
			return err
		}
		if len(expectedSessionID) == 1 && item.SessionID != expectedSessionID[0] {
			return fmt.Errorf("pi approval history sessionId mismatch")
		}
	}
	return nil
}

type PiApprovalListResult struct {
	Approvals []PiApproval     `json:"approvals"`
	Cursor    PiApprovalCursor `json:"cursor"`
}

// Validate optionally accepts the session expected by the current protocol
// boundary. Without one, every non-empty approval must still name one session.
func (r PiApprovalListResult) Validate(expectedSessionID ...string) error {
	if len(expectedSessionID) > 1 {
		return fmt.Errorf("too many expected pi approval session IDs")
	}
	if r.Approvals == nil || len(r.Approvals) > MaxPiApprovals {
		return fmt.Errorf("invalid pi approval list size")
	}
	if err := r.Cursor.Validate(); err != nil {
		return err
	}
	sessionID := ""
	if len(expectedSessionID) == 1 {
		sessionID = expectedSessionID[0]
		if err := validatePiApprovalSessionID(sessionID); err != nil {
			return err
		}
	}
	seen := make(map[string]struct{}, len(r.Approvals))
	for _, approval := range r.Approvals {
		if err := approval.Validate(); err != nil {
			return err
		}
		if sessionID == "" {
			sessionID = approval.SessionID
		} else if approval.SessionID != sessionID {
			return fmt.Errorf("pi approval sessionId mismatch")
		}
		if _, duplicate := seen[approval.ID]; duplicate {
			return fmt.Errorf("duplicate pi approval id")
		}
		seen[approval.ID] = struct{}{}
	}
	encoded, err := json.Marshal(r)
	if err != nil || len(encoded) > MaxPiApprovalSnapshotBytes {
		return fmt.Errorf("pi approval list too large")
	}
	return nil
}

func (r *PiApprovalListResult) UnmarshalJSON(data []byte) error {
	if err := checkExactObjectKeys(data, "PiApprovalListResult", map[string]bool{"approvals": true, "cursor": true}); err != nil {
		return err
	}
	type plain PiApprovalListResult
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"approvals", "cursor"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiApprovalListResult missing or null required field %q", required)
		}
	}
	*r = PiApprovalListResult(decoded)
	return r.Validate()
}

type PiApprovalRespondResult struct {
	Ok         bool   `json:"ok"`
	ApprovalID string `json:"approvalId"`
}

type PiApprovalResponseResult = PiApprovalRespondResult

func (r PiApprovalRespondResult) Validate() error {
	if !r.Ok {
		return fmt.Errorf("pi approval response not ok")
	}
	return validatePiApprovalID(r.ApprovalID)
}

func (r *PiApprovalRespondResult) UnmarshalJSON(data []byte) error {
	if err := checkExactObjectKeys(data, "PiApprovalRespondResult", map[string]bool{"ok": true, "approvalId": true}); err != nil {
		return err
	}
	type plain PiApprovalRespondResult
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"ok", "approvalId"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiApprovalRespondResult missing or null required field %q", required)
		}
	}
	*r = PiApprovalRespondResult(decoded)
	return r.Validate()
}

type PiApprovalClearResult struct {
	Cleared bool `json:"cleared"`
}

func (r PiApprovalClearResult) Validate() error {
	if !r.Cleared {
		return fmt.Errorf("pi approvals were not cleared")
	}
	return nil
}

func (r *PiApprovalClearResult) UnmarshalJSON(data []byte) error {
	if err := checkExactObjectKeys(data, "PiApprovalClearResult", map[string]bool{"cleared": true}); err != nil {
		return err
	}
	type plain PiApprovalClearResult
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	if value, ok := fields["cleared"]; !ok || bytes.Equal(value, []byte("null")) {
		return fmt.Errorf("PiApprovalClearResult missing or null required field \"cleared\"")
	}
	*r = PiApprovalClearResult(decoded)
	return r.Validate()
}

const (
	PiApprovalEventReplaced = "approval.replaced"
	PiApprovalEventResync   = "approval.resync"
)

type PiApprovalEvent struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
	// Cwd disambiguates new Agents while remaining optional for deployed peers
	// whose native session IDs are still unique on a device.
	Cwd       string       `json:"cwd,omitempty"`
	Epoch     string       `json:"epoch"`
	Sequence  uint64       `json:"sequence"`
	Approvals []PiApproval `json:"approvals"`
}

func (e PiApprovalEvent) Validate() error {
	if e.Type != PiApprovalEventReplaced && e.Type != PiApprovalEventResync {
		return fmt.Errorf("invalid pi approval event type")
	}
	if err := validatePiApprovalSessionID(e.SessionID); err != nil {
		return err
	}
	if e.Cwd != "" && (len(e.Cwd) > MaxPiApprovalIndexCWDBytes || !utf8.ValidString(e.Cwd) || strings.ContainsRune(e.Cwd, '\x00') || !isCleanWirePath(e.Cwd)) {
		return fmt.Errorf("invalid pi approval event cwd")
	}
	if e.Sequence == 0 || e.Approvals == nil || len(e.Approvals) > MaxPiApprovals {
		return fmt.Errorf("invalid pi approval event")
	}
	if err := (PiApprovalCursor{Epoch: e.Epoch, Sequence: e.Sequence}).Validate(); err != nil {
		return err
	}
	if e.Type == PiApprovalEventResync && len(e.Approvals) != 0 {
		return fmt.Errorf("invalid pi approval resync event")
	}
	seen := make(map[string]struct{}, len(e.Approvals))
	for _, approval := range e.Approvals {
		if err := approval.Validate(); err != nil {
			return err
		}
		if approval.SessionID != e.SessionID {
			return fmt.Errorf("pi approval event sessionId mismatch")
		}
		if _, duplicate := seen[approval.ID]; duplicate {
			return fmt.Errorf("duplicate pi approval id")
		}
		seen[approval.ID] = struct{}{}
	}
	encoded, err := json.Marshal(e)
	if err != nil || len(encoded) > MaxPiApprovalSnapshotBytes {
		return fmt.Errorf("pi approval event too large")
	}
	return nil
}

func (e *PiApprovalEvent) UnmarshalJSON(data []byte) error {
	allowed := map[string]bool{
		"type": true, "sessionId": true, "cwd": true, "epoch": true,
		"sequence": true, "approvals": true,
	}
	if err := checkExactObjectKeys(data, "PiApprovalEvent", allowed); err != nil {
		return err
	}
	type plain PiApprovalEvent
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"type", "sessionId", "epoch", "sequence", "approvals"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiApprovalEvent missing or null required field %q", required)
		}
	}
	*e = PiApprovalEvent(decoded)
	return e.Validate()
}

const PiApprovalIndexEventReplaced = "approval-index.replaced"

// PiApprovalIndexRef is intentionally metadata-only. Approval identifiers,
// paths, commands, and other request details stay in the Agent.
type PiApprovalIndexRef struct {
	SessionID    string `json:"sessionId"`
	Cwd          string `json:"cwd"`
	PendingCount int    `json:"pendingCount"`
}

type PiApprovalIndexEntry = PiApprovalIndexRef

func (e PiApprovalIndexRef) Validate() error {
	if err := validatePiApprovalSessionID(e.SessionID); err != nil {
		return err
	}
	if len(e.Cwd) > MaxPiApprovalIndexCWDBytes || !utf8.ValidString(e.Cwd) || strings.ContainsRune(e.Cwd, '\x00') || !isCleanWirePath(e.Cwd) {
		return fmt.Errorf("invalid pi approval index cwd")
	}
	if e.PendingCount <= 0 || e.PendingCount > MaxPiApprovals {
		return fmt.Errorf("invalid pi approval index pendingCount")
	}
	return nil
}

func (e *PiApprovalIndexRef) UnmarshalJSON(data []byte) error {
	allowed := map[string]bool{"sessionId": true, "cwd": true, "pendingCount": true}
	if err := checkExactObjectKeys(data, "PiApprovalIndexRef", allowed); err != nil {
		return err
	}
	type plain PiApprovalIndexRef
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"sessionId", "cwd", "pendingCount"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiApprovalIndexRef missing or null required field %q", required)
		}
	}
	*e = PiApprovalIndexRef(decoded)
	return e.Validate()
}

type PiApprovalIndexEvent struct {
	Type     string               `json:"type"`
	Epoch    string               `json:"epoch"`
	Sequence uint64               `json:"sequence"`
	Refs     []PiApprovalIndexRef `json:"refs"`
}

func (e PiApprovalIndexEvent) Validate() error {
	if e.Type != PiApprovalIndexEventReplaced || e.Sequence == 0 || e.Refs == nil || len(e.Refs) > MaxPiApprovalIndexEntries {
		return fmt.Errorf("invalid pi approval index event")
	}
	if err := (PiApprovalCursor{Epoch: e.Epoch, Sequence: e.Sequence}).Validate(); err != nil {
		return err
	}
	type indexKey struct {
		nativeSessionID string
		cwd             string
	}
	seen := make(map[indexKey]struct{}, len(e.Refs))
	for _, entry := range e.Refs {
		if err := entry.Validate(); err != nil {
			return err
		}
		key := indexKey{nativeSessionID: entry.SessionID, cwd: entry.Cwd}
		if _, duplicate := seen[key]; duplicate {
			return fmt.Errorf("duplicate pi approval index entry")
		}
		seen[key] = struct{}{}
	}
	encoded, err := json.Marshal(e)
	if err != nil || len(encoded) > MaxPiApprovalIndexBytes {
		return fmt.Errorf("pi approval index event too large")
	}
	return nil
}

func (e *PiApprovalIndexEvent) UnmarshalJSON(data []byte) error {
	if len(data) > MaxPiApprovalIndexBytes {
		return fmt.Errorf("pi approval index event too large")
	}
	allowed := map[string]bool{"type": true, "backend": true, "epoch": true, "sequence": true, "refs": true}
	if err := checkExactObjectKeys(data, "PiApprovalIndexEvent", allowed); err != nil {
		return err
	}
	type plain PiApprovalIndexEvent
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"type", "epoch", "sequence", "refs"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiApprovalIndexEvent missing or null required field %q", required)
		}
	}
	*e = PiApprovalIndexEvent(decoded)
	return e.Validate()
}

const PiSessionStatusIndexEventReplaced = "session-status-index.replaced"

// PiSessionStatusIndexRef contains only the routing identity and ephemeral run
// state needed by account-level status presentation.
type PiSessionStatusIndexRef struct {
	SessionID string `json:"sessionId"`
	// Backend 与 PiSession.Backend 同义。它参与索引去重键，避免两个后端
	// 的同名会话被折叠成一条（ADR-0164）。
	Backend string `json:"backend,omitempty"`
	Cwd     string `json:"cwd"`
	Status  string `json:"status"`
	// Title 是会话标题。Cloud 用推送结果直接组装项目目录，不再逐次向设备读取
	// （ADR-0113）。
	Title string `json:"title,omitempty"`
	// CreatedAt 是会话创建时间（RFC3339），供 Cloud 直接组装目录卡片。
	CreatedAt string `json:"createdAt,omitempty"`
	// ModifiedAt 是会话文件最后修改时间（RFC3339）。它以索引扫描周期为粒度，
	// 不随每条消息变化。
	ModifiedAt string `json:"modifiedAt,omitempty"`
}

func (e PiSessionStatusIndexRef) Validate() error {
	if err := validatePiApprovalSessionID(e.SessionID); err != nil {
		return err
	}
	if e.Backend != "" {
		if err := ValidateBackendID(e.Backend); err != nil {
			return err
		}
	}
	if len(e.Cwd) > MaxPiApprovalIndexCWDBytes || !utf8.ValidString(e.Cwd) || strings.ContainsRune(e.Cwd, '\x00') || !isCleanWirePath(e.Cwd) {
		return fmt.Errorf("invalid pi session status cwd")
	}
	if e.Status != "busy" && e.Status != "idle" {
		return fmt.Errorf("invalid pi session status")
	}
	if len(e.Title) > MaxPiSessionTitleBytes || !utf8.ValidString(e.Title) || strings.ContainsRune(e.Title, '\x00') {
		return fmt.Errorf("invalid pi session status title")
	}
	for _, timestamp := range []string{e.CreatedAt, e.ModifiedAt} {
		if timestamp == "" {
			continue
		}
		if _, err := time.Parse(time.RFC3339Nano, timestamp); err != nil {
			return fmt.Errorf("invalid pi session status timestamp")
		}
	}
	return nil
}

func (e *PiSessionStatusIndexRef) UnmarshalJSON(data []byte) error {
	allowed := map[string]bool{"sessionId": true, "backend": true, "cwd": true, "status": true, "title": true, "createdAt": true, "modifiedAt": true}
	if err := checkExactObjectKeys(data, "PiSessionStatusIndexRef", allowed); err != nil {
		return err
	}
	type plain PiSessionStatusIndexRef
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"sessionId", "cwd", "status"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiSessionStatusIndexRef missing or null required field %q", required)
		}
	}
	*e = PiSessionStatusIndexRef(decoded)
	return e.Validate()
}

type PiSessionStatusIndexEvent struct {
	Type string `json:"type"`
	// Backend 标记这份快照属于哪个后端。省略时按 pi 处理，兼容旧 bridge
	// （ADR-0164）。
	Backend  string                    `json:"backend,omitempty"`
	Epoch    string                    `json:"epoch"`
	Sequence uint64                    `json:"sequence"`
	Refs     []PiSessionStatusIndexRef `json:"refs"`
}

func (e PiSessionStatusIndexEvent) Validate() error {
	if e.Type != PiSessionStatusIndexEventReplaced || e.Sequence == 0 || e.Refs == nil || len(e.Refs) > MaxPiStatusIndexEntries {
		return fmt.Errorf("invalid pi session status index event")
	}
	if e.Backend != "" {
		if err := ValidateBackendID(e.Backend); err != nil {
			return err
		}
	}
	if err := (PiChatCursor{Epoch: e.Epoch, Sequence: e.Sequence}).Validate(); err != nil {
		return err
	}
	type indexKey struct {
		backend         string
		nativeSessionID string
		cwd             string
	}
	seen := make(map[indexKey]struct{}, len(e.Refs))
	for _, ref := range e.Refs {
		if err := ref.Validate(); err != nil {
			return err
		}
		key := indexKey{backend: NormalizeBackend(ref.Backend), nativeSessionID: ref.SessionID, cwd: ref.Cwd}
		if _, duplicate := seen[key]; duplicate {
			return fmt.Errorf("duplicate pi session status index entry")
		}
		seen[key] = struct{}{}
	}
	encoded, err := json.Marshal(e)
	if err != nil || len(encoded) > MaxPiStatusIndexBytes {
		return fmt.Errorf("pi session status index event too large")
	}
	return nil
}

func (e *PiSessionStatusIndexEvent) UnmarshalJSON(data []byte) error {
	if len(data) > MaxPiStatusIndexBytes {
		return fmt.Errorf("pi session status index event too large")
	}
	allowed := map[string]bool{"type": true, "backend": true, "epoch": true, "sequence": true, "refs": true}
	if err := checkExactObjectKeys(data, "PiSessionStatusIndexEvent", allowed); err != nil {
		return err
	}
	type plain PiSessionStatusIndexEvent
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := decodeExactJSONValue(data, &fields); err != nil {
		return err
	}
	for _, required := range []string{"type", "epoch", "sequence", "refs"} {
		if value, ok := fields[required]; !ok || bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("PiSessionStatusIndexEvent missing or null required field %q", required)
		}
	}
	*e = PiSessionStatusIndexEvent(decoded)
	return e.Validate()
}

type PiChatHistoryResult struct {
	Messages     []PiChatMessage `json:"messages"`
	Cursor       PiChatCursor    `json:"cursor"`
	Status       string          `json:"status"`
	ContextUsage *PiContextUsage `json:"contextUsage"`
	// AnchorFound 表示请求的 afterMessageId 仍在当前可见窗口内。
	// 旧版 bridge 缺省为 false，Web 因此回退到整窗替换。
	AnchorFound bool `json:"anchorFound"`
	// Truncated 表示返回结果丢弃了更早的消息，客户端必须替换本地窗口。
	Truncated bool `json:"truncated"`
	// EventID 是该会话最后一次已发送事件的编号，用于初始化漏检基线。
	EventID     uint64 `json:"eventId"`
	PatchStream bool   `json:"patchStream,omitempty"`
}

// 补发只返回小页有序事件，避免恢复时重传整个消息窗口。
const MaxChatReplayBytes = 512 << 10
const MaxChatReplayEvents = 64

type ChatReplayCursor struct {
	Epoch   string `json:"epoch"`
	EventID uint64 `json:"eventId"`
}

type ChatReplayResult struct {
	Available bool          `json:"available"`
	Events    []PiChatEvent `json:"events"`
	More      bool          `json:"more"`
}

type PiChatPromptResult struct {
	Accepted bool `json:"accepted"`
}

type PiChatCancelResult struct {
	Canceled bool `json:"canceled"`
}

type PiChatCompactResult struct {
	Compacted bool `json:"compacted"`
}

type PiModel struct {
	ProviderID      string `json:"providerId"`
	ProviderName    string `json:"providerName,omitempty"`
	ModelID         string `json:"modelId"`
	Name            string `json:"name,omitempty"`
	ContextWindow   *int   `json:"contextWindow,omitempty"`
	MaxOutputTokens *int   `json:"maxOutputTokens,omitempty"`
	Reasoning       *bool  `json:"reasoning,omitempty"`
}

func (m PiModel) Validate() error {
	if err := validatePiProviderID(m.ProviderID); err != nil {
		return err
	}
	if err := validatePiModelID(m.ModelID); err != nil {
		return err
	}
	if err := validatePiDisplayName("providerName", m.ProviderName); err != nil {
		return err
	}
	if err := validatePiDisplayName("name", m.Name); err != nil {
		return err
	}
	for field, value := range map[string]*int{"contextWindow": m.ContextWindow, "maxOutputTokens": m.MaxOutputTokens} {
		if value != nil && (*value <= 0 || *value > MaxPiModelTokenLimit) {
			return fmt.Errorf("%s out of range", field)
		}
	}
	return nil
}

func (m *PiModel) UnmarshalJSON(data []byte) error {
	allowed := map[string]bool{
		"providerId": true, "providerName": true, "modelId": true, "name": true,
		"contextWindow": true, "maxOutputTokens": true, "reasoning": true,
	}
	if err := checkExactObjectKeys(data, "PiModel", allowed); err != nil {
		return err
	}
	type plain PiModel
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	*m = PiModel(decoded)
	return nil
}

type PiModelRef struct {
	ProviderID    string `json:"providerId"`
	ModelID       string `json:"modelId"`
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
}

func (m PiModelRef) Validate() error {
	if err := validatePiProviderID(m.ProviderID); err != nil {
		return err
	}
	if err := validatePiModelID(m.ModelID); err != nil {
		return err
	}
	return ValidatePiThinkingLevel(m.ThinkingLevel, true)
}

func ValidatePiThinkingLevel(level string, optional bool) error {
	if optional && level == "" {
		return nil
	}
	switch level {
	case PiThinkingOff, PiThinkingMinimal, PiThinkingLow, PiThinkingMedium, PiThinkingHigh, PiThinkingXHigh, PiThinkingMax:
		return nil
	default:
		return fmt.Errorf("invalid thinkingLevel")
	}
}

func (m *PiModelRef) UnmarshalJSON(data []byte) error {
	if err := checkExactObjectKeys(data, "PiModelRef", map[string]bool{"providerId": true, "modelId": true, "thinkingLevel": true}); err != nil {
		return err
	}
	type plain PiModelRef
	var decoded plain
	if err := decodeExactJSONValue(data, &decoded); err != nil {
		return err
	}
	*m = PiModelRef(decoded)
	return nil
}

type PiModelListResult struct {
	Models  []PiModel   `json:"models"`
	Current *PiModelRef `json:"current"`
}

func (r PiModelListResult) Validate() error {
	if len(r.Models) > MaxPiModels {
		return fmt.Errorf("too many models")
	}
	seen := make(map[string]struct{}, len(r.Models))
	for _, model := range r.Models {
		if err := model.Validate(); err != nil {
			return err
		}
		key := model.ProviderID + "\x00" + model.ModelID
		if _, duplicate := seen[key]; duplicate {
			return fmt.Errorf("duplicate model")
		}
		seen[key] = struct{}{}
	}
	if r.Current != nil {
		if err := r.Current.Validate(); err != nil {
			return err
		}
		if _, ok := seen[r.Current.ProviderID+"\x00"+r.Current.ModelID]; !ok {
			return fmt.Errorf("current model is not listed")
		}
	}
	return nil
}

type PiModelSetResult struct {
	Model PiModelRef `json:"model"`
}

func (r PiModelSetResult) Validate() error {
	return r.Model.Validate()
}

func validatePiProviderID(providerID string) error {
	if providerID == "" || len(providerID) > MaxPiProviderIDBytes || !utf8.ValidString(providerID) {
		return fmt.Errorf("invalid providerId")
	}
	for _, char := range providerID {
		if unicode.IsSpace(char) || unicode.IsControl(char) || char == '/' || char == '\\' {
			return fmt.Errorf("invalid providerId")
		}
	}
	return nil
}

func validatePiModelID(modelID string) error {
	if modelID == "" || len(modelID) > MaxPiModelIDBytes || !utf8.ValidString(modelID) || strings.TrimSpace(modelID) != modelID {
		return fmt.Errorf("invalid modelId")
	}
	for _, char := range modelID {
		if unicode.IsControl(char) {
			return fmt.Errorf("invalid modelId")
		}
	}
	return nil
}

func validatePiDisplayName(field, value string) error {
	if len(value) > MaxPiModelNameBytes || !utf8.ValidString(value) {
		return fmt.Errorf("%s too long", field)
	}
	for _, char := range value {
		if unicode.IsControl(char) {
			return fmt.Errorf("invalid %s", field)
		}
	}
	return nil
}

type PiProject struct {
	Cwd        string `json:"cwd"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
}

const (
	MaxPiCommands                = 64
	MaxPiCommandNameBytes        = 64
	MaxPiCommandDescriptionBytes = 256
)

// PiCommand 是后端暴露的斜杠命令，仅用于展示与插入提示。
type PiCommand struct {
	Name        string `json:"name"`
	Description string `json:"description"`
}

func (c PiCommand) Validate() error {
	if c.Name == "" || len(c.Name) > MaxPiCommandNameBytes {
		return fmt.Errorf("invalid pi command name")
	}
	for index := 0; index < len(c.Name); index++ {
		char := c.Name[index]
		if (char < 'a' || char > 'z') && (char < '0' || char > '9') && char != '-' {
			return fmt.Errorf("invalid pi command name")
		}
	}
	if len(c.Description) > MaxPiCommandDescriptionBytes || strings.ContainsAny(c.Description, "\x00\n\r\t") || !utf8.ValidString(c.Description) {
		return fmt.Errorf("invalid pi command description")
	}
	return nil
}

type PiSession struct {
	NativeID string `json:"nativeId"`
	// Backend 是会话所属编码后端。空值等价于 pi，旧 sidecar 与旧 Cloud 数据
	// 因此保持原语义（ADR-0163）。
	Backend      string `json:"backend,omitempty"`
	Cwd          string `json:"cwd"`
	Title        string `json:"title"`
	MessageCount int    `json:"messageCount"`
	// SizeBytes 是 Pi 端会话文件的字节数。可选字段：旧 sidecar 不返回，
	// 旧 Agent/Cloud 在升级前会拒绝新字段，因此发布顺序为 Cloud → Agent → bridge。
	SizeBytes  *int64 `json:"sizeBytes,omitempty"`
	CreatedAt  string `json:"createdAt"`
	ModifiedAt string `json:"modifiedAt"`
	Persisted  bool   `json:"persisted"`
	Active     bool   `json:"active"`
	// Commands 是后端暴露的斜杠命令，可选。
	Commands []PiCommand `json:"commands,omitempty"`
}

type PiAgentCommand struct {
	Operation string `json:"operation"`
	// Backend 选择会话所属的编码后端。省略时按 pi 处理，旧 Cloud 与旧 Agent
	// 保持兼容；非 pi 值只会发往已声明支持该后端的设备。
	Backend       string `json:"backend,omitempty"`
	Cwd           string `json:"cwd"`
	Title         string `json:"title"`
	NativeID      string `json:"nativeId"`
	Prompt        string `json:"prompt"`
	ProviderID    string `json:"providerId,omitempty"`
	ModelID       string `json:"modelId,omitempty"`
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
	ApprovalID    string `json:"approvalId,omitempty"`
	Decision      string `json:"decision,omitempty"`
	// Note 是用户审批附言，只用于 approval.respond。它随工具结果返回给模型，
	// 不改变审批范围，也不进入 session 授权。
	Note string `json:"note,omitempty"`
	// Answers 只用于 approval.respond 回答模型提问（tool == "question"，ADR-0172）。
	Answers map[string][]string `json:"answers,omitempty"`
	Offset  int                 `json:"offset,omitempty"`
	Limit   int                 `json:"limit,omitempty"`
	// AfterMessageID 只用于 chat.history：只返回该消息之后的消息。
	AfterMessageID string            `json:"afterMessageId,omitempty"`
	Replay         *ChatReplayCursor `json:"replay,omitempty"`
	// MessageID 只用于 session.fork：源会话中可 fork 的公开聊天消息 id。
	MessageID string `json:"messageId,omitempty"`
	// Attachments 只用于 chat.prompt：Web 附带的图片或文本文件。
	Attachments []PiPromptAttachment `json:"attachments,omitempty"`
}

func (c PiAgentCommand) Validate() error {
	if c.Backend != "" {
		if err := ValidateBackendID(c.Backend); err != nil {
			return err
		}
	}
	switch c.Operation {
	case PiOpProjectList:
		if c.Cwd != "" || c.Title != "" || c.NativeID != "" || c.Prompt != "" || c.Backend != "" {
			return fmt.Errorf("project.list takes no params")
		}
	case PiOpSessionList:
		if c.Cwd == "" {
			return fmt.Errorf("cwd required")
		}
		if c.NativeID != "" || c.Prompt != "" {
			return fmt.Errorf("nativeId not allowed")
		}
		if c.Title != "" {
			return fmt.Errorf("title not allowed")
		}
	case PiOpSessionCreate:
		if c.Cwd == "" {
			return fmt.Errorf("cwd required")
		}
		if c.NativeID != "" || c.Prompt != "" {
			return fmt.Errorf("nativeId not allowed")
		}
		if len(c.Title) > MaxPiTitleBytes {
			return fmt.Errorf("title too long")
		}
		if strings.ContainsAny(c.Title, "\x00\n\r\t") {
			return fmt.Errorf("title contains invalid characters")
		}
	case PiOpSessionGet, PiOpSessionClose, PiOpSessionDelete, PiOpSessionClone, PiOpSessionNameRegenerate, PiOpChatCancel, PiOpChatCompact, PiOpModelList, PiOpApprovalList, PiOpApprovalClear:
		if c.Cwd == "" || c.NativeID == "" {
			return fmt.Errorf("cwd and nativeId required")
		}
		if len(c.NativeID) > MaxPiNativeIDBytes {
			return fmt.Errorf("nativeId too long")
		}
		if strings.ContainsAny(c.NativeID, "\x00\n\r\t /\\") {
			return fmt.Errorf("nativeId contains invalid characters")
		}
		if c.Title != "" || c.Prompt != "" || c.ProviderID != "" || c.ModelID != "" {
			return fmt.Errorf("title not allowed")
		}
	case PiOpSessionFork:
		if c.Cwd == "" || c.NativeID == "" || c.MessageID == "" {
			return fmt.Errorf("cwd, nativeId and messageId required")
		}
		if len(c.NativeID) > MaxPiNativeIDBytes || strings.ContainsAny(c.NativeID, "\x00\n\r\t /\\") {
			return fmt.Errorf("nativeId contains invalid characters")
		}
		if c.Title != "" || c.Prompt != "" || c.ProviderID != "" || c.ModelID != "" {
			return fmt.Errorf("invalid session.fork scope")
		}
		if !ValidPiChatMessageID(c.MessageID) {
			return fmt.Errorf("invalid messageId")
		}
	case PiOpChatReplay:
		if (c.Backend != BackendAgy && c.Backend != BackendCodex) || c.Cwd == "" || c.NativeID == "" || c.Replay == nil {
			return fmt.Errorf("invalid chat replay request")
		}
		if err := (PiChatCursor{Epoch: c.Replay.Epoch}).Validate(); err != nil {
			return err
		}
	case PiOpChatHistory:
		if c.Cwd == "" || c.NativeID == "" {
			return fmt.Errorf("cwd and nativeId required")
		}
		if len(c.NativeID) > MaxPiNativeIDBytes {
			return fmt.Errorf("nativeId too long")
		}
		if strings.ContainsAny(c.NativeID, "\x00\n\r\t /\\") {
			return fmt.Errorf("nativeId contains invalid characters")
		}
		if c.Title != "" || c.Prompt != "" || c.ProviderID != "" || c.ModelID != "" {
			return fmt.Errorf("title not allowed")
		}
		if c.AfterMessageID != "" && (len(c.AfterMessageID) > MaxPiChatMessageIDBytes || strings.ContainsAny(c.AfterMessageID, "\x00\n\r\t /\\")) {
			return fmt.Errorf("invalid afterMessageId")
		}
	case PiOpChatPrompt:
		if c.Cwd == "" || c.NativeID == "" || (c.Prompt == "" && len(c.Attachments) == 0) {
			return fmt.Errorf("cwd, nativeId and prompt or attachments required")
		}
		if c.Title != "" || len(c.Prompt) > MaxPiPromptBytes || strings.ContainsAny(c.Prompt, "\x00") {
			return fmt.Errorf("invalid prompt")
		}
		if err := ValidatePiPromptAttachments(c.Attachments); err != nil {
			return err
		}
		if len(c.NativeID) > MaxPiNativeIDBytes || strings.ContainsAny(c.NativeID, "\x00\n\r\t /\\") {
			return fmt.Errorf("nativeId contains invalid characters")
		}
		if c.ProviderID != "" || c.ModelID != "" {
			return fmt.Errorf("model fields not allowed")
		}
	case PiOpModelSet:
		if c.Cwd == "" || c.NativeID == "" {
			return fmt.Errorf("cwd and nativeId required")
		}
		if c.Title != "" || c.Prompt != "" || len(c.NativeID) > MaxPiNativeIDBytes || strings.ContainsAny(c.NativeID, "\x00\n\r\t /\\") {
			return fmt.Errorf("invalid model.set scope")
		}
		if err := (PiModelRef{ProviderID: c.ProviderID, ModelID: c.ModelID, ThinkingLevel: c.ThinkingLevel}).Validate(); err != nil {
			return err
		}
	case PiOpApprovalHistory:
		if c.Cwd == "" || c.NativeID == "" || c.Offset < 0 || c.Limit < 1 || c.Limit > MaxPiApprovalHistoryItems {
			return fmt.Errorf("invalid approval.history request")
		}
		if c.Title != "" || c.Prompt != "" || c.ProviderID != "" || c.ModelID != "" || c.ThinkingLevel != "" || c.ApprovalID != "" || c.Decision != "" || len(c.NativeID) > MaxPiNativeIDBytes || strings.ContainsAny(c.NativeID, "\x00\n\r\t /\\") {
			return fmt.Errorf("invalid approval.history scope")
		}
	case PiOpApprovalRespond:
		if c.Cwd == "" || c.NativeID == "" || c.ApprovalID == "" || c.Decision == "" {
			return fmt.Errorf("cwd, nativeId, approvalId and decision required")
		}
		if c.Title != "" || c.Prompt != "" || c.ProviderID != "" || c.ModelID != "" || len(c.NativeID) > MaxPiNativeIDBytes || strings.ContainsAny(c.NativeID, "\x00\n\r\t /\\") {
			return fmt.Errorf("invalid approval.respond scope")
		}
		if err := validatePiApprovalID(c.ApprovalID); err != nil {
			return err
		}
		if err := validatePiApprovalDecision(c.Decision); err != nil {
			return err
		}
		if err := ValidatePiApprovalNote(c.Note); err != nil {
			return err
		}
		if err := ValidatePiApprovalAnswers(c.Answers); err != nil {
			return err
		}
	default:
		return fmt.Errorf("unsupported operation: %s", c.Operation)
	}
	if c.Operation != PiOpModelSet && (c.ProviderID != "" || c.ModelID != "" || c.ThinkingLevel != "") {
		return fmt.Errorf("model fields not allowed")
	}
	if c.Operation != PiOpApprovalRespond && (c.ApprovalID != "" || c.Decision != "" || c.Note != "" || len(c.Answers) > 0) {
		return fmt.Errorf("approval fields not allowed")
	}
	if c.Operation != PiOpApprovalHistory && (c.Offset != 0 || c.Limit != 0) {
		return fmt.Errorf("pagination fields not allowed")
	}
	if c.Operation != PiOpChatReplay && c.Replay != nil {
		return fmt.Errorf("replay cursor not allowed")
	}
	if c.Operation != PiOpChatHistory && c.AfterMessageID != "" {
		return fmt.Errorf("afterMessageId not allowed")
	}
	if c.Operation != PiOpSessionFork && c.MessageID != "" {
		return fmt.Errorf("messageId not allowed")
	}
	if c.Operation != PiOpChatPrompt && len(c.Attachments) > 0 {
		return fmt.Errorf("attachments not allowed")
	}
	if c.Cwd != "" && !isCleanWirePath(c.Cwd) {
		return fmt.Errorf("cwd must be absolute and clean")
	}
	return nil
}

func (p PiProject) Validate() error {
	if !isCleanWirePath(p.Cwd) {
		return fmt.Errorf("cwd must be absolute and clean")
	}
	return nil
}

func (s PiSession) Validate() error {
	if s.NativeID == "" {
		return fmt.Errorf("nativeId required")
	}
	if s.Backend != "" {
		if err := ValidateBackendID(s.Backend); err != nil {
			return err
		}
	}
	if len(s.NativeID) > MaxPiNativeIDBytes {
		return fmt.Errorf("nativeId too long")
	}
	if strings.ContainsAny(s.NativeID, "\x00\n\r\t /\\") {
		return fmt.Errorf("nativeId contains invalid characters")
	}
	if !isCleanWirePath(s.Cwd) {
		return fmt.Errorf("cwd must be absolute and clean")
	}
	if strings.ContainsAny(s.Title, "\x00\n\r\t") {
		return fmt.Errorf("title contains invalid characters")
	}
	if len(s.Title) > MaxPiTitleBytes {
		return fmt.Errorf("title too long")
	}
	if s.MessageCount < 0 || s.MessageCount > MaxPiMessageCount {
		return fmt.Errorf("messageCount out of range")
	}
	if s.SizeBytes != nil && (*s.SizeBytes < 0 || *s.SizeBytes > MaxPiSessionSizeBytes) {
		return fmt.Errorf("sizeBytes out of range")
	}
	if len(s.Commands) > MaxPiCommands {
		return fmt.Errorf("too many pi commands")
	}
	seenCommands := make(map[string]struct{}, len(s.Commands))
	for _, command := range s.Commands {
		if err := command.Validate(); err != nil {
			return err
		}
		if _, duplicate := seenCommands[command.Name]; duplicate {
			return fmt.Errorf("duplicate pi command")
		}
		seenCommands[command.Name] = struct{}{}
	}
	if s.CreatedAt == "" {
		return fmt.Errorf("createdAt required")
	}
	if _, err := time.Parse(time.RFC3339Nano, s.CreatedAt); err != nil {
		return fmt.Errorf("createdAt invalid: %w", err)
	}
	if s.ModifiedAt == "" {
		return fmt.Errorf("modifiedAt required")
	}
	if _, err := time.Parse(time.RFC3339Nano, s.ModifiedAt); err != nil {
		return fmt.Errorf("modifiedAt invalid: %w", err)
	}
	// SDK 的消息活动时间可能早于会话头创建时间；保留两者，避免伪造新活动。
	// 这里只校验时间格式，不要求两个不同来源的时间满足先后关系。
	return nil
}

// UnmarshalJSON decodes a PiSession with strict scalar presence so that a
// sidecar result missing or nulling nativeId/cwd/title/messageCount/
// createdAt/modifiedAt/persisted/active is rejected rather than silently
// decoded to zero values. Required fields are read through pointers to detect
// absence/null. Unknown fields are rejected (DisallowUnknownFields) so
// case-variant aliases like "NativeId" fail. Duplicate keys are rejected, and a
// true EOF is required after the single object so callers on both Agent and
// Cloud benefit from one centralized rule.
// piSessionRaw is the strict intermediate decode shape for PiSession. Every
// field is a pointer so absence/null is detectable; DisallowUnknownFields
// rejects case-variant aliases (e.g. "NativeId").
type piSessionRaw struct {
	NativeID     *string      `json:"nativeId"`
	Backend      *string      `json:"backend"`
	Cwd          *string      `json:"cwd"`
	Title        *string      `json:"title"`
	MessageCount *int         `json:"messageCount"`
	SizeBytes    *int64       `json:"sizeBytes"`
	CreatedAt    *string      `json:"createdAt"`
	ModifiedAt   *string      `json:"modifiedAt"`
	Persisted    *bool        `json:"persisted"`
	Active       *bool        `json:"active"`
	Commands     *[]PiCommand `json:"commands"`
}

func (s *PiSession) UnmarshalJSON(data []byte) error {
	// Exact-case, duplicate-safe key enforcement: encoding/json matches field
	// names case-insensitively, so "NativeId" would otherwise silently bind to
	// nativeId. We scan the top-level object's keys ourselves, require each to
	// be exactly one of the known fields, and reject both duplicates and
	// case-variant aliases up front.
	if err := checkExactSessionKeys(data); err != nil {
		return err
	}
	var raw piSessionRaw
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&raw); err != nil {
		return err
	}
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); err != nil {
		if errors.Is(err, io.EOF) {
			return s.assignFromRaw(&raw)
		}
		return err
	}
	return fmt.Errorf("trailing data after PiSession value")
}

// piSessionFieldNames is the exact set of JSON object keys a PiSession may
// carry. Case matters: a case-variant like "NativeId" is not in this set.
var piSessionFieldNames = map[string]bool{
	"nativeId":     true,
	"backend":      true,
	"cwd":          true,
	"title":        true,
	"messageCount": true,
	"sizeBytes":    true,
	"createdAt":    true,
	"modifiedAt":   true,
	"persisted":    true,
	"active":       true,
	"commands":     true,
}

// checkExactSessionKeys scans the top-level JSON object of data and requires
// every key to be an exact, non-duplicated member of piSessionFieldNames.
// Nested/scalar values are skipped. Malformed input is reported as clean so the
// real decoder surfaces the underlying error.
func checkExactSessionKeys(data []byte) error {
	return checkExactObjectKeys(data, "PiSession", piSessionFieldNames)
}

func checkExactObjectKeys(data []byte, typeName string, allowed map[string]bool) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	tok, err := dec.Token()
	if err != nil {
		return nil
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil
	}
	seen := make(map[string]struct{})
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil
		}
		if !allowed[key] {
			return fmt.Errorf("%s unexpected or case-variant key %q", typeName, key)
		}
		if _, dup := seen[key]; dup {
			return fmt.Errorf("%s duplicate key %q", typeName, key)
		}
		seen[key] = struct{}{}
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return nil
		}
	}
	return nil
}

func decodeExactJSONValue(data []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); errors.Is(err, io.EOF) {
		return nil
	} else if err != nil {
		return err
	}
	return fmt.Errorf("trailing data after JSON value")
}

func (s *PiSession) assignFromRaw(raw *piSessionRaw) error {
	if raw.NativeID == nil || raw.Cwd == nil || raw.Title == nil ||
		raw.MessageCount == nil || raw.CreatedAt == nil || raw.ModifiedAt == nil ||
		raw.Persisted == nil || raw.Active == nil {
		return fmt.Errorf("PiSession missing or null required field")
	}
	s.NativeID = *raw.NativeID
	s.Backend = ""
	if raw.Backend != nil {
		s.Backend = *raw.Backend
	}
	s.Cwd = *raw.Cwd
	s.Title = *raw.Title
	s.MessageCount = *raw.MessageCount
	s.SizeBytes = raw.SizeBytes
	s.CreatedAt = *raw.CreatedAt
	s.ModifiedAt = *raw.ModifiedAt
	s.Persisted = *raw.Persisted
	s.Active = *raw.Active
	s.Commands = nil
	if raw.Commands != nil {
		s.Commands = *raw.Commands
	}
	return s.Validate()
}

// hasDuplicateJSONKeys reports whether any object within body contains a
// repeated key. Malformed input is reported as clean (the strict decode
// surfaces the real error). Mirrors the framing-layer check in the Agent.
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
