import { createHash, randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { BROKER_TOOL_NAMES, CHAT_UPDATE_THROTTLE_MS, SIDE_PROTOCOL_VERSION, EXTERNAL_SESSION_POLL_MS, MAX_CHAT_HISTORY_DELTA_MESSAGES, MAX_CONCURRENT_SIDE_REQUESTS, MAX_QUEUED_SIDE_REQUESTS, MAX_SESSION_STATUS_INDEX_ENTRIES, SESSION_INDEX_SCAN_MS } from './constants.js'
import { ApprovalReviewInvocationError, ApprovalReviewResponseError, ChatCompactError, ModelOperationError, PromptAttachmentError, SessionBranchError } from './errors.js'
import { activeKey, badRequest, hasExactKeys, hasOnlyKeys, notAvailable, optionalStringParam, stringParam } from './util.js'
import type { OperationResult } from './util.js'
import { readContextUsage } from './context-usage.js'
import { selectChatDeltaBase } from './chat-delta.js'
import { validModelId, validProviderId, validThinkingLevel } from './models.js'
import { SidecarSessionCatalog } from './session-catalog.js'
import { writeFrame } from './frame-writer.js'
import { validSideOperationLimits } from './limits.js'
import { parsePromptAttachments } from './prompt-attachments.js'
import type { BrokerToolName, ChatDelta, ChatDeltaState, ChatSnapshot, Frame, PiChatMessage, PiSessionResult, PiSessionStatusRef, PiSideOperationLimits, SidecarCapabilities } from './types.js'

// cmdiag 前缀的诊断行由 Agent 转发到自身日志。它只包含 id、计数和原因，
// 永远不包含消息正文。总量有上限，避免故障时刷爆 stderr。
const BRIDGE_DIAG_PREFIX = 'cmdiag '
const BRIDGE_DIAG_LIMIT = 4000
const BRIDGE_DIAG_WINDOW_MS = 1000
let bridgeDiagBudget = BRIDGE_DIAG_LIMIT
const bridgeDiagLast = new Map<string, number>()

function writeBridgeDiag(event: string, fields: Record<string, unknown>): void {
    if (bridgeDiagBudget <= 0) return
    bridgeDiagBudget -= 1
    try {
        process.stderr.write(`${BRIDGE_DIAG_PREFIX}${JSON.stringify({ event, ...fields })}\n`)
    } catch {
        // stderr 不可用时诊断失败不能影响主流程。
    }
}

// diagEvery 对同一个 key 限速，避免流式更新产生大量重复诊断。
function diagEvery(key: string, event: string, fields: Record<string, unknown>, windowMs = BRIDGE_DIAG_WINDOW_MS): void {
    const now = Date.now()
    const last = bridgeDiagLast.get(key) ?? 0
    if (now - last < windowMs) return
    bridgeDiagLast.set(key, now)
    if (bridgeDiagLast.size > 256) bridgeDiagLast.clear()
    writeBridgeDiag(event, fields)
}

export class PiBridge {
  private readonly caps: SidecarCapabilities
  private readonly catalog: SidecarSessionCatalog
  private readonly eventEpoch = randomBytes(24).toString('base64url')
  // sideOperationLimits is the live slot-pool configuration shared with
  // readLines. limits.set mutates this object in place so every later
  // acquisition observes the new bounds.
  readonly sideOperationLimits: PiSideOperationLimits = {
    maxConcurrent: MAX_CONCURRENT_SIDE_REQUESTS,
    maxQueued: MAX_QUEUED_SIDE_REQUESTS,
  }
  private readonly sideOperationLimitListeners = new Set<() => void>()

  // watchSideOperationLimits registers a listener that fires after limits.set
  // changes the pool bounds, so readLines can admit waiters into newly opened
  // slots without waiting for a running operation to finish. It returns an
  // unsubscribe function.
  watchSideOperationLimits(listener: () => void): () => void {
    this.sideOperationLimitListeners.add(listener)
    return () => { this.sideOperationLimitListeners.delete(listener) }
  }
    private readonly pendingChatUpdates = new Map<string, {
        timer?: ReturnType<typeof setTimeout>
        queued: boolean
        dirty: boolean
        status: 'busy' | 'idle'
    }>()
    // 事件编号只在真正发送事件时递增；HTTP 读取不推进它，因此不会造成假漏检。
    private readonly chatEventIDs = new Map<string, number>()
    // 每个会话上一次已发送的消息 id、内容哈希和源记录数；用于计算事件增量。
    private readonly chatDeltaStates = new Map<string, ChatDeltaState>()
    // 订阅者提供的一次性基线，按会话保存，使用一次后删除。
    private readonly pendingChatBaselines = new Map<string, string>()
  private readonly eventSubscriptions = new Set<string>()
  private readonly sessionEventGenerations = new Map<string, number>()
  private readonly closedSessions = new Set<string>()
  private statusIndexSequence = 0
  // 上一次已发送的状态索引内容。内容不变时不重发，避免每个聊天更新都推送整份索引。
  private lastStatusIndexSignature = ''
  private statusUpdateForced = false
  private eventTail = Promise.resolve()
    private statusUpdateQueued = false
    private statusUpdateDirty = false
  private externalSessionPoll: ReturnType<typeof setInterval> | undefined
  private externalSessionPollRun: Promise<void> | undefined
  // knownRoots 是 Cloud 访问过的项目根目录。索引按这些根扫描磁盘，才能发现
  // 从终端新建、桥接尚未打开的会话。
  private readonly knownRoots = new Set<string>()
  // indexRefs 是最近一次完整会话索引，作为状态索引推送的内容来源。
  private indexRefs = new Map<string, PiSessionStatusRef>()
  // autoNameRuns 按会话去重自动命名，避免多个完成事件重复调用模型。
  private readonly autoNameRuns = new Map<string, Promise<void>>()
  private indexScanTimer: ReturnType<typeof setInterval> | undefined
  private indexScanRun: Promise<void> | undefined

    constructor(sdkVersion: string, sdkPackage: string, catalog: SidecarSessionCatalog, chat = false, private readonly writeEvent: (frame: Frame) => void | Promise<void> = writeFrame) {
    this.catalog = catalog
    this.catalog.setChatUpdateListener((sessionId, cwd) => this.queueChatReplacement(sessionId, cwd, 'busy', false))
    this.caps = {
      health: true,
      chat,
      events: true,
      direct: false,
      modelCatalog: chat,
      modelSelection: chat,
      modelInvocation: chat,
      readOnlyTools: chat,
      workspaceMutationTools: chat,
      toolApprovals: chat,
      projects: true,
      sessionCatalog: true,
      sessionCreate: true,
      sessionClose: true,
      multiProject: true,
      sdkPackage,
      sdkVersion,
      protocolVersion: SIDE_PROTOCOL_VERSION,
    }
  }

  get capabilities(): SidecarCapabilities {
    return this.caps
  }

  async dispose(): Promise<void> {
    this.stopExternalSessionPoll()
    this.eventSubscriptions.clear()
    this.catalog.setChatUpdateListener(undefined)
    for (const pending of this.pendingChatUpdates.values()) clearTimeout(pending.timer)
    this.pendingChatUpdates.clear()
    await this.externalSessionPollRun
    await this.eventTail
  }

  async handle(operation: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<OperationResult> {
    try {
      switch (operation) {
        case 'project.list': {
          const roots = this.extractRoots(params)
          for (const root of roots) this.knownRoots.add(root)
          const projects = await this.catalog.listProjects(roots)
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: { projects } }
        }
        case 'session.list': {
          const cwd = optionalStringParam(params, 'cwd')
          if (cwd) this.knownRoots.add(cwd)
          const sessions = await this.catalog.listSessions(cwd)
          return { status: 200, ok: true, body: { sessions } }
        }
        case 'session.create': {
          const cwd = stringParam(params, 'cwd')
          if (!cwd) {
            return badRequest('cwd is required')
          }
          const projectId = stringParam(params, 'projectId')
          const title = stringParam(params, 'title')
          const summary = await this.catalog.createSession({ cwd, projectId, title, signal })
          this.closedSessions.delete(activeKey(cwd, summary.nativeId))
          this.queueStatusIndexReplacement()
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: { session: summary } }
        }
        case 'session.fork': {
          if (!hasExactKeys(params, ['cwd', 'sessionId', 'messageId'])) return badRequest('invalid session.fork params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          const messageId = stringParam(params, 'messageId')
          if (!sessionId || !cwd || !messageId) return badRequest('cwd, sessionId and messageId are required')
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(messageId)) return badRequest('invalid messageId')
          const result = await this.catalog.forkSession({ sessionId, cwd, messageId, signal })
          this.closedSessions.delete(activeKey(result.session.cwd, result.session.nativeId))
          this.queueStatusIndexReplacement()
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: { session: result.session, text: result.text } }
        }
        case 'session.clone': {
          if (!hasExactKeys(params, ['cwd', 'sessionId'])) return badRequest('invalid session.clone params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          if (!sessionId || !cwd) return badRequest('cwd and sessionId are required')
          const summary = await this.catalog.cloneSession({ sessionId, cwd, signal })
          this.closedSessions.delete(activeKey(summary.cwd, summary.nativeId))
          this.queueStatusIndexReplacement()
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: { session: summary } }
        }
        case 'session.get': {
          const sessionId = stringParam(params, 'sessionId')
          if (!sessionId) {
            return badRequest('sessionId is required')
          }
          const cwd = stringParam(params, 'cwd')
          if (!cwd) {
            return badRequest('cwd is required')
          }
          const summary = await this.catalog.getSession({ sessionId, cwd, signal })
          this.closedSessions.delete(activeKey(summary.cwd, sessionId))
          this.queueStatusIndexReplacement()
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: { session: summary } }
        }
        case 'session.close':
        case 'session.delete': {
          const sessionId = stringParam(params, 'sessionId')
          if (!sessionId) {
            return badRequest('sessionId is required')
          }
          const cwd = stringParam(params, 'cwd')
          if (!cwd) {
            return badRequest('cwd is required')
          }
          const key = activeKey(this.catalog.activeEntry(cwd, sessionId)?.cwd || cwd, sessionId)
          this.sessionEventGenerations.set(key, (this.sessionEventGenerations.get(key) || 0) + 1)
          this.closedSessions.add(key)
            clearTimeout(this.pendingChatUpdates.get(key)?.timer)
            this.pendingChatUpdates.delete(key)
          let result: { ok: true; sessionId: string }
          try {
            result = operation === 'session.delete'
              ? await this.catalog.deleteSession({ sessionId, cwd })
              : await this.catalog.closeSession({ sessionId, cwd })
          } catch (err) {
            this.closedSessions.delete(key)
            this.queueStatusIndexReplacement()
            throw err
          }
          // 关闭失败时会话仍存活，增量状态必须保留；只有成功后才清理。
          this.chatEventIDs.delete(key)
          this.chatDeltaStates.delete(key)
          this.pendingChatBaselines.delete(key)
          this.queueStatusIndexReplacement()
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: result }
        }
        case 'session.name.regenerate': {
          if (!hasExactKeys(params, ['cwd', 'sessionId'])) return badRequest('invalid session.name.regenerate params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          if (!sessionId || !cwd) return badRequest('cwd and sessionId are required')
          if (!this.caps.chat) return notAvailable('chat unavailable')
          const summary = await this.catalog.regenerateSessionName({ sessionId, cwd, signal })
          // 标题变化要让 Cloud 的目录快照同步更新。
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: { session: summary } }
        }
        case 'chat.history': {
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          const afterMessageId = stringParam(params, 'afterMessageId')
          if (!sessionId || !cwd) return badRequest('cwd and sessionId are required')
          if (afterMessageId && !/^[A-Za-z0-9_-]{1,128}$/.test(afterMessageId)) {
            return badRequest('invalid afterMessageId')
          }
          if (!this.caps.chat) return notAvailable('chat unavailable')
          this.closedSessions.delete(activeKey(cwd, sessionId))
          // 先读事件基线再取快照：若期间有新事件，客户端的 prevEventId 会不一致，
          // 从而触发一次增量修复，而不是静默跳过。
          const eventId = this.chatEventIDs.get(activeKey(cwd, sessionId)) ?? 0
          const snapshot = await this.catalog.chatHistory({ sessionId, cwd, signal, ...(afterMessageId ? { afterMessageId } : {}) })
            this.queueStatusIndexReplacement()
          return {
            status: 200, ok: true,
            body: {
              messages: snapshot.messages, status: snapshot.status, contextUsage: snapshot.contextUsage,
              anchorFound: snapshot.anchorFound, truncated: snapshot.truncated,
              cursor: { epoch: this.eventEpoch, sequence: snapshot.sequence }, eventId,
            },
          }
        }
        case 'chat.prompt': {
          if (!hasOnlyKeys(params, ['cwd', 'sessionId', 'prompt', 'attachments'])) return badRequest('invalid chat.prompt params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          const prompt = stringParam(params, 'prompt')
          const parsedAttachments = parsePromptAttachments(params.attachments)
          if (parsedAttachments.error) return badRequest(parsedAttachments.error)
          if (!sessionId || !cwd || (!prompt && parsedAttachments.attachments.length === 0)) return badRequest('cwd, sessionId and prompt or attachments are required')
          if (!this.caps.chat) return notAvailable('chat unavailable')
          this.closedSessions.delete(activeKey(cwd, sessionId))
          const result = await this.catalog.chatPrompt({
            sessionId,
            cwd,
            prompt,
            attachments: parsedAttachments.attachments,
            signal,
            onAccepted: () => this.queueChatReplacement(sessionId, cwd, 'busy'),
            onSettled: () => this.queueChatReplacement(sessionId, cwd, 'idle'),
            // 只有完整返回才自动命名；取消或失败的运行留到下一次完成。
            onCompleted: () => this.autoGenerateSessionName(sessionId, cwd),
          })
          return { status: 200, ok: true, body: result }
        }
        case 'chat.cancel': {
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          if (!sessionId || !cwd) return badRequest('cwd and sessionId are required')
          if (!this.caps.chat) return notAvailable('chat unavailable')
          this.closedSessions.delete(activeKey(cwd, sessionId))
          const result = await this.catalog.chatCancel({ sessionId, cwd, signal })
          this.queueChatReplacement(sessionId, cwd, 'idle')
          return { status: 200, ok: true, body: result }
        }
        case 'chat.compact': {
          if (!hasExactKeys(params, ['cwd', 'sessionId'])) return badRequest('invalid chat.compact params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          if (!sessionId || !cwd) return badRequest('cwd and sessionId are required')
          if (!this.caps.chat) return notAvailable('chat unavailable')
          this.closedSessions.delete(activeKey(cwd, sessionId))
          const result = await this.catalog.chatCompact({ sessionId, cwd, signal })
          this.queueChatReplacement(sessionId, cwd, 'idle')
          return { status: 200, ok: true, body: result }
        }
        case 'model.list': {
          if (!this.caps.modelCatalog) return notAvailable('model catalog unavailable')
          if (!hasExactKeys(params, ['cwd', 'sessionId'])) return badRequest('invalid model.list params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          if (!sessionId || !cwd) return badRequest('cwd and sessionId are required')
          return { status: 200, ok: true, body: await this.catalog.modelList({ sessionId, cwd, signal }) }
        }
        case 'model.catalog': {
          if (!this.caps.modelCatalog) return notAvailable('model catalog unavailable')
          if (!hasExactKeys(params, [])) return badRequest('invalid model.catalog params')
          return { status: 200, ok: true, body: await this.catalog.modelCatalog({ signal }) }
        }
        case 'approval.review': {
          if (!this.caps.modelInvocation) return notAvailable('model invocation unavailable')
          const scopeKey = params.tool === 'bash' ? 'command' : 'path'
          const hasTranscript = Object.prototype.hasOwnProperty.call(params, 'transcript')
          const expectedKeys = hasTranscript
              ? ['cwd', 'sessionId', 'providerId', 'modelId', 'tool', 'policy', 'transcript', scopeKey]
              : ['cwd', 'sessionId', 'providerId', 'modelId', 'tool', 'policy', scopeKey]
          if (!hasExactKeys(params, expectedKeys)) return badRequest('invalid approval.review params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          const providerId = stringParam(params, 'providerId')
          const modelId = stringParam(params, 'modelId')
          const tool = params.tool
          const policy = stringParam(params, 'policy')
          const path = optionalStringParam(params, 'path')
          const command = optionalStringParam(params, 'command')
          let transcript: string | undefined
          if (hasTranscript) {
              if (typeof params.transcript !== 'string' || params.transcript.includes('\x00') || Buffer.byteLength(params.transcript, 'utf8') > (24 << 10)) {
                  return badRequest('invalid approval.review transcript')
              }
              transcript = params.transcript
          }
          if (!sessionId || !cwd || !validProviderId(providerId) || !validModelId(modelId) || !BROKER_TOOL_NAMES.includes(tool as BrokerToolName) || policy !== 'balanced-v2') return badRequest('invalid approval.review params')
          if (tool === 'bash' ? !command || command.includes('\x00') || Buffer.byteLength(command, 'utf8') > 8192 : !path || path.includes('\x00') || !isAbsolute(path) || Buffer.byteLength(path, 'utf8') > 4096) return badRequest('invalid approval.review scope')
          return { status: 200, ok: true, body: await this.catalog.approvalReview({ sessionId, cwd, providerId, modelId, tool: tool as BrokerToolName, path, command, policy, ...(hasTranscript ? { transcript } : {}), signal }) }
        }
        case 'limits.set': {
          if (!hasExactKeys(params, ['maxConcurrent', 'maxQueued'])) return badRequest('invalid limits.set params')
          const maxConcurrent = params.maxConcurrent
          const maxQueued = params.maxQueued
          if (typeof maxConcurrent !== 'number' || typeof maxQueued !== 'number' || !validSideOperationLimits({ maxConcurrent, maxQueued })) {
            return badRequest('invalid limits.set values')
          }
          this.sideOperationLimits.maxConcurrent = maxConcurrent
          this.sideOperationLimits.maxQueued = maxQueued
          for (const listener of this.sideOperationLimitListeners) listener()
          return { status: 200, ok: true, body: { maxConcurrent, maxQueued } }
        }
        case 'model.set': {
          if (!this.caps.modelSelection) return notAvailable('model selection unavailable')
          if (!hasExactKeys(params, ['cwd', 'sessionId', 'providerId', 'modelId']) && !hasExactKeys(params, ['cwd', 'sessionId', 'providerId', 'modelId', 'thinkingLevel'])) return badRequest('invalid model.set params')
          const sessionId = stringParam(params, 'sessionId')
          const cwd = stringParam(params, 'cwd')
          const providerId = stringParam(params, 'providerId')
          const modelId = stringParam(params, 'modelId')
          const thinkingLevel = params.thinkingLevel
          if (!sessionId || !cwd || !providerId || !modelId || (thinkingLevel !== undefined && !validThinkingLevel(thinkingLevel))) return badRequest('model.set params are required')
          return { status: 200, ok: true, body: await this.catalog.modelSet({ sessionId, cwd, providerId, modelId, thinkingLevel, signal }) }
        }
        case 'chat.subscribe': {
          const subscriptionId = stringParam(params, 'subscriptionId')
          if (!/^[A-Za-z0-9._:-]{1,128}$/.test(subscriptionId)) {
            return badRequest('valid subscriptionId is required')
          }
          const baselineMessageId = stringParam(params, 'baselineMessageId')
          const baselineSessionId = stringParam(params, 'baselineSessionId')
          const baselineCwd = stringParam(params, 'baselineCwd')
          if (baselineMessageId || baselineSessionId || baselineCwd) {
            if (!baselineMessageId || !baselineSessionId || !baselineCwd
              || !/^[A-Za-z0-9_-]{1,128}$/.test(baselineMessageId)
              || !baselineCwd.startsWith('/') || baselineCwd.length > 4096
              || baselineSessionId.length > 256 || /[\x00\n\r\t /\\]/.test(baselineSessionId)) {
              return badRequest('invalid chat baseline')
            }
            // 订阅者提供的一次性基线；下一次增量使用后丢弃。
            this.pendingChatBaselines.set(activeKey(baselineCwd, baselineSessionId), baselineMessageId)
          }
          const startPolling = this.eventSubscriptions.size === 0
          this.eventSubscriptions.add(subscriptionId)
          writeBridgeDiag('subscribers_changed', { reason: 'subscribed', count: this.eventSubscriptions.size })
          if (startPolling) this.startExternalSessionPoll()
          this.startSessionIndexScan()
          // 新订阅者需要一份完整索引，因此强制发送。
          this.queueStatusIndexReplacement(true)
          void this.refreshSessionIndex()
          return { status: 200, ok: true, body: { subscribed: true } }
        }
        case 'chat.unsubscribe': {
          const subscriptionId = stringParam(params, 'subscriptionId')
          if (!/^[A-Za-z0-9._:-]{1,128}$/.test(subscriptionId)) {
            return badRequest('valid subscriptionId is required')
          }
          this.eventSubscriptions.delete(subscriptionId)
          writeBridgeDiag('subscribers_changed', { reason: 'unsubscribed', count: this.eventSubscriptions.size })
          if (this.eventSubscriptions.size === 0) {
              this.stopExternalSessionPoll()
              this.stopSessionIndexScan()
              this.pendingChatBaselines.clear()
              for (const pending of this.pendingChatUpdates.values()) clearTimeout(pending.timer)
              this.pendingChatUpdates.clear()
          }
          return { status: 200, ok: true, body: { unsubscribed: true } }
        }
        case 'diagnostics.capabilities':
          return { status: 200, ok: true, body: this.caps }
        case 'diagnostics.health':
          return { status: 200, ok: true, body: { status: 'ok', sdkVersion: this.caps.sdkVersion, protocolVersion: this.caps.protocolVersion } }
        default:
          return { status: 501, ok: false, body: { error: 'unsupported operation', operation } }
      }
    } catch (err) {
      if (err instanceof ModelOperationError) return { status: 409, ok: false, body: { error: err.code } }
      if (err instanceof ChatCompactError) return { status: err.status, ok: false, body: { error: err.code } }
      if (err instanceof PromptAttachmentError) return { status: err.status, ok: false, body: { error: err.code } }
      if (err instanceof SessionBranchError) return { status: err.status, ok: false, body: { error: err.code } }
      if (err instanceof ApprovalReviewResponseError) return { status: 502, ok: false, body: { error: err.code } }
      if (err instanceof ApprovalReviewInvocationError) return { status: 502, ok: false, body: { error: err.code } }
      return { status: 500, ok: false, body: { error: (err as Error).message } }
    }
  }

    private queueChatReplacement(sessionId: string, cwd: string, status: 'busy' | 'idle', immediate = true): void {
        if (this.eventSubscriptions.size === 0) {
            diagEvery(`nosub:${cwd}\u0000${sessionId}`, 'chat_emit_skipped', { reason: 'no_subscribers', sessionId, subscribers: 0 })
            return
        }
        const key = activeKey(cwd, sessionId)
        if (this.closedSessions.has(key)) {
            diagEvery(`closed:${key}`, 'chat_emit_skipped', { reason: 'closed_session', sessionId, subscribers: this.eventSubscriptions.size })
            return
        }
        let pending = this.pendingChatUpdates.get(key)
        if (!pending) {
            pending = { queued: false, dirty: false, status }
            this.pendingChatUpdates.set(key, pending)
        }
        pending.status = status
        pending.dirty = true
        if (pending.queued) return
        if (pending.timer && !immediate) return
        clearTimeout(pending.timer)
        pending.timer = undefined
        if (!immediate) {
            pending.timer = setTimeout(() => this.queueChatReplacement(sessionId, cwd, pending.status), CHAT_UPDATE_THROTTLE_MS)
            pending.timer.unref()
            return
        }
        pending.queued = true
        const update = pending
        const generation = this.sessionEventGenerations.get(key) || 0
        const current = () => this.eventSubscriptions.size > 0 && !this.closedSessions.has(key)
            && (this.sessionEventGenerations.get(key) || 0) === generation && this.pendingChatUpdates.get(key) === update
        this.eventTail = this.eventTail.catch(() => undefined).then(async () => {
            if (!current()) return
            update.dirty = false
            try {
                const snapshot = await this.catalog.chatHistory({ sessionId, cwd })
                const delta = this.computeChatDelta(key, snapshot)
                const baseBody = {
                    sessionId, cwd, epoch: this.eventEpoch, sequence: snapshot.sequence,
                    status: snapshot.status, contextUsage: snapshot.contextUsage,
                }
                let body: Record<string, unknown>
                if (delta.resync) {
                    body = { type: 'chat.resync', ...baseBody, messages: [] }
                } else {
                    body = {
                        type: 'chat.delta', ...baseBody,
                        ...(delta.baseMessageId ? { baseMessageId: delta.baseMessageId } : {}),
                        messages: delta.messages, removals: delta.removals,
                    }
                }
                // 安全上限：增量过大时退回 resync，让客户端按本地锚点重取。
                // 预留 64 字节给 eventId/prevEventId。
                if (body.type === 'chat.delta' && Buffer.byteLength(JSON.stringify({ kind: 'event', event: 'pi', body }), 'utf8') > (256 << 10) - 64) {
                    body = { type: 'chat.resync', ...baseBody, messages: [] }
                }
                if (!current()) {
                    diagEvery(`stale:${key}`, 'chat_emit_skipped', { reason: 'update_superseded', sessionId })
                    return
                }
                // 只有真正写入时才消耗事件编号，避免制造假漏检。
                const eventIds = this.nextChatEventIDs(key)
                await this.writeEvent({ kind: 'event', event: 'pi', body: { ...body, ...eventIds } })
                diagEvery(`emit:${key}`, 'chat_emit', {
                    sessionId,
                    type: body.type,
                    sequence: snapshot.sequence,
                    eventId: eventIds.eventId,
                    messages: Array.isArray(body.messages) ? body.messages.length : 0,
                    removals: Array.isArray(body.removals) ? body.removals.length : 0,
                    subscribers: this.eventSubscriptions.size,
                })
                // 写入成功后才推进已发送状态；失败时下一帧会重发本次变化。
                this.commitChatDelta(key, delta.nextState)
            } catch {
                if (!current()) return
                // The resync invalidates every update observed before this
                // write; only events arriving while it is written need a
                // follow-up snapshot.
                update.dirty = false
                const sequence = this.catalog.invalidateChatSnapshot(cwd, sessionId)
                const entry = this.catalog.activeEntry(cwd, sessionId)
                const status = entry?.chatRun ? 'busy' : 'idle'
                const resyncIds = this.nextChatEventIDs(key)
                await this.writeEvent({ kind: 'event', event: 'pi', body: { type: 'chat.resync', sessionId, cwd, epoch: this.eventEpoch, sequence, status, messages: [], contextUsage: readContextUsage(entry?.runtime.session), ...resyncIds } })
                diagEvery(`emit:${key}`, 'chat_emit', { sessionId, type: 'chat.resync', sequence, eventId: resyncIds.eventId, messages: 0, removals: 0, subscribers: this.eventSubscriptions.size })
            }
            this.queueStatusIndexReplacement()
        }).catch(() => {
            // A broken transport cannot deliver content; keep later queue work usable.
        }).finally(() => {
            if (!current()) return
            update.queued = false
            if (update.dirty) this.queueChatReplacement(sessionId, cwd, update.status, update.status === 'idle')
            else this.pendingChatUpdates.delete(key)
        })
    }

    // computeChatDelta 对比上一次成功发送的窗口，产出新增、变化和删除的消息。
    // 订阅基线只在第一次使用；锚点找不到或窗口大幅变化时退回 resync。
    private computeChatDelta(key: string, snapshot: ChatSnapshot): ChatDelta {
        const hashes = new Map<string, string>()
        for (const message of snapshot.messages) {
            hashes.set(message.id, createHash('sha256').update(JSON.stringify(message)).digest('base64url'))
        }
        const nextState: ChatDeltaState = {
            ids: snapshot.messages.map((message) => message.id),
            hashes,
            lastId: snapshot.messages.at(-1)?.id ?? '',
            sourceLength: snapshot.sourceLength,
        }
        const baseline = this.pendingChatBaselines.get(key)
        if (baseline) {
            const index = snapshot.messages.findIndex((message) => message.id === baseline)
            if (index < 0) return { resync: true, messages: [], removals: [], nextState }
            const delta = snapshot.messages.slice(index)
            if (delta.length > MAX_CHAT_HISTORY_DELTA_MESSAGES) {
                return { resync: true, messages: [], removals: [], nextState }
            }
            return { resync: false, baseMessageId: baseline, messages: delta, removals: [], nextState }
        }
        const previous = this.chatDeltaStates.get(key)
        // 没有上次状态时，用空基线发送一次性追赶窗口；客户端按整窗替换处理。
        if (!previous) {
            if (snapshot.messages.length === 0 || snapshot.messages.length > MAX_CHAT_HISTORY_DELTA_MESSAGES) {
                return { resync: true, messages: [], removals: [], nextState }
            }
            return { resync: false, baseMessageId: '', messages: snapshot.messages, removals: [], nextState }
        }
        // 源记录变少表示会话被压缩或重写，无法安全计算增量。
        if (previous.sourceLength > snapshot.sourceLength) {
            return { resync: true, messages: [], removals: [], nextState }
        }
        const changed: PiChatMessage[] = []
        for (const message of snapshot.messages) {
            if (previous.hashes.get(message.id) !== hashes.get(message.id)) changed.push(message)
        }
        // 窗口向前滑动时，旧消息只是移出窗口，不是被删除；只有完整窗口才算 removals。
        const removals = snapshot.sourceOffset === 0
            ? previous.ids.filter((id) => !hashes.has(id))
            : []
        if (changed.length > MAX_CHAT_HISTORY_DELTA_MESSAGES) {
            return { resync: true, messages: [], removals: [], nextState }
        }
        // 上一窗口的最后一条消息可能已经不在当前窗口。此时必须换一个客户端仍然
        // 持有的基线，并把基线之后的整段消息一起下发，否则订阅者会一直认为基线
        // 缺失，反复拉取权威历史。
        const baseId = selectChatDeltaBase(previous.ids, new Set(hashes.keys()), previous.lastId)
        if (!baseId) {
            return { resync: true, messages: [], removals: [], nextState }
        }
        let messages = changed
        if (baseId !== previous.lastId) {
            const baseIndex = snapshot.messages.findIndex((message) => message.id === baseId)
            messages = baseIndex >= 0 ? snapshot.messages.slice(baseIndex + 1) : changed
            if (messages.length > MAX_CHAT_HISTORY_DELTA_MESSAGES) {
                return { resync: true, messages: [], removals: [], nextState }
            }
        }
        return { resync: false, baseMessageId: baseId, messages, removals, nextState }
    }

    private commitChatDelta(key: string, nextState: ChatDeltaState): void {
        this.pendingChatBaselines.delete(key)
        this.chatDeltaStates.set(key, nextState)
    }

    private nextChatEventIDs(key: string): { eventId: number; prevEventId: number } {
        const prevEventId = this.chatEventIDs.get(key) ?? 0
        const eventId = prevEventId + 1
        this.chatEventIDs.set(key, eventId)
        return { eventId, prevEventId }
    }

    // autoGenerateSessionName 在 busy→idle 之后补齐缺失的会话标题。失败时
    // 保持静默，下一次完整运行还会再试；成功后立即刷新索引，让 Cloud 和
    // Web 看到新标题。
    private autoGenerateSessionName(sessionId: string, cwd: string): void {
        const key = activeKey(cwd, sessionId)
        if (this.autoNameRuns.has(key)) return
        const run = this.catalog.autoGenerateSessionName({ sessionId, cwd })
            .then((summary) => {
                if (!summary) return
                this.queueStatusIndexReplacement()
                void this.refreshSessionIndex()
            })
            .catch(() => {
                writeBridgeDiag('session_name_auto_failed', { sessionId })
            })
            .finally(() => {
                this.autoNameRuns.delete(key)
            })
        this.autoNameRuns.set(key, run)
    }

    private queueStatusIndexReplacement(force = false): void {
        if (this.eventSubscriptions.size === 0) return
        this.statusUpdateDirty = true
        // 新订阅者必须收到当前索引，即使内容与上一次相同。
        if (force) this.statusUpdateForced = true
        if (this.statusUpdateQueued) return
        this.statusUpdateQueued = true
        this.eventTail = this.eventTail.catch(() => undefined).then(async () => {
            this.statusUpdateDirty = false
            if (this.eventSubscriptions.size === 0) return
            const refs = this.catalog.sessionStatuses(undefined, this.indexRefs)
            const withinLimit = refs.length <= MAX_SESSION_STATUS_INDEX_ENTRIES
            // 只比较内容：sequence 每次递增，不能作为变化依据。
            const signature = `${this.eventEpoch}\u0000${withinLimit ? JSON.stringify(refs) : 'reset'}`
            const forced = this.statusUpdateForced
            this.statusUpdateForced = false
            if (!forced && signature === this.lastStatusIndexSignature) return
            let frame: Frame = { kind: 'event', event: 'pi.reset', body: {} }
            if (withinLimit) {
                const body = { type: 'session-status-index.replaced', epoch: this.eventEpoch, sequence: ++this.statusIndexSequence, refs }
                const replacement: Frame = { kind: 'event', event: 'pi-session-status-index', body }
                if (Buffer.byteLength(JSON.stringify(replacement), 'utf8') <= 256 << 10) frame = replacement
            }
            this.lastStatusIndexSignature = signature
            await this.writeEvent(frame)
        }).catch(() => {
            // Transport recovery must not leave the coalesced status slot stuck.
        }).finally(() => {
            this.statusUpdateQueued = false
            if (this.statusUpdateDirty) this.queueStatusIndexReplacement()
        })
    }

  private startSessionIndexScan(): void {
    if (this.indexScanTimer) return
    this.indexScanTimer = setInterval(() => { void this.refreshSessionIndex() }, SESSION_INDEX_SCAN_MS)
    this.indexScanTimer.unref()
  }

  private stopSessionIndexScan(): void {
    if (!this.indexScanTimer) return
    clearInterval(this.indexScanTimer)
    this.indexScanTimer = undefined
  }

  // refreshSessionIndex 扫描已知项目根，重建完整会话索引并按需推送。
  // 扫描只在本机进行，用来发现从终端新建、桥接尚未打开的会话。
  private async refreshSessionIndex(): Promise<void> {
    if (this.eventSubscriptions.size === 0) return
    if (this.indexScanRun) return this.indexScanRun
    const run = (async () => {
      const refs = new Map<string, PiSessionStatusRef>()
      for (const root of this.knownRoots) {
        let sessions: PiSessionResult[]
        try {
          sessions = await this.catalog.listSessions(root)
        } catch {
          continue
        }
        for (const session of sessions) {
          refs.set(activeKey(session.cwd, session.nativeId), {
            sessionId: session.nativeId,
            cwd: session.cwd,
            status: 'idle',
            ...(session.title ? { title: session.title } : {}),
            ...(session.createdAt ? { createdAt: session.createdAt } : {}),
            ...(session.modifiedAt ? { modifiedAt: session.modifiedAt } : {}),
          })
        }
      }
      this.indexRefs = refs
      this.queueStatusIndexReplacement()
    })().finally(() => {
      if (this.indexScanRun === run) this.indexScanRun = undefined
    })
    this.indexScanRun = run
    return run
  }

  private startExternalSessionPoll(): void {
    if (this.externalSessionPoll) return
    this.externalSessionPoll = setInterval(() => this.pollExternalSessions(), EXTERNAL_SESSION_POLL_MS)
    this.externalSessionPoll.unref()
  }

  private stopExternalSessionPoll(): void {
    if (!this.externalSessionPoll) return
    clearInterval(this.externalSessionPoll)
    this.externalSessionPoll = undefined
  }

  private pollExternalSessions(): void {
    if (this.externalSessionPollRun) return
    const run = this.catalog.refreshExternallyModifiedSessions().then((changed) => {
      for (const { sessionId, cwd } of changed) this.queueChatReplacement(sessionId, cwd, 'idle')
    }).finally(() => {
      if (this.externalSessionPollRun === run) this.externalSessionPollRun = undefined
    })
    this.externalSessionPollRun = run
  }

  private extractRoots(params: Record<string, unknown>): string[] {
    if (!Array.isArray(params.roots)) return []
    const roots: string[] = []
    for (const r of params.roots) {
      if (typeof r === 'string' && r.length > 0) roots.push(r)
    }
    return roots
  }
}
