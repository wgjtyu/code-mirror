import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { stderr } from 'node:process'
import { CHAT_TOOL_NAMES, EXPECTED_SDK_PACKAGE, EXPECTED_SDK_VERSION } from './constants.js'
import { sanitizeModels } from './models.js'
import { createChatTools, discoverUserExtensionPaths } from './tools.js'
import { finishReadyStage, startReadyStage } from './frame-writer.js'
import type { ToolBroker } from './tools.js'
import type { AgentSessionRuntimeLike, SdkModule, SessionManagerInstance, SessionManagerStatic, ToolRuntimeRef } from './types.js'

export function fatal(message: string): never {
  stderr.write(`sidecar fatal: ${message}\n`)
  process.exit(1)
}

// SdkRuntime 汇总启动阶段验证过的 SDK 工厂，main 只使用这些入口。
export interface SdkRuntime {
    version: string
    pkg: string
    SessionManager: SessionManagerStatic
    createRuntimeFactory: (manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>
    createChatRuntimeFactory: (manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>
    createModelRuntimeFactory: (manager: SessionManagerInstance, cwd: string) => Promise<AgentSessionRuntimeLike>
    reloadChatModelRuntime: () => Promise<unknown>
}

export async function verifySdk(broker: ToolBroker): Promise<SdkRuntime> {
    await startReadyStage('sdk_import')
  let mod: unknown
  try {
    mod = await import(EXPECTED_SDK_PACKAGE)
  } catch (err) {
    await finishReadyStage('sdk_import', 'failed')
    fatal(`failed to import SDK: ${(err as Error).message}`)
  }
    await finishReadyStage('sdk_import', 'succeeded')

    await startReadyStage('sdk_validate')
  const sdk = mod as SdkModule
  const required = ['createAgentSession', 'createAgentSessionRuntime', 'createAgentSessionServices', 'createAgentSessionFromServices', 'createReadTool', 'createGrepTool', 'createFindTool', 'createLsTool', 'createWriteTool', 'createEditTool', 'createBashTool', 'ModelRuntime', 'SessionManager', 'getAgentDir']
  for (const name of required) {
    const value = (mod as Record<string, unknown>)[name]
    if (typeof value !== 'function') {
        await finishReadyStage('sdk_validate', 'failed')
      fatal(`SDK export missing or not a function: ${name}`)
    }
  }
  const rawVersion = (mod as Record<string, unknown>).VERSION
  if (typeof rawVersion !== 'string') {
    await finishReadyStage('sdk_validate', 'failed')
    fatal('SDK VERSION is not a string')
  }
  const version: string = rawVersion
  if (version !== EXPECTED_SDK_VERSION) {
    await finishReadyStage('sdk_validate', 'failed')
    fatal(`SDK version mismatch: expected ${EXPECTED_SDK_VERSION}, got ${version}`)
  }
    await finishReadyStage('sdk_validate', 'succeeded')
  const SessionManager = sdk.SessionManager
  // buildCredentialStore returns a minimal in-memory CredentialStore that never
  // reads auth.json and never executes command-backed API keys. Catalog-only
  // operations must not touch real credentials or model configuration even when
  // PI_OFFLINE is unset; supplying this empty store (plus refreshOnCreate:false)
  // keeps ModelRuntime construction hermetic. See item 1.
  const buildCredentialStore = (): {
    read(providerId: string): Promise<undefined>
    list(): Promise<readonly []>
    modify(providerId: string, fn: (current: undefined) => Promise<undefined>): Promise<undefined>
    delete(providerId: string): Promise<void>
  } => ({
    async read() { return undefined },
    async list() { return [] },
    async modify(_providerId, fn) { return fn(undefined) },
    async delete() {},
  })

  // sharedModelRuntime is constructed once with an empty credential store and no
  // initial catalog/availability refresh, then reused for every session. Because
  // it never opens auth.json, command-backed keys cannot be executed by
  // catalog-only request paths.
    await startReadyStage('model_runtime_create')
  let sharedModelRuntime: unknown
  try {
    sharedModelRuntime = await (sdk.ModelRuntime as {
      create(opts?: Record<string, unknown>): Promise<unknown>
    }).create({
      credentials: buildCredentialStore(),
      refreshOnCreate: false,
      allowModelNetwork: false,
      // Hermeticity (item 7): suppress ambient provider auth/model discovery. An
      // empty credential store plus modelsPath:null ensures ModelRuntime.create
      // never reads auth.json/models.json and never executes command-backed API
      // keys, even when PI_CODING_AGENT_DIR or provider env vars are set.
      modelsPath: null,
    })
  } catch (err) {
    await finishReadyStage('model_runtime_create', 'failed')
    throw err
  }

  const createRuntimeFactoryFor = (modelRuntime: unknown, withChatTools: boolean) => async (manager: SessionManagerInstance, cwd: string): Promise<AgentSessionRuntimeLike> => {
    const factory = async (options: { cwd: string; agentDir: string; sessionManager: unknown; sessionStartEvent?: unknown }): Promise<{ session: { id?: string; abort(): Promise<void> }; dispose(): Promise<void>; services: unknown; diagnostics: unknown }> => {
      const services = await sdk.createAgentSessionServices({
        cwd: options.cwd,
        agentDir: options.agentDir,
        modelRuntime,
        resourceLoaderOptions: {
          // Load only the user-owned extension directory. Project extensions and
          // settings-declared packages remain outside the bridge until project
          // trust and package installation have a Web-mediated flow.
          additionalExtensionPaths: discoverUserExtensionPaths(options.agentDir),
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          // 不设置 noContextFiles，让每个 cwd 绑定的 runtime 沿用 Pi SDK 标准发现顺序。
        },
      })
      const runtimeRef: ToolRuntimeRef = {}
      const created = await sdk.createAgentSessionFromServices(withChatTools ? {
        services,
        sessionManager: options.sessionManager,
        sessionStartEvent: options.sessionStartEvent,
        customTools: createChatTools(sdk, options.cwd, broker, runtimeRef),
      } : {
        services,
        sessionManager: options.sessionManager,
        sessionStartEvent: options.sessionStartEvent,
        noTools: 'all',
      })
      if (withChatTools) {
        // Omitting the SDK tool allowlist lets extensions register tools both at
        // startup and dynamically. The bridge-owned tools win same-name
        // collisions, so read/write/edit/bash keep their brokered semantics.
        created.session.setActiveToolsByName([
          ...new Set([...created.session.getActiveToolNames(), ...CHAT_TOOL_NAMES]),
        ])
        if (typeof created.session.sessionId === 'string') runtimeRef.sessionId = created.session.sessionId
      }
      // The bridge has no terminal UI. JSON mode gives extension hooks and
      // commands normal lifecycle semantics while reporting ctx.hasUI=false.
      await created.session.bindExtensions({ mode: 'json' })
      return { ...(created as object), services, diagnostics: (services as { diagnostics: unknown }).diagnostics } as { session: { id?: string; abort(): Promise<void> }; dispose(): Promise<void>; services: unknown; diagnostics: unknown }
    }
    const runtime = await sdk.createAgentSessionRuntime(factory, {
      cwd,
      agentDir: sdk.getAgentDir(),
      sessionManager: manager as unknown,
      sessionStartEvent: { type: 'session_start', reason: 'startup' },
    }) as { session: AgentSessionRuntimeLike['session']; dispose: () => Promise<void> }
    return {
      // Preserve the real AgentSession. Chat depends on its state and prompt
      // APIs, while catalog close depends on abort errors propagating unchanged.
      session: runtime.session,
      // Do NOT swallow dispose errors: closeSession relies on the rejection to
      // retain the entry for retry (item 6). Propagate so callers can track.
      dispose: async () => { await runtime.dispose() },
    }
  }
  // Chat uses local model definitions plus literal API keys or OAuth records.
  // Reject models.json when it contains command-backed auth/header values
  // before the SDK can resolve them via a shell.
  let chatModelRuntime: unknown
  try {
    chatModelRuntime = await (sdk.ModelRuntime as {
      create(opts?: Record<string, unknown>): Promise<unknown>
    }).create({
      credentials: createStaticCredentialStore(join(sdk.getAgentDir(), 'auth.json')),
      refreshOnCreate: false,
      allowModelNetwork: false,
      modelsPath: staticChatModelsPath(join(sdk.getAgentDir(), 'models.json')),
    })
  } catch (err) {
    await finishReadyStage('model_runtime_create', 'failed')
    throw err
  }
    await finishReadyStage('model_runtime_create', 'succeeded')
  return {
    version,
    pkg: EXPECTED_SDK_PACKAGE,
    SessionManager,
    createRuntimeFactory: createRuntimeFactoryFor(sharedModelRuntime, false),
    createChatRuntimeFactory: createRuntimeFactoryFor(chatModelRuntime, true),
    createModelRuntimeFactory: createRuntimeFactoryFor(chatModelRuntime, false),
    reloadChatModelRuntime: createChatModelsFileWatcher(
      sdk as { ModelRuntime: { create(opts?: Record<string, unknown>): Promise<ReloadableModelRuntime> }; getAgentDir(): string },
      chatModelRuntime as ReloadableModelRuntime,
    ),
  }
}

export type ReloadableModelRuntime = {
    getAvailableSnapshot(): readonly unknown[]
    refresh(options?: { allowNetwork?: boolean }): Promise<unknown>
}

// createChatModelsFileWatcher tracks the chat models.json file state so the
// model catalog can rebuild a ModelRuntime when the file changes after sidecar
// start; the shared runtime created at startup never re-reads the file. The
// startup runtime is the initial snapshot: without it, an unchanged models.json
// would return null forever and the sessionless model.catalog operation would
// report "model runtime unavailable". Once a replacement runtime is created,
// keep returning it until a newer replacement succeeds. Concurrent callers
// share one reload attempt.
export function createChatModelsFileWatcher(
  sdk: { ModelRuntime: { create(opts?: Record<string, unknown>): Promise<ReloadableModelRuntime> }; getAgentDir(): string },
  initialRuntime: ReloadableModelRuntime,
): () => Promise<unknown> {
  const modelsPath = join(sdk.getAgentDir(), 'models.json')
  let lastState = readModelsFileState(modelsPath)
  let latestRuntime: unknown = initialRuntime
  let reloadPromise: Promise<unknown> | null = null
  return async function reloadIfChanged(): Promise<unknown> {
    const nextState = readModelsFileState(modelsPath)
    if (fileStateEqual(lastState, nextState)) return latestRuntime
    if (reloadPromise) return reloadPromise
    reloadPromise = (async () => {
      const observedState = readModelsFileState(modelsPath)
      if (fileStateEqual(lastState, observedState)) return latestRuntime
      const runtime = await sdk.ModelRuntime.create({
        credentials: createStaticCredentialStore(join(sdk.getAgentDir(), 'auth.json')),
        refreshOnCreate: false,
        allowModelNetwork: false,
        modelsPath: staticChatModelsPath(modelsPath),
      })
      await runtime.refresh({ allowNetwork: false })
      sanitizeModels(runtime.getAvailableSnapshot())
      lastState = observedState
      latestRuntime = runtime
      return runtime
    })()
    try {
      return await reloadPromise
    } finally {
      reloadPromise = null
    }
  }
}

export function readModelsFileState(modelsPath: string): { digest: string } | null {
  try {
    return { digest: createHash('sha256').update(readFileSync(modelsPath)).digest('hex') }
  } catch {
    return null
  }
}

export function fileStateEqual(a: { digest: string } | null, b: { digest: string } | null): boolean {
  if (a === null || b === null) return a === b
  return a.digest === b.digest
}

export type StaticCredential =
  | { type: 'api_key'; key?: string; env?: Record<string, string> }
  | { type: 'oauth'; access: string; refresh: string; expires: number }

export function staticChatModelsPath(modelsPath: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(modelsPath, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const providers = (parsed as { providers?: unknown }).providers
  if (providers === undefined) return modelsPath
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return null
  for (const provider of Object.values(providers)) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null
    const config = provider as { apiKey?: unknown; headers?: unknown }
    if (typeof config.apiKey === 'string' && config.apiKey.startsWith('!')) return null
    if (config.headers !== undefined) {
      if (!config.headers || typeof config.headers !== 'object' || Array.isArray(config.headers)) return null
      if (Object.values(config.headers).some((value) => typeof value === 'string' && value.startsWith('!'))) return null
    }
  }
  return modelsPath
}

// createStaticCredentialStore reads the Agent's credential file only for chat
// and rejects command-backed values before the SDK can treat them as usable.
export function createStaticCredentialStore(authPath: string): {
  read(providerId: string): Promise<StaticCredential | undefined>
  list(): Promise<readonly { providerId: string; type: StaticCredential['type'] }[]>
  modify(providerId: string, fn: (current: undefined) => Promise<undefined>): Promise<undefined>
  delete(providerId: string): Promise<void>
} {
  let credentials: Record<string, StaticCredential> | undefined
  const load = (): Record<string, StaticCredential> => {
    if (credentials) return credentials
    let parsed: unknown = {}
    try {
      parsed = JSON.parse(readFileSync(authPath, 'utf8'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('failed to read local chat credentials')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid local chat credentials')
    const result: Record<string, StaticCredential> = {}
    for (const [providerId, raw] of Object.entries(parsed)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`invalid credential for provider ${providerId}`)
      const credential = raw as Record<string, unknown>
      if (credential.type === 'api_key') {
        if (credential.key !== undefined && (typeof credential.key !== 'string' || credential.key.startsWith('!'))) {
          throw new Error(`command-backed credentials are not supported for provider ${providerId}`)
        }
        if (credential.env !== undefined && (!credential.env || typeof credential.env !== 'object' || Array.isArray(credential.env) || !Object.values(credential.env).every((value) => typeof value === 'string'))) {
          throw new Error(`invalid credential for provider ${providerId}`)
        }
        result[providerId] = { type: 'api_key', ...(typeof credential.key === 'string' ? { key: credential.key } : {}), ...(credential.env ? { env: credential.env as Record<string, string> } : {}) }
      } else if (credential.type === 'oauth' && typeof credential.access === 'string' && typeof credential.refresh === 'string' && typeof credential.expires === 'number' && Number.isFinite(credential.expires)) {
        result[providerId] = { type: 'oauth', access: credential.access, refresh: credential.refresh, expires: credential.expires }
      } else {
        throw new Error(`invalid credential for provider ${providerId}`)
      }
    }
    credentials = result
    return result
  }
  return {
    async read(providerId) {
      const credential = load()[providerId]
      return credential ? structuredClone(credential) : undefined
    },
    async list() {
      return Object.entries(load()).map(([providerId, credential]) => ({ providerId, type: credential.type }))
    },
    async modify(_providerId, fn) { return fn(undefined) },
    async delete() {},
  }
}
