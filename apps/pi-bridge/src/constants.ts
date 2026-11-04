import { sep } from 'node:path'

export const sepAlt = sep === '/' ? '\\' : '/'

export const SIDE_PROTOCOL_VERSION = 'pi-bridge.v12'

export const EXPECTED_SDK_VERSION = '0.84.1'

export const EXPECTED_SDK_PACKAGE = '@earendil-works/pi-coding-agent'

// MAX_LINE_BYTES bounds an input line read from stdin. It mirrors the Go side's
// scanner budget (protocol.MaxSessionCatalogBodyBytes plus bounded frame
// overhead) so the two stay aligned; it is deliberately below the general
// response body limit.
export const MAX_LINE_BYTES = (8 << 20) + (64 << 10)

// MAX_RESULT_LINE_BYTES bounds a serialized result line written to stdout. A
// result frame exceeding this is replaced with a small correlated error frame
// rather than emitting a line the reader's scanner would reject.
export const MAX_RESULT_LINE_BYTES = (8 << 20) + (64 << 10)

export const MAX_PENDING_OUTPUT_BYTES = 64 << 20

export const MAX_PENDING_OUTPUT_FRAMES = 128

export const MAX_CHAT_TEXT_BYTES = 32 << 10

// Prompt attachments mirror the Go protocol bounds. The bridge repeats them so
// a stale Agent cannot bypass the relay checks.
export const MAX_PROMPT_ATTACHMENTS = 4

export const MAX_PROMPT_ATTACHMENT_BYTES = 4 << 20

export const MAX_PROMPT_ATTACHMENT_FILE_BYTES = 2 << 20

export const MAX_PROMPT_ATTACHMENT_TEXT_BYTES = 128 << 10

export const MAX_PROMPT_ATTACHMENT_NAME_BYTES = 255

// thinking 正文与聊天文本共用 32 KiB 上限，与 Go 协议包的 MaxPiThinkingBytes 对齐。
export const MAX_CHAT_THINKING_BYTES = 32 << 10

// 与 Go 协议包的 MaxPiMessageErrorBytes 保持一致。
export const MAX_MESSAGE_ERROR_BYTES = 2048

export const MAX_TOOL_FILE_BYTES = 4 << 20

export const MAX_TOOL_TRANSCRIPT_BYTES = 128 << 10

export const MAX_CHAT_HISTORY_MESSAGES = 1000

export const MAX_CHAT_HISTORY_DELTA_MESSAGES = 500

export const MAX_CHAT_HISTORY_SOURCE_RECORDS = 4000

// Context usage bounds mirror the Go protocol package so an out-of-range SDK
// value is dropped instead of failing relay validation.
export const MAX_CONTEXT_WINDOW_TOKENS = 1 << 24

export const MAX_CONTEXT_TOKENS = 1 << 26

export const MAX_MESSAGE_CONTENT_PARTS = 128

export const MAX_MODELS = 4096

export const MAX_PROVIDER_ID_BYTES = 128

export const MAX_MODEL_ID_BYTES = 512

export const MAX_MODEL_NAME_BYTES = 256

export const MAX_MODEL_TOKEN_LIMIT = 0x7fffffff

export const MAX_TOOL_CALLS_PER_MESSAGE = 32

export const MAX_TOOL_INPUT_BYTES = 16 << 10

export const MAX_TOOL_OUTPUT_BYTES = 32 << 10
// 与 protocol.MaxPiApprovalNoteBytes 保持一致。
export const MAX_TOOL_NOTE_BYTES = 1024

export const MAX_TOOL_COMMAND_BYTES = 4096

export const READ_ONLY_TOOL_NAMES = ['read', 'grep', 'find', 'ls'] as const

export const CHAT_TOOL_NAMES = ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash'] as const

export const BROKER_TOOL_NAMES = ['read', 'write', 'edit', 'bash'] as const

export const MAX_PENDING_TOOL_REQUESTS = 32

export const MAX_TOOL_CONTENT_BYTES = 1 << 20

export const MIN_BASH_TIMEOUT_SECONDS = 1

export const DEFAULT_BASH_TIMEOUT_SECONDS = 2 * 60

export const MILLISECONDS_PER_SECOND = 1000

export const SAFE_BROKER_RESULT_ERROR_CODES: ReadonlySet<string> = new Set([
    'approval_expired',
    'approval_rejected',
    'tool_timed_out',
    'tool_canceled',
    'tool_broker_unavailable',
    'tool_broker_busy',
    'tool_failed',
])

export const EXTERNAL_SESSION_POLL_MS = 1000

export const CHAT_UPDATE_THROTTLE_MS = 100

export const MAX_SESSION_STATUS_INDEX_ENTRIES = 1000

// 会话索引扫描周期。Cloud 直接从推送结果组装项目目录，扫描只在本机进行
// （ADR-0113）。它只在有事件订阅时运行。
export const SESSION_INDEX_SCAN_MS = 20_000
// The Agent can reconfigure the side-operation pool at runtime through
// limits.set. These values are the defaults of a standalone bridge; the Agent
// validates the same bounds before it sends a replacement.
export const MIN_SIDE_OPERATION_CONCURRENCY = 1

export const MAX_SIDE_OPERATION_CONCURRENCY = 64

export const MIN_SIDE_OPERATION_QUEUE = 1

export const MAX_SIDE_OPERATION_QUEUE = 256

export const MAX_CONCURRENT_SIDE_REQUESTS = 10

export const MAX_QUEUED_SIDE_REQUESTS = 32
