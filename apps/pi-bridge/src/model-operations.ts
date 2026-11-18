import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelOperationError } from './errors.js'
import { modelRef, sanitizeModels, validModelId, validProviderId, validThinkingLevel } from './models.js'
import { activeKey } from './util.js'
import type { ActiveEntry, AgentSessionRuntimeLike, PiModelRef, PiModelResult, PiThinkingLevel, SessionInfo, SessionManagerInstance, SessionManagerStatic } from './types.js'

// ModelCatalogContext 是模型操作需要的会话存储能力。模型路径全部经过
// readOnlySessionManager，避免读取目录时改写会话文件。
export interface ModelCatalogContext {
    activeEntry(cwd: string, sessionId: string): ActiveEntry | undefined
    chatEntry(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<ActiveEntry>
    reloadModelRuntime(): (() => Promise<unknown>) | null
    modelRuntimeFactory(): ((manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>) | null
    sessionManager(): SessionManagerStatic | null
    readonly closing: Map<string, Promise<void>>
    realpathOrNull(p: string): string | null
    findSessionInfo(infos: readonly SessionInfo[], sessionId: string, cwd: string): SessionInfo | undefined
    assertCwdStable(cwd: string, pinnedCanonical: string, pinResolved: boolean): void
    disposeOrRetain(nativeId: string, cwd: string, runtime: AgentSessionRuntimeLike): Promise<void>
}

export class ModelOperations {
    constructor(private readonly catalog: ModelCatalogContext) {}

  // catalogSnapshot prefers a freshly reloaded models.json snapshot when the
  // file changed since sidecar start, because the shared chat ModelRuntime
  // created at startup never re-reads the file afterwards. Falls back to the
  // session's snapshot when reload is unavailable or fails.
  private async catalogSnapshot(fallbackModelRuntime: { getAvailableSnapshot(): unknown } | null | undefined): Promise<readonly unknown[] | null> {
    const fallback = fallbackModelRuntime?.getAvailableSnapshot() as readonly unknown[] | undefined
    const reload = this.catalog.reloadModelRuntime()
    if (!reload) return fallback ?? null
    try {
      const fresh = (await reload()) as { getAvailableSnapshot(): readonly unknown[] } | null
      return fresh ? fresh.getAvailableSnapshot() : (fallback ?? null)
    } catch {
      return fallback ?? null
    }
  }


  async modelCatalog(params: { signal?: AbortSignal }): Promise<{ models: PiModelResult[]; current: null }> {
    if (params.signal?.aborted) throw new Error('model catalog canceled')
    const snapshot = await this.catalogSnapshot(null)
    if (!snapshot) throw new Error('model runtime unavailable')
    if (params.signal?.aborted) throw new Error('model catalog canceled')
    return { models: sanitizeModels(snapshot), current: null }
  }


  async modelList(params: { sessionId: string; cwd: string; signal?: AbortSignal }): Promise<{ models: PiModelResult[]; current: PiModelRef | null }> {
    const entry = this.catalog.activeEntry(params.cwd, params.sessionId)
    if (params.signal?.aborted) throw new Error('model list canceled')
    const factory = this.catalog.modelRuntimeFactory()
    const sessionManager = this.catalog.sessionManager()
    if (!factory || !sessionManager) throw new Error('model runtime unavailable')
    let runtime: AgentSessionRuntimeLike
    let temporary = false
    let temporaryDir = ''
    if (entry?.chatReady) {
      runtime = entry.runtime
    } else if (entry) {
      runtime = await factory(readOnlySessionManager(entry.manager), entry.cwd)
      temporary = true
    } else {
      const closing = this.catalog.closing.get(activeKey(params.cwd, params.sessionId))
      if (closing) {
        await closing.catch(() => undefined)
        throw new Error('session is closing')
      }
      const pinnedRaw = this.catalog.realpathOrNull(params.cwd)
      const pinned = pinnedRaw ?? params.cwd
      const pinResolved = pinnedRaw !== null
      this.catalog.assertCwdStable(params.cwd, pinned, pinResolved)
      const match = this.catalog.findSessionInfo(await sessionManager.listAll(), params.sessionId, params.cwd)
      if (!match) throw new Error('session not found')
      this.catalog.assertCwdStable(params.cwd, pinned, pinResolved)
      temporaryDir = mkdtempSync(join(tmpdir(), 'code-mirror-pi-model-list-'))
      const sessionCopy = join(temporaryDir, basename(match.path))
      try {
        copyFileSync(match.path, sessionCopy)
        const manager = sessionManager.open(sessionCopy, temporaryDir, params.cwd)
        runtime = await factory(readOnlySessionManager(manager), params.cwd)
      } catch (err) {
        rmSync(temporaryDir, { recursive: true, force: true })
        throw err
      }
      temporary = true
    }
    try {
      if (params.signal?.aborted) throw new Error('model list canceled')
      const snapshot = await this.catalogSnapshot(runtime.session.modelRuntime)
      if (!snapshot) throw new Error('model runtime unavailable')
      const models = sanitizeModels(snapshot)
      const current = modelRef(runtime.session.model)
      return {
        models,
        current: current && models.some((model) => model.providerId === current.providerId && model.modelId === current.modelId)
          ? { ...current, ...(validThinkingLevel(runtime.session.thinkingLevel) ? { thinkingLevel: runtime.session.thinkingLevel } : {}) }
          : null,
      }
    } finally {
      if (temporary) {
        try {
          await this.catalog.disposeOrRetain(params.sessionId, params.cwd, runtime)
        } finally {
          if (temporaryDir) rmSync(temporaryDir, { recursive: true, force: true })
        }
      }
    }
  }


  async modelSet(params: { sessionId: string; cwd: string; providerId: string; modelId: string; thinkingLevel?: PiThinkingLevel; signal?: AbortSignal }): Promise<{ model: PiModelRef }> {
    const entry = await this.catalog.chatEntry(params)
    if (entry.chatRun) throw new ModelOperationError('session_busy')
    const snapshot = await this.catalogSnapshot(entry.runtime.session.modelRuntime)
    const setModel = entry.runtime.session.setModel
    const setThinkingLevel = entry.runtime.session.setThinkingLevel
    if (!snapshot || !setModel || (params.thinkingLevel && !setThinkingLevel)) throw new Error('model runtime unavailable')
    const publicModels = sanitizeModels(snapshot)
    if (!validProviderId(params.providerId) || !validModelId(params.modelId)) throw new ModelOperationError('model_unavailable')
    if (!publicModels.some((model) => model.providerId === params.providerId && model.modelId === params.modelId)) {
      throw new ModelOperationError('model_unavailable')
    }
    const exact = snapshot.find((model) => {
        const ref = modelRef(model)
        // 同一身份的无效记录可能排在有效记录前面，选择时必须沿用目录的记录校验。
        return ref?.providerId === params.providerId && ref.modelId === params.modelId
            && sanitizeModels([model]).length === 1
    })
    if (!exact) throw new ModelOperationError('model_unavailable')
    await setModel.call(entry.runtime.session, exact)
    if (params.thinkingLevel) setThinkingLevel!.call(entry.runtime.session, params.thinkingLevel)
    const thinkingLevel = validThinkingLevel(entry.runtime.session.thinkingLevel) ? entry.runtime.session.thinkingLevel : params.thinkingLevel
    return { model: { providerId: params.providerId, modelId: params.modelId, ...(params.thinkingLevel && thinkingLevel ? { thinkingLevel } : {}) } }
  }
}

export const readOnlySessionMutations = new Set([
  'setSessionFile', 'newSession', 'branch', 'resetLeaf', 'branchWithSummary',
  'createBranchedSession', '_persist',
])

export function readOnlySessionManager(manager: SessionManagerInstance): SessionManagerInstance {
  return new Proxy(manager, {
    get(target, property) {
      if (typeof property === 'string' && (property.startsWith('append') || readOnlySessionMutations.has(property))) return () => 'readonly'
      const value = Reflect.get(target as object, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
