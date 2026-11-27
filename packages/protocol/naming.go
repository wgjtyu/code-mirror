package protocol

// Coding* 是 Pi* 类型的通用别名（ADR-0166 阶段 1）。它们与 Pi* 完全等价，
// 不改变线缆格式。新代码应优先使用 Coding*，旧代码保持兼容。
type (
	CodingSession            = PiSession
	CodingSessionResult      = PiSessionResult
	CodingSessionListResults = PiSessionListResults
	CodingSessionCloseResult = PiSessionCloseResult
	CodingSessionStatusRef   = PiSessionStatusIndexRef
	CodingSessionStatusEvent = PiSessionStatusIndexEvent
	CodingAgentCommand       = PiAgentCommand
	CodingChatEvent          = PiChatEvent
	CodingChatMessage        = PiChatMessage
	CodingChatHistoryResult  = PiChatHistoryResult
	CodingToolCall           = PiToolCall
	CodingApproval           = PiApproval
	CodingApprovalEvent      = PiApprovalEvent
	CodingApprovalListResult = PiApprovalListResult
	CodingModel              = PiModel
	CodingModelRef           = PiModelRef
	CodingModelListResult    = PiModelListResult
	CodingCommand            = PiCommand
	CodingContextUsage       = PiContextUsage
)
