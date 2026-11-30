import type { BROKER_TOOL_NAMES, CHAT_TOOL_NAMES } from './constants.js'

export interface SidecarCapabilities {
  health: boolean
  chat: boolean
  events: boolean
  direct: boolean
  modelCatalog: boolean
  modelSelection: boolean
  modelInvocation: boolean
  readOnlyTools: boolean
  workspaceMutationTools: boolean
  toolApprovals: boolean
  projects: boolean
  sessionCatalog: boolean
  sessionCreate: boolean
  sessionClose: boolean
  multiProject: boolean
  sdkPackage: string
  sdkVersion: string
  protocolVersion: string
}

export type SidecarOperation =
  | 'project.list'
  | 'session.list'
  | 'session.create'
  | 'session.get'
  | 'session.close'
  | 'session.delete'
  | 'session.fork'
  | 'session.clone'
  | 'session.name.regenerate'
  | 'chat.history'
  | 'chat.prompt'
  | 'chat.cancel'
  | 'chat.compact'
  | 'chat.subscribe'
  | 'chat.unsubscribe'
  | 'model.list'
  | 'model.catalog'
  | 'model.set'
  | 'approval.review'
  | 'limits.set'
  | 'diagnostics.capabilities'
  | 'diagnostics.health'

export interface PiProjectResult {
  cwd: string
  modifiedAt?: string
}

export interface PiSessionResult {
  nativeId: string
  cwd: string
  title: string
  messageCount: number
  // Pi 端持久化会话文件的大小；文件尚未落盘时为 0。
  sizeBytes: number
  createdAt: string
  modifiedAt: string
  persisted: boolean
  active: boolean
}

// PiSessionForkResult 返回新分支会话和原用户消息文本。text 由 Web 预填输入框，
// 不改变源会话。
export interface PiSessionForkResult {
  session: PiSessionResult
  text: string
}

export interface PiSessionStatusRef {
  sessionId: string
  cwd: string
  status: 'busy' | 'idle'
  // 标题与时间戳让 Cloud 直接组装项目目录，无需再次读取设备（ADR-0113）。
  title?: string
  createdAt?: string
  modifiedAt?: string
}

export type Frame =
  | { kind: 'ready'; version: string; sdkVersion: string; capabilities: SidecarCapabilities; protocolVersion: string }
  | { kind: 'diagnostic'; event: 'ready_stage'; readyStage: ReadyStage; outcome: ReadyStageOutcome }
  | { kind: 'result'; id: string; ok: boolean; status: number; body?: unknown; error?: string }
  | { kind: 'event'; event: string; body?: unknown }
  | { kind: 'error'; id?: string; error: string }

export type ReadyStage = 'sdk_import' | 'sdk_validate' | 'model_runtime_create' | 'ready_write'

export type ReadyStageOutcome = 'started' | 'succeeded' | 'failed'

export interface PiPromptAttachment {
  name: string
  mime: string
  dataBase64: string
}

export interface PiPromptImage {
  type: 'image'
  data: string
  mimeType: string
}

export interface AgentSessionRuntimeLike {
  session: {
    id?: string
    sessionId?: string
    state?: { messages?: unknown[]; streamingMessage?: unknown }
    subscribe?(listener: (event: { type: string; message?: unknown }) => void): () => void
    model?: unknown
    getContextUsage?(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined
    thinkingLevel?: PiThinkingLevel
    modelRuntime?: {
      getAvailableSnapshot(): readonly unknown[]
      complete?(model: unknown, context: { systemPrompt?: string; messages: unknown[] }, options?: { signal?: AbortSignal; maxTokens?: number; transformHeaders?: (headers: Record<string, string | null>) => Promise<Record<string, string | null>> }): Promise<unknown>
      completeSimple?(model: unknown, context: { systemPrompt?: string; messages: unknown[] }, options?: { signal?: AbortSignal; maxTokens?: number; reasoning?: PiThinkingLevel; transformHeaders?: (headers: Record<string, string | null>) => Promise<Record<string, string | null>> }): Promise<unknown>
    }
    extensionRunner?: {
      emitBeforeProviderHeaders(headers: Record<string, string | null>): Promise<Record<string, string | null>>
    }
    setModel?(model: unknown): Promise<void>
    setThinkingLevel?(level: PiThinkingLevel): void
    prompt?(text: string, options?: { expandPromptTemplates?: boolean; images?: PiPromptImage[]; preflightResult?: (accepted: boolean) => void }): Promise<void>
    compact?(): Promise<unknown>
    abortCompaction?(): void
    isCompacting?: boolean
    abort(): Promise<void>
  }
  dispose(): Promise<void>
}

export interface PiModelResult {
  providerId: string
  providerName?: string
  modelId: string
  name?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoning?: boolean
}

export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface PiModelRef {
  providerId: string
  modelId: string
  thinkingLevel?: PiThinkingLevel
}

export interface PiToolCallResult {
  id: string
  name: typeof CHAT_TOOL_NAMES[number]
  input: Record<string, unknown>
  status: 'running' | 'completed' | 'error'
  output?: string
}

export interface ActiveEntry {
  runtime: AgentSessionRuntimeLike
  nativeId: string
  cwd: string
  projectId: string
  title: string
  titleFromSdk: boolean
  createdAt: string
  modifiedAt: string
  messageCount: number
  persisted: boolean
  manager: SessionManagerInstance
  chatReady: boolean
  chatRun?: Promise<void>
  sessionFile: string | undefined
  sessionVersion: string | null
  refreshRun?: Promise<boolean>
  metadataRun?: Promise<PersistedSessionSummary | undefined>
  runtimeTransition?: Promise<void>
  // 已完成助手生成的速度数据，按消息时间戳保存。当前进程的 message_end
  // 测量优先；加载旧会话时用 session entry 时间戳补全，保留每一轮而不是只剩最后一轮。
  generationSpeeds?: Map<number, { outputTokens: number; elapsedMs: number }>
  generationSpeedsHydrated?: boolean
  closing: boolean
    unsubscribeChat?: () => void
}

export interface ChatSnapshot {
    messages: PiChatMessage[]
    status: 'busy' | 'idle'
    sequence: number
    contextUsage: PiContextUsageSnapshot | null
    anchorFound: boolean
    truncated: boolean
    // 原始可见窗口的起点与源记录数，只供增量事件使用，不上线。
    sourceOffset: number
    sourceLength: number
}

export interface ChatDeltaState {
    ids: string[]
    hashes: Map<string, string>
    lastId: string
    sourceLength: number
}

export interface ChatDelta {
    resync: boolean
    baseMessageId?: string
    messages: PiChatMessage[]
    removals: string[]
    nextState: ChatDeltaState
}

// PiContextUsageSnapshot is the public context-usage shape. tokens is null when
// the SDK cannot estimate it (e.g. right after compaction).
export interface PiContextUsageSnapshot {
    tokens: number | null
    contextWindow: number
}

export interface SessionEntryLike {
  id: string
  parentId: string | null
  type: string
  timestamp?: string
  summary?: string
  message?: { role?: string; content?: unknown; timestamp?: number }
}

export interface SessionManagerInstance {
  list(cwd: string): Promise<SessionInfo[]>
  getSessionId(): string
  getCwd(): string
  getSessionFile?(): string | undefined
  getSessionDir?(): string
  getSessionName?(): string | undefined
  getLeafId?(): string | null
  getEntry?(id: string): SessionEntryLike | undefined
  buildContextEntries?(): SessionEntryLike[]
  createBranchedSession?(leafId: string): string | undefined
  newSession?(options?: { parentSession?: string }): string | undefined
  appendSessionInfo(name: string): string
}

export interface SessionManagerStatic {
  create(cwd: string, sessionDir?: string): SessionManagerInstance
  open(path: string, sessionDir?: string, cwdOverride?: string): SessionManagerInstance
  inMemory?(cwd?: string): SessionManagerInstance
  list(cwd: string): Promise<SessionInfo[]>
  listAll(onProgress?: (loaded: number, total: number) => void): Promise<SessionInfo[]>
}

export interface CreateAgentSessionServicesOptions {
  cwd: string
  agentDir?: string
  modelRuntime?: unknown
  modelRuntimeSignal?: unknown
  resourceLoaderOptions?: Record<string, unknown>
}

export interface SdkModule {
  VERSION: string
  SessionManager: SessionManagerStatic
  ModelRuntime: { create(opts?: Record<string, unknown>): Promise<unknown> }
  getAgentDir(): string
  createAgentSessionServices(options: CreateAgentSessionServicesOptions): Promise<unknown>
  createAgentSessionFromServices(options: { services: unknown; sessionManager: unknown; sessionStartEvent?: unknown; noTools?: 'all'; tools?: string[]; customTools?: unknown[] }): Promise<{ session: { sessionId?: string; abort(): Promise<void>; bindExtensions(bindings: { mode: 'json' }): Promise<void>; getActiveToolNames(): string[]; setActiveToolsByName(names: string[]): void }; dispose?: () => Promise<void> }>
  createAgentSessionRuntime(createRuntime: (options: { cwd: string; agentDir: string; sessionManager: unknown; sessionStartEvent?: unknown }) => Promise<{ session: { id?: string; abort(): Promise<void> }; dispose(): Promise<void>; services: unknown; diagnostics: unknown }>, options: { cwd: string; agentDir: string; sessionManager: unknown; sessionStartEvent?: unknown }): Promise<unknown>
  createReadTool(cwd: string): ReadOnlyToolLike
  createGrepTool(cwd: string, options?: Record<string, unknown>): ReadOnlyToolLike
  createFindTool(cwd: string): ReadOnlyToolLike
  createLsTool(cwd: string, options?: Record<string, unknown>): ReadOnlyToolLike
  createWriteTool(cwd: string): ReadOnlyToolLike
  createEditTool(cwd: string): ReadOnlyToolLike
  createBashTool(cwd: string): ReadOnlyToolLike
}

export interface ReadOnlyToolLike {
  name: string
  label: string
  description: string
  parameters: unknown
  execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: (result: unknown) => void): Promise<unknown>
}

export type BrokerToolName = typeof BROKER_TOOL_NAMES[number]

export type BrokerToolInput = Record<string, unknown>

export interface ToolRequestFrame {
  kind: 'tool_request'
  id: string
  sessionId: string
  cwd: string
  tool: BrokerToolName
  input: BrokerToolInput
}

export interface ToolCancelFrame {
  type: 'tool_cancel'
  id: string
}

export interface ToolRuntimeRef {
  sessionId?: string
}

export interface BrokerToolResult {
  output: string
  note: string
}

export interface PendingToolRequest {
  resolve(result: BrokerToolResult): void
  reject(error: Error): void
  removeAbortListener(): void
}

export type FixedToolErrorCode = 'invalid_tool_input' | 'approval_expired' | 'approval_rejected' | 'tool_timed_out' | 'tool_broker_unavailable' | 'tool_broker_busy' | 'tool_canceled' | 'tool_failed' | 'tool_broker_shutdown'

export interface SessionInfo {
  path: string
  id: string
  cwd: string
  name?: string
  created: Date
  modified: Date
  messageCount: number
  firstMessage: string
  allMessagesText: string
}

export interface SessionFileSnapshot {
  version: string
}

export interface PersistedSessionSummary {
  session: PiSessionResult
  durableTitle: boolean
}

export interface PiChatMessageError {
  // error 表示生成失败；length 表示模型未完成就停止（上下文或输出上限）。
  reason: 'error' | 'length'
  // 限长且已擦除 cwd 的说明文本，可能缺省。
  message?: string
}

export interface PiChatMessage {
  id: string
  // compaction 是 Pi 上下文压缩后插入的摘要消息，不是用户或助手发言。
  role: 'user' | 'assistant' | 'compaction'
  text?: string
  // 助手可见的思考正文；加密 thinking signature 不进入协议。
  thinking?: string
  tools?: PiToolCallResult[]
  createdAt: string
  // 压缩前被摘要的上下文 token 数，仅 compaction 消息可能携带。
  tokensBefore?: number
  // 生成用量与实测速度，仅助手消息可能携带；无法可靠计时时省略速度。
  outputTokens?: number
  outputTokensPerSecond?: number
  // 失败或截断的助手回复可以携带错误元数据，可选。
  error?: PiChatMessageError
}
// PiSideOperationLimits is the live slot-pool configuration for approval.review
// and model.catalog. The object is mutable: limits.set replaces its values and
// readLines reads them for every acquisition.
export interface PiSideOperationLimits {
  maxConcurrent: number
  maxQueued: number
}
