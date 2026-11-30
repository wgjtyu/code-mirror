import { existsSync, lstatSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { sepAlt } from './constants.js'
import { outputTokensOf, forkEntryIDForMessage, userMessageText } from './chat-messages.js'
import { METADATA_DISCOVERY_TIMEOUT, SESSION_INFOS_TTL_MS, needsGeneratedSessionTitle, normalizeDisplayTitle, sessionDisplayTitle, sessionFileSize, sessionFileSnapshot } from './session-metadata.js'
import { activeKey, asRecord, latestIso, nowIso } from './util.js'
import { runApprovalReview, runStandaloneApprovalReview } from './reviewer.js'
import { ApprovalReviewInvocationError, SessionBranchError } from './errors.js'
import { ChatOperations } from './chat-operations.js'
import { ModelOperations } from './model-operations.js'
import type { ApprovalReviewParams, ApprovalReviewResult } from './reviewer.js'
import type { ActiveEntry, ChatSnapshot, AgentSessionRuntimeLike, PersistedSessionSummary, PiModelRef, PiModelResult, PiProjectResult, PiPromptAttachment, PiSessionForkResult, PiSessionResult, PiSessionStatusRef, PiThinkingLevel, SessionEntryLike, SessionFileSnapshot, SessionInfo, SessionManagerInstance, SessionManagerStatic } from './types.js'

export class SidecarSessionCatalog {
    private chatUpdateListener?: (sessionId: string, cwd: string) => void
    private readonly sessionInfosCache = new Map<string, { startedAt: number; value: Promise<SessionInfo[]> }>()
    private readonly chat: ChatOperations
    private readonly models: ModelOperations

    constructor() {
        // 服务通过闭包读取目录的当前状态，工厂和缓存更新无需额外同步。
        this.chat = new ChatOperations({
            chatEntry: (params) => this.chatEntry(params),
            activeSummary: (entry) => this.activeSummary(entry),
            updateChatMetadata: (entry) => this.updateChatMetadata(entry),
            invalidateSessionInfos: () => this.invalidateSessionInfos(),
            refreshEntryIfChanged: (entry) => this.refreshEntryIfChanged(entry),
        })
        this.models = new ModelOperations({
            activeEntry: (cwd, sessionId) => this.activeEntry(cwd, sessionId),
            chatEntry: (params) => this.chatEntry(params),
            reloadModelRuntime: () => this.modelRuntimeReload,
            modelRuntimeFactory: () => this.modelRuntimeFactory,
            sessionManager: () => this.sessionManager,
            closing: this.closing,
            realpathOrNull: (p) => this.realpathOrNull(p),
            findSessionInfo: (infos, sessionId, cwd) => this.findSessionInfo(infos, sessionId, cwd),
            assertCwdStable: (cwd, pinned, pinResolved) => this.assertCwdStable(cwd, pinned, pinResolved),
            disposeOrRetain: (nativeId, cwd, runtime) => this.disposeOrRetain(nativeId, cwd, runtime),
        })
    }

    // sessionInfos 返回单个项目会话目录的扫描结果。并发的相同请求共享同一个
    // Promise，1 秒内的重复读取复用结果。listAll 不经过这里：目录级列表仍需
    // 立即反映外部改名和新会话。
    private async sessionInfos(cwd: string): Promise<SessionInfo[]> {
        if (!this.sessionManager) return []
        const cached = this.sessionInfosCache.get(cwd)
        if (cached && Date.now() - cached.startedAt < SESSION_INFOS_TTL_MS) return cached.value
        const value = this.sessionManager.list(cwd)
        this.sessionInfosCache.set(cwd, { startedAt: Date.now(), value })
        try {
            return await value
        } catch (error) {
            // 失败结果不能留在缓存里，下一次调用必须重新扫描。
            if (this.sessionInfosCache.get(cwd)?.value === value) this.sessionInfosCache.delete(cwd)
            throw error
        }
    }

    // invalidateSessionInfos 丢弃扫描缓存。任何会改变会话目录内容的操作都必须
    // 调用它，避免新增、删除、改名或外部重载后被缓存掩盖。
    private invalidateSessionInfos(): void {
        this.sessionInfosCache.clear()
    }

    setChatUpdateListener(listener?: (sessionId: string, cwd: string) => void): void {
        this.chatUpdateListener = listener
        for (const entry of this.active.values()) {
            if (listener) this.bindChatUpdates(entry)
            else entry.unsubscribeChat?.()
        }
    }

    private bindChatUpdates(entry: ActiveEntry): void {
        if (!entry.chatReady || entry.unsubscribeChat || !this.chatUpdateListener) return
        const runtime = entry.runtime
        let listening = true
        const unsubscribe = runtime.session.subscribe?.((event) => {
            if (!listening || entry.closing || entry.runtime !== runtime || this.activeEntry(entry.cwd, entry.nativeId) !== entry) return
            // 压缩可以在空闲时由 Pi TUI 触发；即使没有 chatRun 也要发布摘要。
            if (!entry.chatRun && event.type !== 'compaction_end') return
            if (!['message_start', 'message_update', 'message_end', 'tool_execution_end', 'compaction_end'].includes(event.type)) return
            // 新生成可能复用旧时间戳（重试或替换）。只删除该条旧测量，
            // 不能清空其他已完成生成的速度。
            if (event.type === 'message_start') {
                const started = asRecord(event.message)
                if (started?.role === 'assistant' && typeof started.timestamp === 'number' && Number.isFinite(started.timestamp)) {
                    entry.generationSpeeds?.delete(started.timestamp)
                }
            }
            if (event.type === 'message_end') this.recordGeneration(entry, event.message)
            // 只有消息或工具边界才算活动时间。流式 token 更新会改变正文，但不应该
            // 改变目录索引的活动时间（协议约定它以索引扫描周期为粒度）。
            this.updateChatMetadata(entry, event.type !== 'message_start' && event.type !== 'message_update')
            this.chatUpdateListener?.(entry.nativeId, entry.cwd)
        })
        if (unsubscribe) entry.unsubscribeChat = () => {
            listening = false
            entry.unsubscribeChat = undefined
            unsubscribe()
        }
    }

    private updateChatMetadata(entry: ActiveEntry, touchActivity = true): void {
        const state = entry.runtime.session.state
        // touchActivity 为 false 时只刷新消息数，不动活动时间。目录索引按活动时间
        // 生成签名，逐 token 更新会让整个索引在每次流式更新时重发。
        if (touchActivity) entry.modifiedAt = nowIso()
        entry.messageCount = Math.max(entry.messageCount, (state?.messages?.length ?? 0) + (state?.streamingMessage ? 1 : 0))
    }

    // recordGeneration 在 message_end 时记录一次已完成生成的输出 token 与耗时。
    // SDK 只在结束时给出最终 usage，事件到达时间即生成结束时间。历史生成按消息
    // 时间戳保留，后续快照可以继续展示它们。
    private recordGeneration(entry: ActiveEntry, message: unknown): void {
        const record = asRecord(message)
        if (!record || record.role !== 'assistant' || typeof record.timestamp !== 'number' || !Number.isFinite(record.timestamp)) return
        const outputTokens = outputTokensOf(record)
        if (outputTokens <= 0) return
        const elapsedMs = Date.now() - record.timestamp
        if (elapsedMs <= 0) return
        entry.generationSpeeds ??= new Map()
        entry.generationSpeeds.set(record.timestamp, { outputTokens, elapsedMs })
    }

    // hydrateGenerationSpeeds 在打开旧会话时用 session entry 的写入时间补全历史速度。
    // 助手消息的 message.timestamp 是生成开始时间，entry.timestamp 是 message_end 后的
    // 持久化时间，两者之差可恢复该轮耗时。当前进程已有的测量优先，不覆盖。
    private hydrateGenerationSpeeds(entry: ActiveEntry): void {
        if (entry.generationSpeedsHydrated) return
        entry.generationSpeedsHydrated = true
        let entries: SessionEntryLike[] | undefined
        try {
            entries = entry.manager.buildContextEntries?.()
        } catch {
            return
        }
        if (!entries) return
        for (const item of entries) {
            if (item.type !== 'message') continue
            const message = asRecord(item.message)
            if (!message || message.role !== 'assistant') continue
            const messageTimestamp = message.timestamp
            const recordedAt = typeof item.timestamp === 'string' ? Date.parse(item.timestamp) : NaN
            if (typeof messageTimestamp !== 'number' || !Number.isFinite(messageTimestamp) || !Number.isFinite(recordedAt)) continue
            const elapsedMs = recordedAt - messageTimestamp
            const outputTokens = outputTokensOf(message)
            if (elapsedMs <= 0 || outputTokens <= 0) continue
            entry.generationSpeeds ??= new Map()
            if (!entry.generationSpeeds.has(messageTimestamp)) entry.generationSpeeds.set(messageTimestamp, { outputTokens, elapsedMs })
        }
    }

    private activeSummary(entry: ActiveEntry): PiSessionResult {
        return {
            nativeId: entry.nativeId,
            cwd: entry.cwd,
            title: entry.title,
            messageCount: entry.messageCount,
            sizeBytes: sessionFileSize(entry.sessionFile),
            createdAt: entry.createdAt,
            modifiedAt: entry.modifiedAt,
            persisted: entry.persisted,
            active: true,
        }
    }

    private mergePersistedSummary(entry: ActiveEntry, persisted: PersistedSessionSummary): PiSessionResult {
        if (persisted.durableTitle || entry.titleFromSdk) entry.title = persisted.session.title
        if (persisted.durableTitle) entry.titleFromSdk = true
        entry.createdAt = persisted.session.createdAt
        entry.modifiedAt = latestIso(entry.modifiedAt, persisted.session.modifiedAt)
        entry.messageCount = Math.max(entry.messageCount, persisted.session.messageCount)
        entry.persisted = entry.persisted || persisted.session.persisted
        return this.activeSummary(entry)
    }

    private async persistedSummaryForEntry(entry: ActiveEntry, signal?: AbortSignal): Promise<PersistedSessionSummary | undefined> {
        if (!this.sessionManager) return undefined
        if (signal?.aborted) throw new Error('session metadata discovery canceled')
        let discovery = entry.metadataRun
        if (!discovery) {
            const targetCanonical = this.realpathOrNull(entry.cwd)
            const directories = targetCanonical && targetCanonical !== entry.cwd ? [entry.cwd, targetCanonical] : [entry.cwd]
            discovery = Promise.all(directories.map((cwd) => this.sessionInfos(cwd))).then((groups) => {
                const info = groups.flat().find((candidate) => {
                    if (candidate.id !== entry.nativeId) return false
                    if (entry.sessionFile && candidate.path === entry.sessionFile) return true
                    const candidateCwd = candidate.cwd || entry.cwd
                    if (candidateCwd === entry.cwd) return true
                    const candidateCanonical = this.realpathOrNull(candidateCwd)
                    return targetCanonical !== null && candidateCanonical !== null && targetCanonical === candidateCanonical
                })
                if (!info) return undefined
                return this.toPersistedSummary({ ...info, cwd: targetCanonical ?? entry.cwd })
            })
            entry.metadataRun = discovery
            void discovery.then(
                () => { if (entry.metadataRun === discovery) entry.metadataRun = undefined },
                () => { if (entry.metadataRun === discovery) entry.metadataRun = undefined },
            )
        }
        return new Promise<PersistedSessionSummary | undefined>((resolve, reject) => {
            let settled = false
            const finish = (complete: () => void) => {
                if (settled) return
                settled = true
                clearTimeout(timeout)
                signal?.removeEventListener('abort', onAbort)
                complete()
            }
            const timeout = setTimeout(() => finish(() => reject(new Error('session metadata discovery timed out'))), METADATA_DISCOVERY_TIMEOUT)
            const onAbort = () => finish(() => reject(new Error('session metadata discovery canceled')))
            signal?.addEventListener('abort', onAbort, { once: true })
            discovery!.then(
                (result) => finish(() => resolve(result)),
                (err) => finish(() => reject(err)),
            )
        })
    }

  private readonly active = new Map<string, ActiveEntry>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly cleanupFailures = new Map<string, ActiveEntry>()
  private cleanupSequence = 0
  private sessionManager: SessionManagerStatic | null = null
  private runtimeFactory: ((manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>) | null = null
  private chatRuntimeFactory: ((manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>) | null = null
  private modelRuntimeFactory: ((manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>) | null = null
  private modelRuntimeReload: (() => Promise<unknown>) | null = null
  // 供外部后端（如 Antigravity）复用的无会话审查运行时，提供用户扩展头钩子并在 disposeAll 时释放。
  private standaloneReviewerRuntime: AgentSessionRuntimeLike | null = null
  private standaloneReviewerPromise: Promise<AgentSessionRuntimeLike | null> | null = null
  private disposingAll = false

  setSessionManager(manager: SessionManagerStatic): void {
    this.sessionManager = manager
  }

  setRuntimeFactory(factory: (manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>): void {
    this.runtimeFactory = factory
 }

  // listProjects returns the canonical configured roots UNION the cwd of any
  // persisted session whose cwd is a real directory contained under a configured
  // root. Node realpath + path.relative is used so configured-root symlinks and
  // persisted-session cwd are compared in canonical form; cwd outside any root
  // is never exposed.
  async listProjects(roots: string[]): Promise<PiProjectResult[]> {
    const resolvedRoots = (roots || [])
      .map((root) => this.realpathOrNull(root.replace(/\/+$/, '')))
      .filter((r): r is string => r !== null)
    const seen = new Set<string>(resolvedRoots)
    const modifiedAtByCwd = new Map<string, string>()
    if (this.sessionManager) {
      const infos = await this.sessionManager.listAll()
      for (const info of infos) {
        const cwd = info.cwd || ''
        if (!cwd) continue
        const resolved = this.realpathOrNull(cwd)
        if (!resolved) continue
        if (!this.underAnyRoot(resolved, resolvedRoots)) continue
        const modifiedAt = info.modified?.toISOString()
        if (modifiedAt && (!modifiedAtByCwd.has(resolved) || modifiedAt > modifiedAtByCwd.get(resolved)!)) {
          modifiedAtByCwd.set(resolved, modifiedAt)
        }
        seen.add(resolved)
      }
    }
    for (const entry of this.active.values()) {
        const cwd = this.realpathOrNull(entry.cwd)
        if (!cwd || !this.underAnyRoot(cwd, resolvedRoots)) continue
        if (!modifiedAtByCwd.has(cwd) || entry.modifiedAt > modifiedAtByCwd.get(cwd)!) {
            modifiedAtByCwd.set(cwd, entry.modifiedAt)
        }
        seen.add(cwd)
    }
    return resolvedRoots.map((cwd) => ({ cwd, ...(modifiedAtByCwd.has(cwd) ? { modifiedAt: modifiedAtByCwd.get(cwd) } : {}) }))
      .concat([...seen].filter((cwd) => !resolvedRoots.includes(cwd)).map((cwd) => ({ cwd, ...(modifiedAtByCwd.has(cwd) ? { modifiedAt: modifiedAtByCwd.get(cwd) } : {}) })))
  }

  setChatRuntimeFactory(factory: (manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>): void {
    this.chatRuntimeFactory = factory
  }

  setModelRuntimeFactory(factory: (manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>): void {
    this.modelRuntimeFactory = factory
  }

  setModelRuntimeReload(reload: () => Promise<unknown>): void {
    this.modelRuntimeReload = reload
  }

  // underAnyRoot reports whether candidate (canonical) is equal to or nested
  // under one of the canonical roots. path.relative + path.isAbsolute give
  // separator-safe containment without manual ".." prefix checks.
  private underAnyRoot(candidate: string, canonicalRoots: string[]): boolean {
    for (const root of canonicalRoots) {
      const rel = relative(root, candidate)
      if (rel === '') return true
      if (isAbsolute(rel)) continue
      if (rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('..' + sepAlt)) continue
      return true
    }
    return false
  }

  // realpathOrNull returns the canonical path for p, or null if it does not exist
  // or is not a real directory.
  private realpathOrNull(p: string): string | null {
    if (!p) return null
    let resolved: string
    try {
      resolved = realpathSync(p)
    } catch {
      return null
    }
    try {
      if (!statSync(resolved).isDirectory()) return null
    } catch {
      return null
    }
    return resolved
  }

  // findSessionInfo 在 listAll 结果中按 id 和规范化 cwd 查找会话。会话可能记录
  // 在指向同一目录的符号链接路径下，所以同时比较 realpath，而不只是词法路径。
  private findSessionInfo(infos: readonly SessionInfo[], sessionId: string, cwd: string): SessionInfo | undefined {
    const targetCanonical = this.realpathOrNull(cwd)
    return infos.find((info) => {
      if (info.id !== sessionId) return false
      const infoCwd = info.cwd || cwd || ''
      if (infoCwd === cwd) return true
      const infoCanonical = this.realpathOrNull(infoCwd)
      return targetCanonical !== null && infoCanonical !== null && targetCanonical === infoCanonical
    })
  }

  // assertCwdStable re-resolves cwd NOW and asserts it still equals the pinned
  // canonical target captured at the start of the operation (item 10). A symlink
  // retargeted between the Agent's containment check and our SDK call would
  // otherwise let a path escape the configured root. The early-return bypass
  // (pinnedCanonical === cwd -> no-op) is removed: when the pin resolved to a
  // canonical-string directory (realpath succeeded and returned cwd itself), an
  // attacker may have replaced that directory with an out-of-root symlink in the
  // meantime, and realpath(cwd) now resolves to the symlink target so the
  // mismatch is caught. When the pin did NOT resolve (path did not exist at pin
  // time, pinned fell back to the raw cwd), we record that and only enforce the
  // check once the path does resolve: if it later resolves to something other
  // than the pinned raw cwd, the directory was created/retargeted and must be
  // rejected. Because the SDK accepts path strings (not dir FDs), a residual
  // TOCTOU window remains between this check and the SDK call; this narrows it
  // to a single realpathSync->use step.
  private assertCwdStable(cwd: string, pinnedCanonical: string, pinResolved: boolean): void {
    const now = this.realpathOrNull(cwd)
    if (pinResolved) {
      // Pin resolved to a canonical target: any change (including replacement by
      // an out-of-root symlink) is a mismatch.
      if (now !== pinnedCanonical) {
        throw new Error(`cwd stability check failed: ${cwd} now resolves to ${now ?? 'null'}, expected ${pinnedCanonical}`)
      }
      return
    }
    // Pin did not resolve (path absent at pin time). Only flag a change if the
    // path NOW resolves to something other than the raw pinned cwd — i.e. it was
    // created or replaced since the pin. Still-absent is stable.
    if (now !== null && now !== pinnedCanonical) {
      throw new Error(`cwd stability check failed: ${cwd} now resolves to ${now}, expected ${pinnedCanonical}`)
    }
  }

  // listSessions merges persisted and active sessions for the target cwd.
  // When a tuple (cwd+nativeId) is both persisted and active, the active entry
  // wins so the same session is never returned twice. Persisted discovery uses
  // listAll filtered by canonical realpath (item 5): the SDK may store records
  // under a lexical symlink cwd that resolves to the same canonical target we
  // were given, so a literal list(cwd) would miss them. We never expose the
  // lexical path — returned cwds use the canonical target or the SDK-recorded
  // cwd when it resolves equivalently.
  async listSessions(cwd?: string): Promise<PiSessionResult[]> {
    const byKey = new Map<string, PersistedSessionSummary>()
    if (cwd && this.sessionManager) {
      const targetCanonical = this.realpathOrNull(cwd)
      const infos = await this.sessionManager.listAll()
      for (const info of infos) {
        const nativeId = info.id
        const infoCwd: string = info.cwd || cwd
        // Include the record if its cwd matches lexically, or if neither side
        // resolves but they are equal, or — the symlink case — if both resolve to
        // the same canonical directory.
        const infoCanonical = this.realpathOrNull(infoCwd)
        const matches = infoCwd === cwd
          || (targetCanonical !== null && infoCanonical !== null && targetCanonical === infoCanonical)
          || (targetCanonical === null && infoCanonical === null && infoCwd === cwd)
        if (!matches) continue
        // Expose the canonical target cwd (not the lexical alias) so the Agent
        // sees a path that still round-trips through its containment check.
        const cwdOut = targetCanonical ?? infoCwd
        byKey.set(activeKey(cwdOut, nativeId), this.toPersistedSummary({ ...info, cwd: cwdOut }))
      }
    }
    const targetCanonical = cwd ? this.realpathOrNull(cwd) : null
    for (const entry of this.active.values()) {
      const entryCanonical = this.realpathOrNull(entry.cwd)
      if (cwd && entry.cwd !== cwd && (!targetCanonical || entryCanonical !== targetCanonical)) continue
      const cwdOut = targetCanonical ?? entry.cwd
      const key = activeKey(cwdOut, entry.nativeId)
      const persisted = byKey.get(key)
      byKey.set(key, {
        session: { ...(persisted ? this.mergePersistedSummary(entry, persisted) : this.activeSummary(entry)), cwd: cwdOut },
        durableTitle: persisted?.durableTitle ?? entry.titleFromSdk,
      })
    }
    return [...byKey.values()].map(({ session }) => session)
  }

  activeEntry(cwd: string, sessionId: string): ActiveEntry | undefined {
    const key = this.activeEntryKey(cwd, sessionId)
    return key ? this.active.get(key) : undefined
  }

  private activeEntryKey(cwd: string, sessionId: string): string | undefined {
    const exact = activeKey(cwd, sessionId)
    if (this.active.has(exact)) return exact
    const targetCanonical = this.realpathOrNull(cwd)
    if (!targetCanonical) return undefined
    for (const [key, entry] of this.active) {
      if (entry.nativeId === sessionId && this.realpathOrNull(entry.cwd) === targetCanonical) return key
    }
    return undefined
  }

  private closingEntryKey(cwd: string, sessionId: string): string | undefined {
    const exact = activeKey(cwd, sessionId)
    if (this.closing.has(exact)) return exact
    const targetCanonical = this.realpathOrNull(cwd)
    if (!targetCanonical) return undefined
    for (const key of this.closing.keys()) {
      const separator = key.indexOf('\x00')
      if (key.slice(separator + 1) === sessionId && this.realpathOrNull(key.slice(0, separator)) === targetCanonical) return key
    }
    return undefined
  }

  sessionStatuses(override?: PiSessionStatusRef, index?: Map<string, PiSessionStatusRef>): PiSessionStatusRef[] {
    const statuses = new Map<string, PiSessionStatusRef>()
    // 索引提供完整会话集合、标题和修改时间。
    for (const [key, ref] of index ?? []) statuses.set(key, { ...ref })
    // 运行中会话的状态和已生成标题以当前值为准；索引可能落后一轮，
    // 自动命名后必须立即推送新标题。
    for (const entry of this.active.values()) {
      const key = activeKey(entry.cwd, entry.nativeId)
      const existing = statuses.get(key)
      const next: PiSessionStatusRef = {
        sessionId: entry.nativeId,
        cwd: entry.cwd,
        status: entry.chatRun ? 'busy' : 'idle',
      }
      const title = (entry.titleFromSdk && entry.title) || existing?.title || entry.title
      if (title) next.title = title
      // 索引扫描有 20 秒间隔，首次订阅时索引可能还是空的。活动会话必须
      // 用自己的时间补齐，否则 Cloud 会把缺失的 modifiedAt 当成当前时间。
      const createdAt = existing?.createdAt || entry.createdAt
      if (createdAt) next.createdAt = createdAt
      const modifiedAt = existing?.modifiedAt
        ? latestIso(existing.modifiedAt, entry.modifiedAt)
        : entry.modifiedAt
      if (modifiedAt) next.modifiedAt = modifiedAt
      statuses.set(key, next)
    }
    if (override) statuses.set(activeKey(override.cwd, override.sessionId), override)
    return [...statuses.values()].sort((left, right) => left.cwd.localeCompare(right.cwd) || left.sessionId.localeCompare(right.sessionId))
  }

  async createSession(params: { cwd: string; projectId?: string; title?: string; signal?: AbortSignal }): Promise<PiSessionResult> {
    if (!this.runtimeFactory || !this.sessionManager) {
      throw new Error('runtime factory not configured')
    }
    const cwd = params.cwd
    // Pin the canonical target now and revalidate immediately before each SDK
    // call so a retargeted symlink cannot escape the configured root (item 10).
    const pinnedRaw = this.realpathOrNull(cwd)
    const pinned = pinnedRaw ?? cwd
    const pinResolved = pinnedRaw !== null
    if (params.signal?.aborted) {
      throw new Error('session create canceled')
    }
    this.assertCwdStable(cwd, pinned, pinResolved)
    const manager = this.sessionManager.create(cwd)
    const nativeId = manager.getSessionId()
    const key = activeKey(cwd, nativeId)
    const existing = this.active.get(key)
    if (existing) {
      return {
        nativeId: existing.nativeId,
        cwd: existing.cwd,
        title: existing.title,
        messageCount: 0,
        sizeBytes: sessionFileSize(existing.sessionFile),
        createdAt: existing.createdAt,
        modifiedAt: existing.createdAt,
        persisted: false,
        active: true,
      }
    }
    const runtime = await this.runtimeFactory(manager, cwd)
    // If canceled after the runtime was constructed, abort + dispose it and
    // never insert it into the active map (C7). If disposal fails, retain the
    // runtime in the closing map so disposeAll/retry can still target it
    // instead of dropping an untracked runtime (item 6).
    if (params.signal?.aborted) {
      await this.disposeOrRetain(nativeId, cwd, runtime)
      throw new Error('session create canceled')
    }
    const nativeTitle = normalizeDisplayTitle(params.title)
    if (nativeTitle) {
      try {
        manager.appendSessionInfo(nativeTitle)
      } catch (err) {
        try {
          await this.disposeRuntime(runtime)
        } catch (cleanupErr) {
          this.retainForCleanup(nativeId, cwd, runtime)
          throw new Error(`session name persistence failed: ${err instanceof Error ? err.message : String(err)}; runtime cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`)
        }
        throw err
      }
    }
    const entry: ActiveEntry = {
      runtime,
      nativeId,
      cwd,
      projectId: params.projectId || '',
      title: nativeTitle || 'Pi session',
      titleFromSdk: Boolean(nativeTitle),
      createdAt: nowIso(),
      modifiedAt: nowIso(),
      messageCount: 0,
      persisted: false,
      manager,
      chatReady: false,
      sessionFile: manager.getSessionFile?.(),
      sessionVersion: null,
      closing: false,
    }
    this.active.set(key, entry)
    this.invalidateSessionInfos()
    return {
      nativeId: entry.nativeId,
      cwd: entry.cwd,
      title: entry.title,
      messageCount: 0,
      sizeBytes: sessionFileSize(entry.sessionFile),
      createdAt: entry.createdAt,
      modifiedAt: entry.createdAt,
      persisted: false,
      active: true,
    }
  }

  // getSession resolves an active entry, or for a persisted session opens it via
  // the SDK path, builds a runtime, stores it active, and returns
  // persisted:true active:true (D9). Canceled after runtime construction aborts
  // + disposes the runtime and never inserts it (C7).
  // getSession 返回会话摘要。includePersisted 为 false 时跳过持久化元数据发现：
  // chat 热路径只需要已激活的 runtime，而元数据发现会扫描整个会话目录。
  async getSession(params: { sessionId: string; cwd?: string; signal?: AbortSignal }, options: { includePersisted?: boolean } = {}): Promise<PiSessionResult> {
    if (!params.cwd) {
      throw new Error('cwd is required')
    }
    const entry = this.activeEntry(params.cwd, params.sessionId)
    if (entry) {
      await this.refreshEntryIfChanged(entry)
      if (options.includePersisted !== false) {
        try {
          const persisted = await this.persistedSummaryForEntry(entry, params.signal)
          if (persisted) return this.mergePersistedSummary(entry, persisted)
        } catch {
          // An already-active runtime remains usable when metadata discovery fails.
        }
      }
      return this.activeSummary(entry)
    }
    const closingKey = this.closingEntryKey(params.cwd, params.sessionId)
    const closing = closingKey ? this.closing.get(closingKey) : undefined
    if (closing) {
      await closing.catch(() => undefined)
      throw new Error('session is closing')
    }
    if (!this.runtimeFactory || !this.sessionManager) {
      throw new Error('SessionManager unavailable')
    }
    const pinnedRaw = this.realpathOrNull(params.cwd)
    const pinned = pinnedRaw ?? params.cwd
    const pinResolved = pinnedRaw !== null
    if (params.signal?.aborted) {
      throw new Error('session get canceled')
    }
    this.assertCwdStable(params.cwd, pinned, pinResolved)
    // Use listAll filtered by canonical realpath so a session recorded under a
    // lexical symlink cwd is still found by its canonical target (item 5).
    const match = this.findSessionInfo(await this.sessionManager.listAll(), params.sessionId, params.cwd)
    if (!match) {
      throw new Error('session not found')
    }
    // Open only via the SDK-returned path (D9).
    this.assertCwdStable(params.cwd, pinned, pinResolved)
    const openedSnapshot = sessionFileSnapshot(match.path)
    const manager = this.sessionManager.open(match.path, undefined, params.cwd)
    const runtime = await this.runtimeFactory(manager, params.cwd)
    if (params.signal?.aborted) {
      await this.disposeOrRetain(match.id, params.cwd, runtime)
      throw new Error('session get canceled')
    }
    const nativeId = match.id
    const stored: ActiveEntry = {
      runtime,
      nativeId,
      cwd: params.cwd,
      projectId: '',
      title: sessionDisplayTitle(match),
      titleFromSdk: Boolean(normalizeDisplayTitle(match.name)),
      createdAt: match.created.toISOString(),
      modifiedAt: match.modified.toISOString(),
      messageCount: match.messageCount,
      persisted: true,
      manager,
      chatReady: false,
      sessionFile: match.path,
      sessionVersion: openedSnapshot?.version ?? null,
      closing: false,
    }
    this.active.set(activeKey(params.cwd, nativeId), stored)
    return {
      nativeId,
      cwd: params.cwd,
      title: stored.title,
      messageCount: match.messageCount,
      sizeBytes: sessionFileSize(stored.sessionFile),
      createdAt: match.created.toISOString(),
      modifiedAt: match.modified.toISOString(),
      persisted: true,
      active: true,
    }
  }

  // forkSession 从一条公开用户消息创建新会话。源 runtime 保持不变，多客户端
  // 正在观察的源会话不会因 fork 被替换。
  forkSession(params: { sessionId: string; cwd: string; messageId: string; signal?: AbortSignal }): Promise<PiSessionForkResult> {
    return this.branchSession(params)
  }

  // cloneSession 复制当前活动分支到新会话，不返回输入框文本。
  async cloneSession(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<PiSessionResult> {
    const result = await this.branchSession(params)
    return result.session
  }

  // branchSession 校验源会话状态，用新的 SessionManager 创建分支，再构建独立
  // runtime。源会话文件只读，新文件由 SDK 生成，客户端不能控制路径。
  private async branchSession(params: { sessionId: string; cwd: string; messageId?: string; signal?: AbortSignal }): Promise<PiSessionForkResult> {
    const { sessionId, cwd, signal } = params
    if (signal?.aborted) throw new Error('session branch canceled')
    if (!this.runtimeFactory || !this.sessionManager) throw new SessionBranchError('branch_failed', 500)
    // 只取 active runtime，跳过目录元数据扫描；fork 不需要列表字段。
    await this.getSession({ sessionId, cwd, signal }, { includePersisted: false })
    const source = this.activeEntry(cwd, sessionId)
    if (!source) throw new SessionBranchError('branch_failed', 500)
    if (signal?.aborted) throw new Error('session branch canceled')
    if (source.closing || source.chatRun || source.runtimeTransition || source.runtime.session.isCompacting === true) {
      throw new SessionBranchError('session_busy', 409)
    }
    const sourceFile = source.sessionFile
    if (!sourceFile || !existsSync(sourceFile)) throw new SessionBranchError('session_not_persisted', 409)
    // 用独立 manager 打开源文件，分支操作不会改动正在运行的 source.manager。
    const sourceManager = this.sessionManager.open(sourceFile, undefined, source.cwd)
    let manager: SessionManagerInstance
    let text = ''
    if (params.messageId !== undefined) {
      const entryId = forkEntryIDForMessage(source.manager, source.runtime.session.state?.messages ?? [], params.messageId)
      if (!entryId) throw new SessionBranchError('fork_message_not_found', 404)
      const target = sourceManager.getEntry?.(entryId)
      if (!target || target.type !== 'message' || target.message?.role !== 'user') {
        throw new SessionBranchError('fork_message_not_found', 404)
      }
      text = userMessageText(target.message)
      if (target.parentId) {
        manager = sourceManager
        if (!manager.createBranchedSession?.(target.parentId)) throw new SessionBranchError('branch_failed', 500)
      } else {
        // 最早的用户消息没有 parent。Pi 会创建空分支，并记录 parentSession。
        manager = this.sessionManager.create(source.cwd, sourceManager.getSessionDir?.())
        if (!manager.newSession?.({ parentSession: sourceFile })) throw new SessionBranchError('branch_failed', 500)
      }
    } else {
      const leafId = sourceManager.getLeafId?.()
      if (!leafId) throw new SessionBranchError('session_empty', 409)
      manager = sourceManager
      if (!manager.createBranchedSession?.(leafId)) throw new SessionBranchError('branch_failed', 500)
    }
    const nativeId = manager.getSessionId()
    const branchFile = manager.getSessionFile?.()
    if (!nativeId || nativeId === source.nativeId) {
      this.removeBranchFile(branchFile, sourceFile)
      throw new SessionBranchError('branch_failed', 500)
    }
    let runtime: AgentSessionRuntimeLike
    try {
      runtime = await this.runtimeFactory(manager, source.cwd)
    } catch {
      // 分支文件已经创建但 runtime 失败时，删除孤立的会话文件。
      this.removeBranchFile(branchFile, sourceFile)
      throw new SessionBranchError('branch_failed', 500)
    }
    if (signal?.aborted) {
      let disposed = false
      try {
        await this.disposeRuntime(runtime)
        disposed = true
      } catch {
        this.retainForCleanup(nativeId, source.cwd, runtime)
      }
      // runtime 未释放成功时保留文件，避免删除仍被占用的会话。
      if (disposed) this.removeBranchFile(branchFile, sourceFile)
      throw new Error('session branch canceled')
    }
    const snapshot = branchFile ? sessionFileSnapshot(branchFile) : undefined
    const nativeTitle = normalizeDisplayTitle(manager.getSessionName?.())
    const now = nowIso()
    const entry: ActiveEntry = {
      runtime,
      nativeId,
      cwd: source.cwd,
      projectId: source.projectId,
      title: nativeTitle || source.title,
      titleFromSdk: Boolean(nativeTitle),
      createdAt: now,
      modifiedAt: now,
      messageCount: runtime.session.state?.messages?.length ?? 0,
      persisted: Boolean(snapshot),
      manager,
      chatReady: false,
      sessionFile: branchFile,
      sessionVersion: snapshot?.version ?? null,
      closing: false,
    }
    this.active.set(activeKey(source.cwd, nativeId), entry)
    this.invalidateSessionInfos()
    return { session: this.activeSummary(entry), text }
  }

  // removeBranchFile 只清理本次新建的分支文件，永不删除源文件。
  private removeBranchFile(file: string | undefined, sourceFile: string): void {
    if (!file || file === sourceFile) return
    try {
      rmSync(file, { force: true })
    } catch {
      // 清理失败不能覆盖原始错误。
    }
  }

  private async disposeRuntime(runtime: AgentSessionRuntimeLike): Promise<void> {
    let abortErr: unknown
    try {
      await runtime.session.abort()
    } catch (err) {
      abortErr = err
    }
    let disposeErr: unknown
    try {
      await runtime.dispose()
    } catch (err) {
      disposeErr = err
    }
    if (abortErr !== undefined || disposeErr !== undefined) {
      const parts: string[] = []
      if (abortErr !== undefined) parts.push(`abort failed: ${abortErr instanceof Error ? abortErr.message : String(abortErr)}`)
      if (disposeErr !== undefined) parts.push(`dispose failed: ${disposeErr instanceof Error ? disposeErr.message : String(disposeErr)}`)
      throw new Error(`session cleanup failed: ${parts.join('; ')}`)
    }
  }

  // disposeOrRetain 释放 runtime。释放失败时把 runtime 放进清理列表再抛出，
  // 避免调用方丢掉一个无法再寻址的运行时。
  private async disposeOrRetain(nativeId: string, cwd: string, runtime: AgentSessionRuntimeLike): Promise<void> {
    try {
      await this.disposeRuntime(runtime)
    } catch (err) {
      this.retainForCleanup(nativeId, cwd, runtime)
      throw err
    }
  }

  // closeSession targets a single (cwd, nativeId) tuple and disposes the
  // runtime exactly once even under concurrent duplicate closes. Disposal
  // failure is never silently dropped: the entry is removed from the active map
  // only after abort AND dispose both succeed, so tracking is retained for retry
  // and the failure propagates to the caller. The entry is registered in the
  // closing map before the first await so disposeAll never double-disposes it.
  async closeSession(params: { sessionId: string; cwd?: string }): Promise<{ ok: true; sessionId: string }> {
    if (!params.cwd) {
      throw new Error('cwd is required')
    }
    const key = this.activeEntryKey(params.cwd, params.sessionId)
    const active = key ? this.active.get(key) : undefined
    if (!active) {
      const closingKey = this.closingEntryKey(params.cwd, params.sessionId)
      const pending = closingKey ? this.closing.get(closingKey) : undefined
      if (pending) {
        await pending
      }
      return { ok: true, sessionId: params.sessionId }
    }
    const existing = this.closing.get(key!)
    if (existing) {
      await existing
      return { ok: true, sessionId: params.sessionId }
    }
    const entry = active
    entry.closing = true
    entry.unsubscribeChat?.()
    if (entry.refreshRun) await entry.refreshRun.catch(() => undefined)
    if (entry.runtimeTransition) await entry.runtimeTransition.catch(() => undefined)
    if (this.active.get(key!) !== entry) return this.closeSession(params)
    // Move out of active immediately so disposeAll never double-disposes this
    // entry (it now lives in the closing map). On failure we move it back into
    // active so tracking is retained for retry; only on success is it dropped.
    this.active.delete(key!)
    const closing = Promise.resolve()
      .then(() => this.disposeEntry(entry))
        .catch((err) => {
            entry.closing = false
            this.active.set(key!, entry)
            this.bindChatUpdates(entry)
            throw err
        })
      .finally(() => { this.closing.delete(key!) })
    this.closing.set(key!, closing)
    await closing
    this.invalidateSessionInfos()
    return { ok: true, sessionId: params.sessionId }
  }

  async deleteSession(params: { sessionId: string; cwd?: string }): Promise<{ ok: true; sessionId: string }> {
    if (!params.cwd) throw new Error('cwd is required')
    const active = this.active.get(activeKey(params.cwd, params.sessionId))
    let sessionFile = active?.sessionFile
    if (!sessionFile && this.sessionManager) {
      const match = this.findSessionInfo(await this.sessionManager.listAll(), params.sessionId, params.cwd)
      sessionFile = match?.path
    }
    await this.closeSession(params)
    if (sessionFile) {
      try {
        const info = lstatSync(sessionFile)
        if (!info.isFile() && !info.isSymbolicLink()) throw new Error('session path is not a file')
        rmSync(sessionFile, { force: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    this.invalidateSessionInfos()
    return { ok: true, sessionId: params.sessionId }
  }

  // disposeEntry attempts abort then dispose and propagates a combined error if
  // either fails. It never swallows failures so callers can retain tracking and
  // retry.
  private async disposeEntry(entry: ActiveEntry): Promise<void> {
    entry.unsubscribeChat?.()
    await this.disposeRuntime(entry.runtime)
  }

  // Retain failed cleanup separately from active sessions. It must remain
  // retryable without making a canceled or replacement runtime addressable.
  private retainForCleanup(nativeId: string, cwd: string, runtime: AgentSessionRuntimeLike): void {
    const key = `${activeKey(cwd, nativeId)}\x00cleanup:${++this.cleanupSequence}`
    const entry: ActiveEntry = {
      runtime,
      nativeId,
      cwd,
      projectId: '',
      title: '',
      titleFromSdk: false,
      createdAt: nowIso(),
      modifiedAt: nowIso(),
      messageCount: 0,
      persisted: false,
      manager: {} as SessionManagerInstance,
      chatReady: false,
      sessionFile: undefined,
      sessionVersion: null,
      closing: true,
    }
    this.cleanupFailures.set(key, entry)
  }

  // disposeAll attempts every entry without short-circuiting, so no failure is
  // silently lost. It never double-disposes an entry that closeSession is already
  // tearing down: such entries live in the closing map (not active), so disposeAll
  // joins their in-flight promises instead of disposing again. If any cleanup
  // fails it throws an aggregate describing all rejected entries.
  async disposeAll(): Promise<void> {
    this.disposingAll = true
    if (this.standaloneReviewerPromise) {
        await Promise.allSettled([this.standaloneReviewerPromise])
    }
    const standaloneReviewer = this.standaloneReviewerRuntime
    this.standaloneReviewerRuntime = null
    const entries = [...this.active.entries()]
    for (const [, entry] of entries) {
        entry.closing = true
        entry.unsubscribeChat?.()
    }
    await Promise.allSettled(entries.flatMap(([, entry]) => {
      const runs: Promise<unknown>[] = []
      if (entry.refreshRun) runs.push(entry.refreshRun)
      if (entry.runtimeTransition) runs.push(entry.runtimeTransition)
      return runs
    }))
    const cleanupEntries = [...this.cleanupFailures.entries()]
    this.active.clear()
    this.cleanupFailures.clear()
    const closing = [...this.closing.values()]
    const results = await Promise.allSettled([
      ...entries.map(([, entry]) => this.disposeEntry(entry)),
      ...cleanupEntries.map(([, entry]) => this.disposeEntry(entry)),
      ...closing,
      ...(standaloneReviewer ? [this.disposeRuntime(standaloneReviewer)] : []),
    ])
    const attempted = [...entries, ...cleanupEntries]
    for (const [index, [key, entry]] of attempted.entries()) {
      if (results[index]?.status === 'rejected') this.cleanupFailures.set(key, entry)
    }
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (rejected.length > 0) {
      const msgs = rejected.map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)))
      throw new Error(`disposeAll: ${rejected.length} cleanup(s) failed: ${msgs.join('; ')}`)
    }
  }

  private toPersistedSummary(info: SessionInfo): PersistedSessionSummary {
    return {
      durableTitle: Boolean(normalizeDisplayTitle(info.name)),
      session: {
      nativeId: info.id,
      cwd: info.cwd || '',
      title: sessionDisplayTitle(info),
      messageCount: info.messageCount,
      sizeBytes: sessionFileSize(info.path),
      createdAt: info.created.toISOString(),
      modifiedAt: info.modified.toISOString(),
      persisted: true,
      active: false,
      },
    }
  }

  async refreshExternallyModifiedSessions(): Promise<Array<{ sessionId: string; cwd: string }>> {
    const changed: Array<{ sessionId: string; cwd: string }> = []
    for (const entry of this.active.values()) {
      if (!entry.chatReady) continue
      try {
        if (await this.refreshEntryIfChanged(entry)) changed.push({ sessionId: entry.nativeId, cwd: entry.cwd })
      } catch {
        // Keep the last known-good runtime; a later stable snapshot can retry.
      }
    }
    return changed
  }

  private async refreshEntryIfChanged(entry: ActiveEntry): Promise<boolean> {
    if (!entry.sessionFile || entry.chatRun || entry.runtimeTransition || entry.closing) return false
    if (entry.refreshRun) {
      await entry.refreshRun
      return false
    }
    const observed = sessionFileSnapshot(entry.sessionFile)
    if (!observed || observed.version === entry.sessionVersion) return false
    const refresh = this.reloadEntry(entry, observed)
    entry.refreshRun = refresh
    try {
      return await refresh
    } finally {
      if (entry.refreshRun === refresh) entry.refreshRun = undefined
    }
  }

  private async reloadEntry(entry: ActiveEntry, observed: SessionFileSnapshot): Promise<boolean> {
    if (!this.sessionManager) return false
    const factory = entry.chatReady ? this.chatRuntimeFactory : this.runtimeFactory
    if (!factory || !entry.sessionFile) return false
    let persisted: PersistedSessionSummary | undefined
    try {
      persisted = await this.persistedSummaryForEntry(entry)
    } catch {
      // The runtime can still be refreshed from its stable session file.
    }
    const manager = this.sessionManager.open(entry.sessionFile, undefined, entry.cwd)
    if (manager.getSessionId() !== entry.nativeId) throw new Error('session identity changed')
    const runtime = await factory(manager, entry.cwd)
    const discard = () => this.disposeOrRetain(entry.nativeId, entry.cwd, runtime)
    const loaded = sessionFileSnapshot(entry.sessionFile)
    if (!loaded || loaded.version !== observed.version || entry.chatRun || entry.closing || this.activeEntry(entry.cwd, entry.nativeId) !== entry) {
      await discard()
      return false
    }
    const previousRuntime = entry.runtime
    entry.unsubscribeChat?.()
    entry.manager = manager
    entry.runtime = runtime
    entry.sessionVersion = loaded.version
    entry.messageCount = Math.max(entry.messageCount, runtime.session.state?.messages?.length ?? 0)
    entry.persisted = true
    // 新 manager 可能包含外部追加的消息，需要重新扫描历史速度。
    entry.generationSpeedsHydrated = false
    // 外部写入已改变会话文件，目录扫描缓存必须失效。
    this.invalidateSessionInfos()
    if (persisted) this.mergePersistedSummary(entry, persisted)
    this.hydrateGenerationSpeeds(entry)
    this.bindChatUpdates(entry)
    try {
      await this.disposeRuntime(previousRuntime)
    } catch {
      this.retainForCleanup(entry.nativeId, entry.cwd, previousRuntime)
    }
    return true
  }

  async approvalReview(params: ApprovalReviewParams): Promise<ApprovalReviewResult> {
    if (params.transcript === undefined) {
        return runApprovalReview(this.activeEntry(params.cwd, params.sessionId), params)
    }
    if (this.disposingAll || params.signal?.aborted) {
        throw new ApprovalReviewInvocationError('reviewer_runtime_unavailable')
    }
    let modelRuntime: AgentSessionRuntimeLike['session']['modelRuntime'] | undefined
    if (this.modelRuntimeReload) {
        try {
            modelRuntime = (await this.modelRuntimeReload()) as AgentSessionRuntimeLike['session']['modelRuntime'] | undefined
        } catch {
            // 刷新 models.json 失败时由后续兜底或 fail-closed 处理。
        }
    }
    const standalone = await this.ensureStandaloneReviewerRuntime(params.cwd)
    return runStandaloneApprovalReview({
        modelRuntime: modelRuntime ?? standalone?.session.modelRuntime,
        extensionRunner: standalone?.session.extensionRunner,
    }, params)
  }

  private async ensureStandaloneReviewerRuntime(cwd: string): Promise<AgentSessionRuntimeLike | null> {
    if (this.disposingAll) return null
    if (this.standaloneReviewerRuntime) return this.standaloneReviewerRuntime
    if (this.standaloneReviewerPromise) return this.standaloneReviewerPromise
    if (!this.modelRuntimeFactory || !this.sessionManager?.inMemory) return null
    const factory = this.modelRuntimeFactory
    const manager = this.sessionManager.inMemory(cwd)
    const creation = factory(manager, cwd).then(async (runtime) => {
        if (this.disposingAll) {
            await this.disposeRuntime(runtime).catch(() => undefined)
            return null
        }
        this.standaloneReviewerRuntime = runtime
        return runtime
    }).catch(() => null)
    this.standaloneReviewerPromise = creation
    try {
        return await creation
    } finally {
        if (this.standaloneReviewerPromise === creation) this.standaloneReviewerPromise = null
    }
  }

  private async chatEntry(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<ActiveEntry> {
    // chat 热路径不需要持久化元数据；跳过目录扫描，避免每次请求都重新读取
    // 所有会话文件。需要元数据的调用方（session.get）默认仍会执行发现。
    await this.getSession(params, { includePersisted: false })
    const entry = this.activeEntry(params.cwd, params.sessionId)
    if (!entry) throw new Error('session not active')
    await this.refreshEntryIfChanged(entry)
    if (entry.closing || this.activeEntry(params.cwd, params.sessionId) !== entry) throw new Error('session is closing')
    if (entry.chatReady) {
        this.bindChatUpdates(entry)
        this.hydrateGenerationSpeeds(entry)
        return entry
    }
    if (entry.runtimeTransition) {
      await entry.runtimeTransition
      if (entry.chatReady && this.activeEntry(params.cwd, params.sessionId) === entry) {
        this.hydrateGenerationSpeeds(entry)
        return entry
      }
      throw new Error('chat runtime unavailable')
    }
    if (!this.chatRuntimeFactory) throw new Error('chat runtime unavailable')
    if (params.signal?.aborted) throw new Error('chat operation canceled')
    const transition = this.chatRuntimeFactory(entry.manager, entry.cwd).then(async (runtime) => {
      if (params.signal?.aborted || entry.closing || this.activeEntry(params.cwd, params.sessionId) !== entry) {
        await this.disposeOrRetain(entry.nativeId, entry.cwd, runtime)
        throw new Error(params.signal?.aborted ? 'chat operation canceled' : 'session is closing')
      }
      try {
        await this.disposeRuntime(entry.runtime)
      } catch (err) {
        try {
          await this.disposeRuntime(runtime)
        } catch (cleanupErr) {
          this.retainForCleanup(entry.nativeId, entry.cwd, runtime)
          throw new Error(`chat runtime replacement failed: ${err instanceof Error ? err.message : String(err)}; replacement cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`)
        }
        throw err
      }
      entry.runtime = runtime
      entry.chatReady = true
      this.bindChatUpdates(entry)
    })
    entry.runtimeTransition = transition
    try {
      await transition
    } finally {
      if (entry.runtimeTransition === transition) entry.runtimeTransition = undefined
    }
    this.hydrateGenerationSpeeds(entry)
    return entry
  }

    invalidateChatSnapshot(cwd: string, sessionId: string): number {
        return this.chat.invalidateChatSnapshot(cwd, sessionId)
    }

    regenerateSessionName(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<PiSessionResult> {
        return this.chat.regenerateSessionName(params)
    }

    // autoGenerateSessionName 只在会话尚未拥有真正标题时生成名称。调用方
    // 必须在完整运行结束后触发，避免在流式过程中读取半成品转录。
    async autoGenerateSessionName(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<PiSessionResult | undefined> {
        const entry = await this.chatEntry(params)
        if (entry.chatRun || !needsGeneratedSessionTitle(entry.title, entry.titleFromSdk)) return undefined
        return this.regenerateSessionName(params)
    }

    chatHistory(params: { sessionId: string; cwd: string; signal?: AbortSignal; afterMessageId?: string }): Promise<ChatSnapshot> {
        return this.chat.chatHistory(params)
    }

    chatPrompt(params: { sessionId: string; cwd: string; prompt: string; attachments?: PiPromptAttachment[]; signal?: AbortSignal; onAccepted?: () => void; onSettled?: () => void; onCompleted?: () => void }): Promise<{ accepted: true }> {
        return this.chat.chatPrompt(params)
    }

    chatCancel(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<{ canceled: true }> {
        return this.chat.chatCancel(params)
    }

    chatCompact(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<{ compacted: true }> {
        return this.chat.chatCompact(params)
    }

    modelCatalog(params: { signal?: AbortSignal }): Promise<{ models: PiModelResult[]; current: null }> {
        return this.models.modelCatalog(params)
    }

    modelList(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<{ models: PiModelResult[]; current: PiModelRef | null }> {
        return this.models.modelList(params)
    }

    modelSet(params: { sessionId: string; cwd: string; providerId: string; modelId: string; thinkingLevel?: PiThinkingLevel; signal?: AbortSignal }): Promise<{ model: PiModelRef }> {
        return this.models.modelSet(params)
    }
}
