import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MAX_MODELS, PiBridge, SidecarSessionCatalog, createStaticCredentialStore, normalizeTextMessages, sanitizeModels, staticChatModelsPath } from '../dist/main.js'

function makeManager() {
  return {
    getSessionId: () => 'pi_chat',
    getCwd: () => '/work/proj',
  }
}

test('chat history normalizes only timestamped user and assistant text', () => {
  const messages = normalizeTextMessages([
    { role: 'user', content: 'hello', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'world' }, { type: 'toolCall', id: 'tool' }], timestamp: 2 },
    { role: 'toolResult', content: [{ type: 'text', text: 'secret tool output' }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'image' }], timestamp: 4 },
  ])
  assert.deepEqual(messages.map(({ id: _id, ...message }) => message), [
    { role: 'user', text: 'hello', createdAt: '1970-01-01T00:00:00.001Z' },
    { role: 'assistant', text: 'world', createdAt: '1970-01-01T00:00:00.002Z' },
  ])
  assert.ok(messages.every((message) => message.id.startsWith('pim_')))
})

test('chat credentials reject command-backed keys without executing them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-auth-'))
  const authPath = join(dir, 'auth.json')
  const marker = join(dir, 'executed')
  try {
    writeFileSync(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: `!touch ${marker}` } }))
    const credentials = createStaticCredentialStore(authPath)
    await assert.rejects(() => credentials.read('anthropic'), /command-backed credentials/)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chat models allow static config and reject command-backed values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-models-'))
  const modelsPath = join(dir, 'models.json')
  try {
    writeFileSync(modelsPath, JSON.stringify({ providers: { local: { apiKey: 'literal', headers: { Authorization: '$LOCAL_KEY' }, models: [{ id: 'test' }] } } }))
    assert.equal(staticChatModelsPath(modelsPath), modelsPath)

    writeFileSync(modelsPath, JSON.stringify({ providers: { local: { apiKey: '!read-secret', models: [{ id: 'test' }] } } }))
    assert.equal(staticChatModelsPath(modelsPath), null)

    writeFileSync(modelsPath, JSON.stringify({ providers: { local: { headers: { Authorization: '!read-secret' }, models: [{ id: 'test' }] } } }))
    assert.equal(staticChatModelsPath(modelsPath), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bridge chat operations use prompt preflight and abort the chat runtime', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  const created: string[] = []
  let aborted = 0
  let promptOptions: { expandPromptTemplates?: boolean } | undefined
  catalog.setSessionManager({
    create: () => manager,
    open: () => manager,
    list: async () => [],
    listAll: async () => [],
  } as never)
  catalog.setRuntimeFactory(async () => ({
    session: { abort: async () => {}, state: { messages: [] } },
    dispose: async () => {},
  }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => { aborted++ },
      state: { messages: [{ role: 'user', content: 'earlier', timestamp: 5 }] },
      prompt: async (text, options) => {
        created.push(text)
        promptOptions = options
        options?.preflightResult?.(true)
      },
    },
    dispose: async () => {},
  }))
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)

  const createdSession = await bridge.handle('session.create', { cwd: '/work/proj' })
  assert.equal(createdSession.ok, true)

  const history = await bridge.handle('chat.history', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.deepEqual((history.body as { messages: Array<{ id: string; role: string; text: string; createdAt: string }> }).messages.map(({ id: _id, ...message }) => message), [{ role: 'user', text: 'earlier', createdAt: '1970-01-01T00:00:00.005Z' }])
  assert.match((history.body as { cursor: { epoch: string } }).cursor.epoch, /^[A-Za-z0-9_-]{16,128}$/)
  assert.equal((history.body as { cursor: { sequence: number } }).cursor.sequence, 0)

  const prompt = await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: '/literal prompt' })
  assert.deepEqual(prompt.body, { accepted: true })
  assert.deepEqual(created, ['/literal prompt'])
  assert.equal(promptOptions?.expandPromptTemplates, false)

  const cancel = await bridge.handle('chat.cancel', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.deepEqual(cancel.body, { canceled: true })
  assert.equal(aborted, 1)
})

test('canceling prompt acceptance aborts the running chat runtime', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let aborted = 0
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => { aborted++ },
      state: { messages: [] },
      prompt: async () => await new Promise<void>(() => {}),
    },
    dispose: async () => {},
  }))
  await catalog.createSession({ cwd: '/work/proj' })
  const controller = new AbortController()
  const prompt = catalog.chatPrompt({ cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'hello', signal: controller.signal })

  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()

  await assert.rejects(prompt, /chat prompt canceled/)
  assert.equal(aborted, 1)
})

test('failed prompt abort does not report cancellation while the run continues', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let settleRun!: () => void
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => { throw new Error('abort failed') },
      state: { messages: [] },
      prompt: async () => await new Promise<void>((resolve) => { settleRun = resolve }),
    },
    dispose: async () => {},
  }))
  await catalog.createSession({ cwd: '/work/proj' })
  const controller = new AbortController()
  const prompt = catalog.chatPrompt({ cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'hello', signal: controller.signal })

  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  const stillRunning = await Promise.race([prompt.then(() => false, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 20))])
  assert.equal(stillRunning, true)
  settleRun()
  await assert.rejects(prompt, /completed without acceptance/)
})

test('closing a running session cannot be reopened by settlement history', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let settleRun!: () => void
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => { settleRun() },
      state: { messages: [] },
      prompt: async (_text, options) => {
        options?.preflightResult?.(true)
        await new Promise<void>((resolve) => { settleRun = resolve })
      },
    },
    dispose: async () => {},
  }))
  await catalog.createSession({ cwd: '/work/proj' })
  let settlementHistory: Promise<unknown> | undefined
  await catalog.chatPrompt({
    cwd: '/work/proj',
    sessionId: 'pi_chat',
    prompt: 'hello',
    onSettled: () => { settlementHistory = catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' }) },
  })

  await catalog.closeSession({ cwd: '/work/proj', sessionId: 'pi_chat' })

  assert.ok(settlementHistory)
  await assert.rejects(settlementHistory, /session is closing/)
  assert.equal(catalog.activeEntry('/work/proj', 'pi_chat'), undefined)
})

test('close invalidates delayed bridge settlement events', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let settleRun!: () => void
  let releaseHistory!: () => void
  let historyCalls = 0
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => { settleRun() },
      state: { messages: [] },
      prompt: async (_text, options) => {
        options?.preflightResult?.(true)
        await new Promise<void>((resolve) => { settleRun = resolve })
      },
    },
    dispose: async () => {},
  }))
  const originalHistory = catalog.chatHistory.bind(catalog)
  catalog.chatHistory = async (params) => {
    historyCalls++
    if (historyCalls === 1) await new Promise<void>((resolve) => { releaseHistory = resolve })
    return originalHistory(params)
  }
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
  await bridge.handle('chat.subscribe', { subscriptionId: 'sub.1' })
  await bridge.handle('session.create', { cwd: '/work/proj' })
  await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'hello' })
  await new Promise((resolve) => setImmediate(resolve))

  await bridge.handle('session.close', { cwd: '/work/proj', sessionId: 'pi_chat' })
  releaseHistory()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(historyCalls, 1)
  assert.equal(catalog.activeEntry('/work/proj', 'pi_chat'), undefined)
})

test('bridge event subscriptions are explicit and idempotent', async () => {
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', new SidecarSessionCatalog(), true)
  assert.deepEqual((await bridge.handle('chat.subscribe', { subscriptionId: 'sub.1' })).body, { subscribed: true })
  assert.deepEqual((await bridge.handle('chat.subscribe', { subscriptionId: 'sub.1' })).body, { subscribed: true })
  assert.deepEqual((await bridge.handle('chat.unsubscribe', { subscriptionId: 'sub.1' })).body, { unsubscribed: true })
  assert.equal((await bridge.handle('chat.subscribe', { subscriptionId: '../bad' })).status, 400)
})

test('model sanitizer exposes only bounded public fields', () => {
  const models = sanitizeModels([{
    provider: 'local', providerName: 'Local Provider', id: 'model-1', name: 'Model One',
    contextWindow: 32000, maxTokens: 4096, reasoning: true,
    api: 'openai-completions', baseUrl: 'http://secret', headers: { Authorization: 'secret' },
    cost: { input: 1 }, samplingParams: { temperature: 1 }, compat: { hidden: true }, apiKey: 'secret', path: '/secret',
  }])
  assert.deepEqual(models, [{
    providerId: 'local', providerName: 'Local Provider', modelId: 'model-1', name: 'Model One',
    contextWindow: 32000, maxOutputTokens: 4096, reasoning: true,
  }])
  const encoded = JSON.stringify(models)
  for (const hidden of ['api', 'baseUrl', 'headers', 'cost', 'samplingParams', 'compat', 'apiKey', 'path']) {
    assert.equal(encoded.includes(hidden), false)
  }
  assert.throws(() => sanitizeModels([
    { provider: 'local', id: 'same', reasoning: false },
    { provider: 'local', id: 'same', reasoning: false },
  ]), /invalid model catalog/)
  assert.throws(() => sanitizeModels(Array.from({ length: MAX_MODELS + 1 })), /invalid model catalog/)
  assert.throws(() => sanitizeModels([{ provider: 'bad provider', id: 'model', reasoning: false }]), /invalid model catalog/)
  assert.throws(() => sanitizeModels([{ provider: 'local', id: ' model', reasoning: false }]), /invalid model catalog/)
  assert.throws(() => sanitizeModels([{ provider: 'local', id: 'model', contextWindow: 0, reasoning: false }]), /invalid model catalog/)
  assert.deepEqual(sanitizeModels([
    { provider: 'openrouter', id: 'anthropic/claude', providerName: 'Provider [/Users/private/config]', name: 'endpoint:https://secret.invalid/v1', reasoning: false },
    { provider: 'local', id: '/Users/private/model.gguf', reasoning: false },
    { provider: 'local', id: '../private/model.gguf', reasoning: false },
    { provider: 'local', id: 'C:\\private\\model.gguf', reasoning: false },
  ]), [{ providerId: 'openrouter', modelId: 'anthropic/claude', reasoning: false }])
})

test('model list and set use exact SDK snapshot objects and report current selection', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  const first = { provider: 'local', id: 'model-1', name: 'One', contextWindow: 1000, maxTokens: 100, reasoning: false, apiKey: 'hidden' }
  const second = { provider: 'local', id: 'model-2', name: 'Two', contextWindow: 2000, maxTokens: 200, reasoning: true, headers: { Authorization: 'hidden' } }
  const snapshot = [first, second]
  let selected: unknown
  const session: {
    abort(): Promise<void>
    state: { messages: unknown[] }
    model: unknown
    modelRuntime: { getAvailableSnapshot(): readonly unknown[] }
    setModel(model: unknown): Promise<void>
  } = {
    abort: async () => {}, state: { messages: [] }, model: first,
    modelRuntime: { getAvailableSnapshot: () => snapshot },
    setModel: async (model) => { selected = model; session.model = model },
  }
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({ session, dispose: async () => {} }))
  await catalog.createSession({ cwd: '/work/proj' })
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)

  const listed = await bridge.handle('model.list', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.equal(listed.status, 200)
  assert.deepEqual((listed.body as { current: unknown }).current, { providerId: 'local', modelId: 'model-1' })
  assert.equal(JSON.stringify(listed.body).includes('apiKey'), false)

  const set = await bridge.handle('model.set', { cwd: '/work/proj', sessionId: 'pi_chat', providerId: 'local', modelId: 'model-2' })
  assert.deepEqual(set, { status: 200, ok: true, body: { model: { providerId: 'local', modelId: 'model-2' } } })
  assert.equal(selected, second, 'setModel must receive the SDK-owned snapshot object')
  assert.deepEqual((await bridge.handle('model.list', { cwd: '/work/proj', sessionId: 'pi_chat' })).body, {
    models: [
      { providerId: 'local', modelId: 'model-1', name: 'One', contextWindow: 1000, maxOutputTokens: 100, reasoning: false },
      { providerId: 'local', modelId: 'model-2', name: 'Two', contextWindow: 2000, maxOutputTokens: 200, reasoning: true },
    ],
    current: { providerId: 'local', modelId: 'model-2' },
  })
  assert.deepEqual(await bridge.handle('model.set', { cwd: '/work/proj', sessionId: 'pi_chat', providerId: 'local', modelId: 'missing' }), {
    status: 409, ok: false, body: { error: 'model_unavailable' },
  })
  assert.equal((await bridge.handle('model.list', { cwd: '/work/proj', sessionId: 'pi_chat', nativeId: 'forged' })).status, 400)
})

test('model set rejects models omitted from the public catalog', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  const visible = { provider: 'local', id: 'model-1', reasoning: false }
  const hidden = { provider: 'local', id: '/Users/private/model.gguf', reasoning: false }
  let selected: unknown
  const session = {
    abort: async () => {}, state: { messages: [] }, model: visible,
    modelRuntime: { getAvailableSnapshot: () => [visible, hidden] },
    setModel: async (model: unknown) => { selected = model },
  }
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({ session, dispose: async () => {} }))
  await catalog.createSession({ cwd: '/work/proj' })
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)

  assert.deepEqual(await bridge.handle('model.set', {
    cwd: '/work/proj', sessionId: 'pi_chat', providerId: 'local', modelId: '/Users/private/model.gguf',
  }), { status: 409, ok: false, body: { error: 'model_unavailable' } })
  assert.equal(selected, undefined)
})

test('model list uses a temporary read-only session runtime', async () => {
  const catalog = new SidecarSessionCatalog()
  let modelChanges = 0
  let thinkingChanges = 0
  let disposed = 0
  const manager = {
    ...makeManager(),
    appendModelChange: () => { modelChanges++; return 'model-change' },
    appendThinkingLevelChange: () => { thinkingChanges++; return 'thinking-change' },
  }
  const model = { provider: 'local', id: 'model-1', reasoning: false }
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async (readOnlyManager) => {
    ;(readOnlyManager as typeof manager).appendModelChange()
    ;(readOnlyManager as typeof manager).appendThinkingLevelChange()
    return {
      session: { abort: async () => {}, state: { messages: [] }, model, modelRuntime: { getAvailableSnapshot: () => [model] } },
      dispose: async () => { disposed++ },
    }
  })
  await catalog.createSession({ cwd: '/work/proj' })

  const result = await catalog.modelList({ cwd: '/work/proj', sessionId: 'pi_chat' })

  assert.deepEqual(result.current, { providerId: 'local', modelId: 'model-1' })
  assert.equal(modelChanges, 0)
  assert.equal(thinkingChanges, 0)
  assert.equal(disposed, 1)
  assert.equal(catalog.activeEntry('/work/proj', 'pi_chat')?.chatReady, false)
})

test('model set rejects while a chat run is active', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  const model = { provider: 'local', id: 'model-1', reasoning: false }
  let settle!: () => void
  const session = {
    abort: async () => { settle() }, state: { messages: [] as unknown[] }, model,
    modelRuntime: { getAvailableSnapshot: () => [model] }, setModel: async () => {},
    prompt: async (_text: string, options?: { preflightResult?: (accepted: boolean) => void }) => {
      options?.preflightResult?.(true)
      await new Promise<void>((resolve) => { settle = resolve })
    },
  }
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({ session, dispose: async () => {} }))
  await catalog.createSession({ cwd: '/work/proj' })
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
  await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'run' })
  assert.deepEqual(await bridge.handle('model.set', { cwd: '/work/proj', sessionId: 'pi_chat', providerId: 'local', modelId: 'model-1' }), {
    status: 409, ok: false, body: { error: 'session_busy' },
  })
  settle()
})
