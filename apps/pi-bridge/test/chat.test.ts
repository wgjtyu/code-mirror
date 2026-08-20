import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PiBridge, SidecarSessionCatalog, createStaticCredentialStore, normalizeTextMessages, staticChatModelsPath } from '../dist/main.js'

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
