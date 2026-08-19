import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PiBridge, SidecarSessionCatalog, createStaticCredentialStore, normalizeTextMessages } from '../dist/main.js'

function makeManager() {
  return {
    getSessionId: () => 'pi_chat',
    getCwd: () => '/work/proj',
  }
}

test('chat history normalizes only timestamped user and assistant text', () => {
  assert.deepEqual(normalizeTextMessages([
    { role: 'user', content: 'hello', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'world' }, { type: 'toolCall', id: 'tool' }], timestamp: 2 },
    { role: 'toolResult', content: [{ type: 'text', text: 'secret tool output' }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'image' }], timestamp: 4 },
  ]), [
    { role: 'user', text: 'hello', createdAt: '1970-01-01T00:00:00.001Z' },
    { role: 'assistant', text: 'world', createdAt: '1970-01-01T00:00:00.002Z' },
  ])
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
    session: { abort: async () => {}, messages: [] },
    dispose: async () => {},
  }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => { aborted++ },
      messages: [{ role: 'user', content: 'earlier', timestamp: 5 }],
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
  assert.deepEqual(history.body, { messages: [{ role: 'user', text: 'earlier', createdAt: '1970-01-01T00:00:00.005Z' }] })

  const prompt = await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: '/literal prompt' })
  assert.deepEqual(prompt.body, { accepted: true })
  assert.deepEqual(created, ['/literal prompt'])
  assert.equal(promptOptions?.expandPromptTemplates, false)

  const cancel = await bridge.handle('chat.cancel', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.deepEqual(cancel.body, { canceled: true })
  assert.equal(aborted, 1)
})
