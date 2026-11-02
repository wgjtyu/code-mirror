import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SidecarSessionCatalog, SessionBranchError, publicMessageID } from '../dist/main.js'

type FakeEntry = {
  id: string
  parentId: string | null
  type: 'message'
  message: { role: 'user' | 'assistant'; content: string; timestamp: number }
}

type FakeData = {
  cwd: string
  sessionDir: string
  sourceId: string
  sourceFile: string
  entries: FakeEntry[]
  name: string
}

function makeEntries(): FakeEntry[] {
  return [
    { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: 'first', timestamp: 1000 } },
    { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'assistant', content: 'answer one', timestamp: 2000 } },
    { id: 'e3', parentId: 'e2', type: 'message', message: { role: 'user', content: 'second', timestamp: 3000 } },
    { id: 'e4', parentId: 'e3', type: 'message', message: { role: 'assistant', content: 'answer two', timestamp: 4000 } },
  ]
}

function branchEntries(entries: FakeEntry[], leafId: string): FakeEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const path: FakeEntry[] = []
  let current = byId.get(leafId)
  while (current) {
    path.unshift(current)
    current = current.parentId ? byId.get(current.parentId) : undefined
  }
  return path
}

class FakeManager {
  entries: FakeEntry[]
  contextMessages: unknown[]
  currentId: string
  currentFile: string
  leafId: string | null
  name: string
  private readonly data: FakeData
  constructor(data: FakeData, entries: FakeEntry[], currentId: string, currentFile: string, leafId: string | null, name: string) {
    this.data = data
    this.entries = entries
    this.contextMessages = entries.map((entry) => entry.message)
    this.currentId = currentId
    this.currentFile = currentFile
    this.leafId = leafId
    this.name = name
  }
  getSessionId() { return this.currentId }
  getCwd() { return this.data.cwd }
  getSessionFile() { return this.currentFile }
  getSessionDir() { return this.data.sessionDir }
  getSessionName() { return this.name }
  getLeafId() { return this.leafId }
  getEntry(id: string) { return this.entries.find((entry) => entry.id === id) }
  buildContextEntries() { return this.entries }
  list() { return Promise.resolve([]) }
  appendSessionInfo() { return 'info' }
  newSession() {
    this.currentId = `first_${Math.random().toString(36).slice(2, 8)}`
    this.currentFile = join(this.data.sessionDir, `${this.currentId}.jsonl`)
    this.entries = []
    this.contextMessages = []
    this.leafId = null
    this.name = ''
    return this.currentFile
  }
  createBranchedSession(leafId: string) {
    const branch = branchEntries(this.entries, leafId)
    this.currentId = `branch_${Math.random().toString(36).slice(2, 8)}`
    this.currentFile = join(this.data.sessionDir, `${this.currentId}.jsonl`)
    this.entries = branch
    this.contextMessages = branch.map((entry) => entry.message)
    this.leafId = leafId
    // 模拟 Pi：只有分支中含助手消息时才立即写文件。
    if (branch.some((entry) => entry.message.role === 'assistant')) {
      writeFileSync(this.currentFile, '{"type":"session","version":3}\n')
    }
    return this.currentFile
  }
}

function makeSessionManager(data: FakeData) {
  return {
    create() {
      return new FakeManager(data, [], `create_${Math.random().toString(36).slice(2, 8)}`, join(data.sessionDir, 'create.jsonl'), null, '')
    },
    open(path: string) {
      if (path !== data.sourceFile) throw new Error('unexpected open')
      return new FakeManager(data, data.entries, data.sourceId, data.sourceFile, 'e4', data.name)
    },
    async list() { return [] },
    async listAll() {
      return [{
        path: data.sourceFile,
        id: data.sourceId,
        cwd: data.cwd,
        name: data.name,
        firstMessage: 'first',
        allMessagesText: 'first answer one second answer two',
        created: new Date('2026-01-01T00:00:00Z'),
        modified: new Date('2026-01-02T00:00:00Z'),
        messageCount: data.entries.length,
      }]
    },
  }
}

function makeRuntimeFactory() {
  const calls = { sessions: [] as string[], abort: 0, dispose: 0 }
  const factory = async (manager: { getSessionId(): string; contextMessages: unknown[] }) => {
    calls.sessions.push(manager.getSessionId())
    return {
      session: {
        state: { messages: manager.contextMessages },
        abort: async () => { calls.abort++ },
      },
      dispose: async () => { calls.dispose++ },
    }
  }
  return { factory, calls }
}

function setup() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'cm-pi-branch-')))
  const sourceFile = join(cwd, 'source.jsonl')
  writeFileSync(sourceFile, '{"type":"session","version":3}\n')
  const data: FakeData = {
    cwd,
    sessionDir: cwd,
    sourceId: 'source_1',
    sourceFile,
    entries: makeEntries(),
    name: 'Source title',
  }
  const catalog = new SidecarSessionCatalog()
  const sm = makeSessionManager(data)
  catalog.setSessionManager(sm as unknown as never)
  const { factory, calls } = makeRuntimeFactory()
  catalog.setRuntimeFactory(factory as unknown as never)
  return { cwd, sourceFile, data, catalog, sm, factory, calls }
}

test('fork creates a new session before the selected user message and keeps the source active', async () => {
  const { cwd, catalog, calls } = setup()
  try {
    const messageId = publicMessageID(2, 'user', 3000)
    const result = await catalog.forkSession({ cwd, sessionId: 'source_1', messageId })
    assert.equal(result.text, 'second')
    assert.notEqual(result.session.nativeId, 'source_1')
    assert.equal(result.session.cwd, cwd)
    assert.equal(result.session.messageCount, 2)
    assert.equal(result.session.persisted, true)
    assert.equal(result.session.active, true)
    assert.ok(catalog.activeEntry(cwd, 'source_1'))
    assert.deepEqual(calls.sessions, ['source_1', result.session.nativeId])

    const sessions = await catalog.listSessions(cwd)
    assert.equal(sessions.length, 2)
    assert.ok(sessions.some((session) => session.nativeId === 'source_1' && session.active))
    assert.ok(sessions.some((session) => session.nativeId === result.session.nativeId && session.active))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('fork before the first user message creates an empty unpersisted session', async () => {
  const { cwd, catalog } = setup()
  try {
    const messageId = publicMessageID(0, 'user', 1000)
    const result = await catalog.forkSession({ cwd, sessionId: 'source_1', messageId })
    assert.equal(result.text, 'first')
    assert.equal(result.session.messageCount, 0)
    assert.equal(result.session.persisted, false)
    assert.equal(result.session.active, true)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('clone copies the current active branch', async () => {
  const { cwd, catalog } = setup()
  try {
    const result = await catalog.cloneSession({ cwd, sessionId: 'source_1' })
    assert.notEqual(result.nativeId, 'source_1')
    assert.equal(result.messageCount, 4)
    assert.equal(result.persisted, true)
    assert.equal(result.active, true)
    assert.ok(catalog.activeEntry(cwd, 'source_1'))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('fork and clone reject a busy source session', async () => {
  const { cwd, catalog } = setup()
  try {
    await catalog.getSession({ cwd, sessionId: 'source_1' })
    const active = catalog.activeEntry(cwd, 'source_1')!
    active.chatRun = Promise.resolve()
    await assert.rejects(
      () => catalog.forkSession({ cwd, sessionId: 'source_1', messageId: publicMessageID(2, 'user', 3000) }),
      (error: unknown) => error instanceof SessionBranchError && error.code === 'session_busy',
    )
    await assert.rejects(
      () => catalog.cloneSession({ cwd, sessionId: 'source_1' }),
      (error: unknown) => error instanceof SessionBranchError && error.code === 'session_busy',
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('fork rejects an unknown public message id', async () => {
  const { cwd, catalog } = setup()
  try {
    await assert.rejects(
      () => catalog.forkSession({ cwd, sessionId: 'source_1', messageId: publicMessageID(99, 'user', 3000) }),
      (error: unknown) => error instanceof SessionBranchError && error.code === 'fork_message_not_found',
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
