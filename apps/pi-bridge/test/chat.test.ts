import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MAX_MODELS, PiBridge, SidecarSessionCatalog, createConfinedReadOnlyTools, createStaticCredentialStore, normalizeTextMessages, sanitizeModels, staticChatModelsPath } from '../dist/main.js'

function makeManager() {
  return {
    getSessionId: () => 'pi_chat',
    getCwd: () => '/work/proj',
  }
}

test('chat history normalizes text and drops unknown SDK content', () => {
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

test('chat history exposes bounded read-only tool records with relative paths', () => {
  const messages = normalizeTextMessages([
    { role: 'user', content: 'inspect', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'toolCall', id: 'native secret id', name: 'read', arguments: { path: '/work/proj/src/main.ts', offset: 1, secret: 'drop' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'native secret id', toolName: 'read', content: [{ type: 'text', text: 'from /work/proj/src/main.ts' }], isError: false, timestamp: 3 },
  ], '/work/proj')
  assert.equal(messages.length, 2)
  assert.equal(messages[1].text, 'Checking.')
  assert.deepEqual(messages[1].tools?.map(({ id, ...tool }) => tool), [{
    name: 'read', input: { path: 'src/main.ts', offset: 1 }, status: 'completed', output: 'from ./src/main.ts',
  }])
  assert.match(messages[1].id, /^pim_[A-Za-z0-9_-]{32}$/)
  assert.match(messages[1].tools?.[0].id || '', /^pit_[A-Za-z0-9_-]{32}$/)
  assert.doesNotMatch(JSON.stringify(messages), /native secret id|\/work\/proj/)
})

test('chat history enforces a cumulative tool output budget', () => {
  const raw: unknown[] = []
  for (let i = 0; i < 8; i += 1) {
    raw.push({ role: 'assistant', content: [{ type: 'toolCall', id: `native-${i}`, name: 'ls', arguments: {} }], timestamp: i * 2 + 1 })
    raw.push({ role: 'toolResult', toolCallId: `native-${i}`, toolName: 'ls', content: [{ type: 'text', text: 'x'.repeat(32 << 10) }], timestamp: i * 2 + 2 })
  }
  const messages = normalizeTextMessages(raw, '/work/proj')
  const outputBytes = messages.flatMap((message) => message.tools ?? []).reduce((total, tool) => total + Buffer.byteLength(tool.output ?? '', 'utf8'), 0)
  assert.equal(outputBytes, 128 << 10)
})

test('chat history bounds raw records and sanitizes execution limits consistently', () => {
  const messages = normalizeTextMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'native-limit', name: 'ls', arguments: { limit: 10_001 } }], timestamp: 1 },
    { role: 'toolResult', toolCallId: 'native-limit', toolName: 'ls', content: [{ type: 'text', text: 'done' }], timestamp: 2 },
  ], '/work/proj')
  assert.deepEqual(messages[0].tools?.[0].input, {})
  const invalidSearch = normalizeTextMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'native-search', name: 'grep', arguments: { pattern: '' } }], timestamp: 1 },
    { role: 'toolResult', toolCallId: 'native-search', toolName: 'grep', content: [{ type: 'text', text: 'rejected' }], timestamp: 2 },
  ], '/work/proj')
  assert.deepEqual(invalidSearch, [])
  const oversized = [{ role: 'assistant', content: 'old', timestamp: 1 }, ...Array.from({ length: 5000 }, (_, index) => ({ role: 'toolResult', toolCallId: `old-${index}`, content: [] }))]
  assert.deepEqual(normalizeTextMessages(oversized, '/work/proj'), [])
})

test('chat history truncates individual content before exposing it', () => {
  const huge = 'x'.repeat(1 << 20)
  const messages = normalizeTextMessages([
    { role: 'assistant', content: [{ type: 'text', text: huge }, { type: 'toolCall', id: 'native-huge', name: 'ls', arguments: {} }], timestamp: 1 },
    { role: 'toolResult', toolCallId: 'native-huge', toolName: 'ls', content: [{ type: 'text', text: huge }], timestamp: 2 },
  ], '/work/proj')
  assert.equal(Buffer.byteLength(messages[0].text ?? '', 'utf8'), 32 << 10)
  assert.equal(Buffer.byteLength(messages[0].tools?.[0].output ?? '', 'utf8'), 32 << 10)
})

test('confined read tool rejects parent traversal and reads inside the workspace', async () => {
  const sdk = await import('@earendil-works/pi-coding-agent')
  const root = mkdtempSync(join(tmpdir(), 'cm-pi-tools-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'cm-pi-tools-outside-'))
  try {
    writeFileSync(join(root, 'inside.txt'), 'inside')
    writeFileSync(join(outside, 'outside.txt'), 'outside')
    const tools = createConfinedReadOnlyTools(sdk as never, root) as Array<{ name: string; execute(id: string, input: Record<string, unknown>): Promise<{ content: Array<{ type: string; text?: string }> }> }>
    assert.deepEqual(tools.map((tool) => tool.name), ['read', 'grep', 'find', 'ls'])
    const read = tools[0]
    const result = await read.execute('call-1', { path: 'inside.txt' })
    assert.equal(result.content[0]?.text, 'inside')
    symlinkSync(join(outside, 'outside.txt'), join(root, 'linked.txt'))
    await assert.rejects(() => read.execute('call-symlink', { path: 'linked.txt' }), /outside workspace/)
    symlinkSync(outside, join(root, 'linked-dir'), 'dir')
    const listed = await tools[3].execute('call-ls', { path: '.' })
    assert.match(listed.content[0]?.text ?? '', /linked-dir/)
    assert.doesNotMatch(listed.content[0]?.text ?? '', /linked-dir\//)
    await assert.rejects(() => read.execute('call-2', { path: join(outside, 'outside.txt') }), /outside workspace/)
    await assert.rejects(() => read.execute('call-3', { path: '../outside.txt' }), /outside workspace/)
    await assert.rejects(() => read.execute('call-limit', { path: 'inside.txt', limit: 10_001 }), /numeric input/)
    await assert.rejects(() => read.execute('call-field', { path: 'inside.txt', command: 'whoami' }), /input field/)
    writeFileSync(join(root, 'huge.txt'), Buffer.alloc((4 << 20) + 1))
    await assert.rejects(() => read.execute('call-huge', { path: 'huge.txt' }), /size is not allowed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('confined tools retain the canonical workspace root for their lifetime', async () => {
  const sdk = await import('@earendil-works/pi-coding-agent')
  const root = mkdtempSync(join(tmpdir(), 'cm-pi-tools-root-'))
  const moved = `${root}-moved`
  const outside = mkdtempSync(join(tmpdir(), 'cm-pi-tools-outside-'))
  try {
    writeFileSync(join(root, 'inside.txt'), 'inside')
    writeFileSync(join(outside, 'inside.txt'), 'outside')
    const tools = createConfinedReadOnlyTools(sdk as never, root) as Array<{ name: string; execute(id: string, input: Record<string, unknown>): Promise<unknown> }>
    renameSync(root, moved)
    symlinkSync(outside, root)
    await assert.rejects(() => tools[0].execute('call-replaced-root', { path: 'inside.txt' }), /workspace changed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(moved, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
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
