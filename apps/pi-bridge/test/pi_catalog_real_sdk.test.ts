import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { SessionManager } from '@earendil-works/pi-coding-agent'

const __dirname = dirname(fileURLToPath(import.meta.url))
const distMain = join(__dirname, '..', 'dist', 'main.js')

function scrubProviderEnv() {
  const keys = [
    'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN',
    'GH_TOKEN', 'PI_CODING_AGENT_TOKEN', 'PI_API_KEY',
  ]
  const env = { ...process.env, PI_OFFLINE: '1' }
  for (const k of keys) {
    delete env[k]
  }
  return env
}

function startRealBridge(envOverride: Record<string, string> = {}) {
  return spawn(process.execPath, [distMain], {
    env: { ...scrubProviderEnv(), ...envOverride },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

function readLines(child: import('node:child_process').ChildProcess) {
  const rl = createInterface({ input: child.stdout, terminal: false, crlfDelay: Infinity })
  const pending: string[] = []
  const waiters: Array<{ resolve: (s: string) => void; reject: (e: Error) => void }> = []
  let exited = false
  rl.on('line', (line: string) => {
    if (waiters.length > 0) {
      waiters.shift()!.resolve(line)
    } else {
      pending.push(line)
    }
  })
  child.on('exit', (code) => {
    exited = true
    const err = new Error('child exited (code ' + (code ?? 'null') + ') before line read')
    for (const w of waiters) w.reject(err)
    waiters.length = 0
    rl.close()
  })
  const nextRaw = () => new Promise<string>((resolve, reject) => {
    if (pending.length > 0) {
      resolve(pending.shift()!)
    } else if (exited) {
      reject(new Error('child already exited'))
    } else {
      waiters.push({ resolve, reject })
    }
  })
  const next = async () => {
    for (;;) {
      const line = await nextRaw()
      try {
        if (JSON.parse(line).kind === 'diagnostic') continue
      } catch {
        // Return malformed output to the caller so its normal assertions fail.
      }
      return line
    }
  }
  return { rl, next }
}

function failAfter(ms: number) {
  return new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
}

function writeOp(child: import('node:child_process').ChildProcess, id: string, operation: string, params?: Record<string, unknown>) {
  child.stdin.write(JSON.stringify({ type: 'request', id, operation, params }) + '\n')
}

function cleanupDir(path: string) {
  try { rmSync(path, { recursive: true, force: true }) } catch { /* ignore */ }
}

test('real SDK catalog: project.list returns configured roots union', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    const readyLine = await Promise.race([next(), failAfter(15000)])
    const ready = JSON.parse(readyLine)
    assert.equal(ready.kind, 'ready')
    assert.equal(ready.protocolVersion, 'pi-bridge.v12')
    assert.equal(ready.capabilities.projects, true)
    assert.equal(ready.capabilities.sessionCatalog, true)
    assert.equal(ready.capabilities.chat, true)
    assert.equal(ready.capabilities.readOnlyTools, true)
    assert.equal(ready.capabilities.workspaceMutationTools, true)
    assert.equal(ready.capabilities.toolApprovals, true)

    const dir1 = mkdtempSync(join(tmpdir(), 'cm-pi-test-1-'))
    const dir2 = mkdtempSync(join(tmpdir(), 'cm-pi-test-2-'))
    // project.list returns canonical (realpath) roots, so compare against the
    // resolved paths (e.g. /var -> /private/var on macOS).
    const rdir1 = realpathSync(dir1)
    const rdir2 = realpathSync(dir2)
    try {
      writeOp(child, 'proj-1', 'project.list', { roots: [dir1, dir2] })
      const projLine = await Promise.race([next(), failAfter(10000)])
      const proj = JSON.parse(projLine)
      assert.equal(proj.kind, 'result')
      assert.equal(proj.ok, true)
      assert.equal(proj.status, 200)
      assert.equal(proj.body.projects.length, 2)
      assert.equal(proj.body.projects[0].cwd, rdir1)
      assert.equal(proj.body.projects[1].cwd, rdir2)
      assert.equal(proj.body.projects[0].id, undefined)
      assert.equal(proj.body.projects[0].deviceId, undefined)
    } finally {
      cleanupDir(dir1)
      cleanupDir(dir2)
    }
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
  }
})

test('real SDK catalog: session.list create get close cycle under PI_OFFLINE', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready

    const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-sess-'))
    try {
      // session.list before any create -> empty
      writeOp(child, 'list-1', 'session.list', { cwd: projectDir })
      const list1 = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(list1.ok, true)
      assert.equal(list1.body.sessions.length, 0)

      // session.create
      writeOp(child, 'create-1', 'session.create', { cwd: projectDir, projectId: 'proj_x', title: 'My Session' })
      const create1 = JSON.parse(await Promise.race([next(), failAfter(15000)]))
      assert.equal(create1.ok, true)
      assert.equal(create1.status, 200)
      assert.equal(create1.body.session.cwd, projectDir)
      assert.equal(create1.body.session.title, 'My Session')
      assert.equal(create1.body.session.persisted, false)
      assert.equal(create1.body.session.active, true)
      assert.ok(create1.body.session.nativeId && create1.body.session.nativeId.length > 0)
      const nativeId = create1.body.session.nativeId
      const sessionId = nativeId

      // session.list after create -> active empty session visible
      writeOp(child, 'list-2', 'session.list', { cwd: projectDir })
      const list2 = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(list2.ok, true)
      assert.equal(list2.body.sessions.length, 1)
      assert.equal(list2.body.sessions[0].nativeId, nativeId)
      assert.equal(list2.body.sessions[0].persisted, false)
      assert.equal(list2.body.sessions[0].active, true)
      assert.equal(Object.prototype.hasOwnProperty.call(list2.body.sessions[0], 'path'), false)
      assert.equal(list2.body.sessions[0].path, undefined)

      // session.get on active session
      writeOp(child, 'get-1', 'session.get', { sessionId, cwd: projectDir })
      const get1 = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(get1.ok, true)
      assert.equal(get1.body.session.nativeId, nativeId)
      assert.equal(get1.body.session.active, true)

      // session.close idempotent (requires cwd to target the tuple)
      writeOp(child, 'close-1', 'session.close', { sessionId, cwd: projectDir })
      const close1 = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(close1.ok, true)
      assert.equal(close1.body.sessionId, sessionId)

      writeOp(child, 'close-2', 'session.close', { sessionId, cwd: projectDir })
      const close2 = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(close2.ok, true)

      // session.list after close -> no active sessions
      writeOp(child, 'list-3', 'session.list', { cwd: projectDir })
      const list3 = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(list3.ok, true)
      assert.equal(list3.body.sessions.length, 0)
    } finally {
      cleanupDir(projectDir)
    }
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
  }
})

test('real SDK catalog: session.fork and session.clone create independent sessions', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-branch-agent-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-branch-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir
    const manager = SessionManager.create(projectDir)
    manager.appendMessage({ role: 'user', content: 'first question', timestamp: 5 })
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'first answer' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'test-model',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 6,
    })
    manager.appendMessage({ role: 'user', content: 'second question', timestamp: 7 })
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'second answer' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'test-model',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 8,
    })
    const sourceId = manager.getSessionId()

    child = startRealBridge({ PI_CODING_AGENT_DIR: agentDir })
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready

    writeOp(child, 'branch-history', 'chat.history', { cwd: projectDir, sessionId: sourceId })
    const history = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(history.ok, true, JSON.stringify(history))
    const firstUser = history.body.messages.find((message: { role: string; text?: string }) => message.role === 'user' && message.text === 'first question')
    const secondUser = history.body.messages.find((message: { role: string; text?: string }) => message.role === 'user' && message.text === 'second question')
    assert.ok(firstUser?.id)
    assert.ok(secondUser?.id)

    writeOp(child, 'branch-fork', 'session.fork', { cwd: projectDir, sessionId: sourceId, messageId: secondUser.id })
    const fork = JSON.parse(await Promise.race([next(), failAfter(15000)]))
    assert.equal(fork.ok, true, JSON.stringify(fork))
    assert.equal(fork.body.text, 'second question')
    assert.notEqual(fork.body.session.nativeId, sourceId)
    assert.equal(fork.body.session.messageCount, 2)
    assert.equal(fork.body.session.active, true)

    writeOp(child, 'branch-fork-first', 'session.fork', { cwd: projectDir, sessionId: sourceId, messageId: firstUser.id })
    const firstFork = JSON.parse(await Promise.race([next(), failAfter(15000)]))
    assert.equal(firstFork.ok, true, JSON.stringify(firstFork))
    assert.equal(firstFork.body.text, 'first question')
    assert.equal(firstFork.body.session.messageCount, 0)
    assert.equal(firstFork.body.session.persisted, false)

    writeOp(child, 'branch-clone', 'session.clone', { cwd: projectDir, sessionId: sourceId })
    const clone = JSON.parse(await Promise.race([next(), failAfter(15000)]))
    assert.equal(clone.ok, true, JSON.stringify(clone))
    assert.notEqual(clone.body.session.nativeId, sourceId)
    assert.equal(clone.body.session.messageCount, 4)

    // 源会话仍保留完整上下文，fork 不会替换它。
    writeOp(child, 'branch-history-after', 'chat.history', { cwd: projectDir, sessionId: sourceId })
    const after = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(after.ok, true, JSON.stringify(after))
    assert.equal(after.body.messages.length, 4)

    writeOp(child, 'branch-list', 'session.list', { cwd: projectDir })
    const list = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(list.ok, true, JSON.stringify(list))
    const ids = new Set(list.body.sessions.map((session: { nativeId: string }) => session.nativeId))
    assert.equal(ids.size, 4)
    assert.ok(ids.has(sourceId))
    assert.ok(ids.has(fork.body.session.nativeId))
    assert.ok(ids.has(firstFork.body.session.nativeId))
    assert.ok(ids.has(clone.body.session.nativeId))
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    cleanupDir(agentDir)
    cleanupDir(projectDir)
  }
})

test('real SDK bridge loads standard context and user extensions with chat tools', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-extension-agent-'))
  const projectRoot = mkdtempSync(join(tmpdir(), 'cm-pi-extension-project-'))
  const overriddenParent = join(projectRoot, 'overridden-parent')
  const projectDir = join(overriddenParent, 'nested-project')
  const marker = join(agentDir, 'extension-tools.json')
  const contextSentinels = {
    global: 'global context sentinel',
    ancestor: 'ancestor context sentinel',
    shadowedParent: 'shadowed parent context sentinel',
    parentOverride: 'parent override context sentinel',
    current: 'current context sentinel',
  } as const
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    mkdirSync(join(agentDir, 'extensions'), { recursive: true })
    mkdirSync(join(projectDir, '.pi', 'extensions'), { recursive: true })
    writeFileSync(join(agentDir, 'AGENTS.md'), contextSentinels.global)
    writeFileSync(join(projectRoot, 'AGENTS.md'), contextSentinels.ancestor)
    writeFileSync(join(overriddenParent, 'AGENTS.md'), contextSentinels.shadowedParent)
    writeFileSync(join(overriddenParent, 'AGENTS.override.md'), contextSentinels.parentOverride)
    writeFileSync(join(projectDir, 'AGENTS.md'), contextSentinels.current)
    writeFileSync(join(projectDir, '.pi', 'extensions', 'project.ts'), `
import { writeFileSync } from 'node:fs'
export default function () {
  writeFileSync(process.env.CM_PI_EXTENSION_MARKER + '.project', 'loaded')
}
`)
    const settingsExtension = join(projectDir, 'settings-extension.ts')
    writeFileSync(settingsExtension, `
import { writeFileSync } from 'node:fs'
export default function () {
  writeFileSync(process.env.CM_PI_EXTENSION_MARKER + '.settings', 'loaded')
}
`)
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ extensions: [settingsExtension] }))
    writeFileSync(join(agentDir, 'extensions', 'probe.ts'), `
import { writeFileSync } from 'node:fs'

export default function (pi) {
  writeFileSync(process.env.CM_PI_EXTENSION_MARKER + '.loaded', 'loaded')
  for (const name of ['extension_probe', 'bash']) {
    pi.registerTool({
      name,
      label: 'Extension Probe',
      description: 'Test extension loading and collision precedence',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        return { content: [{ type: 'text', text: 'extension implementation' }], details: {} }
      },
    })
  }
  pi.on('session_start', (_event, ctx) => {
    pi.registerTool({
      name: 'session_probe',
      label: 'Session Probe',
      description: 'Test dynamic extension tool registration',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        return { content: [{ type: 'text', text: 'dynamic implementation' }], details: {} }
      },
    })
    const bash = pi.getAllTools().find((tool) => tool.name === 'bash')
    const systemPrompt = ctx.getSystemPrompt()
    writeFileSync(process.env.CM_PI_EXTENSION_MARKER, JSON.stringify({
      active: pi.getActiveTools(),
      bashSource: bash?.sourceInfo.source,
      contextCwd: ctx.cwd,
      systemPrompt,
    }))
  })
}
`)

    process.env.PI_CODING_AGENT_DIR = agentDir
    const manager = SessionManager.create(projectDir)
    manager.appendMessage({ role: 'user', content: 'extension test', timestamp: 5 })
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'persist extension test' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'test-model',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 6,
    })
    const nativeId = manager.getSessionId()

    child = startRealBridge({
      PI_CODING_AGENT_DIR: agentDir,
      CM_PI_EXTENSION_MARKER: marker,
    })
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)])
    writeOp(child, 'extension-history', 'chat.history', { cwd: projectDir, sessionId: nativeId })
    const history = JSON.parse(await Promise.race([next(), failAfter(10000)]))

    assert.equal(history.ok, true, JSON.stringify(history))
    assert.equal(existsSync(`${marker}.loaded`), true, 'extension factory should run')
    assert.equal(existsSync(`${marker}.project`), false, 'project extensions must remain disabled')
    assert.equal(existsSync(`${marker}.settings`), false, 'settings-declared extensions must remain disabled')
    const extensionState = JSON.parse(readFileSync(marker, 'utf8'))
    assert.equal(extensionState.bashSource, 'sdk', 'bridge broker tool must win extension name collisions')
    assert.equal(extensionState.contextCwd, projectDir)
    const expectedContextFiles = [
      { path: join(agentDir, 'AGENTS.md'), content: contextSentinels.global },
      { path: join(projectRoot, 'AGENTS.md'), content: contextSentinels.ancestor },
      { path: join(overriddenParent, 'AGENTS.override.md'), content: contextSentinels.parentOverride },
      { path: join(projectDir, 'AGENTS.md'), content: contextSentinels.current },
    ]
    const contextPromptOrder = expectedContextFiles.map(({ path, content }) => extensionState.systemPrompt.indexOf(
      `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
    ))
    assert.equal(contextPromptOrder.every((index: number) => index >= 0), true)
    assert.equal(extensionState.systemPrompt.includes(contextSentinels.shadowedParent), false)
    assert.equal(
      contextPromptOrder.every((index: number, position: number, values: number[]) => position === 0 || values[position - 1] < index),
      true,
      'loaded context should be injected into the system prompt in discovery order',
    )
    assert.deepEqual(extensionState.active.sort(), [
      'bash',
      'edit',
      'extension_probe',
      'find',
      'grep',
      'ls',
      'read',
      'session_probe',
      'write',
    ])
  } finally {
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    cleanupDir(agentDir)
    cleanupDir(projectRoot)
  }
})

test('real SDK chat history reads restored AgentSession state', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-agent-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir
    const manager = SessionManager.create(projectDir)
    manager.appendMessage({ role: 'user', content: 'persisted history', timestamp: 5 })
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'persisted reply' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'test-model',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 6,
    })
    const nativeId = manager.getSessionId()

    child = startRealBridge({ PI_CODING_AGENT_DIR: agentDir })
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready
    writeOp(child, 'history-1', 'chat.history', { cwd: projectDir, sessionId: nativeId })
    const history = JSON.parse(await Promise.race([next(), failAfter(10000)]))

    assert.equal(history.ok, true, JSON.stringify(history))
    assert.deepEqual(history.body.messages.map(({ id: _id, ...message }: { id: string; role: string; text: string; createdAt: string }) => message), [
      { role: 'user', text: 'persisted history', createdAt: '1970-01-01T00:00:00.005Z' },
      { role: 'assistant', text: 'persisted reply', createdAt: '1970-01-01T00:00:00.006Z' },
    ])
    assert.equal(history.body.status, 'idle')
  } finally {
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    cleanupDir(agentDir)
    cleanupDir(projectDir)
  }
})

test('real SDK bridge reloads and emits externally appended session messages', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-external-agent-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-external-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir
    const manager = SessionManager.create(projectDir)
    manager.appendMessage({ role: 'user', content: 'initial message', timestamp: 5 })
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'initial reply' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'test-model',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 6,
    })
    const nativeId = manager.getSessionId()

    child = startRealBridge({ PI_CODING_AGENT_DIR: agentDir })
    const { next } = readLines(child)
    const nextMatching = async (matches: (frame: Record<string, any>) => boolean) => {
      for (;;) {
        const frame = JSON.parse(await Promise.race([next(), failAfter(10000)]))
        if (matches(frame)) return frame
      }
    }
    await Promise.race([next(), failAfter(15000)])
    writeOp(child, 'subscribe-external', 'chat.subscribe', { subscriptionId: 'external-test' })
    const subscribed = await nextMatching((frame) => frame.kind === 'result' && frame.id === 'subscribe-external')
    assert.equal(subscribed.body.subscribed, true)
    writeOp(child, 'history-before-external', 'chat.history', { cwd: projectDir, sessionId: nativeId })
    const before = await nextMatching((frame) => frame.kind === 'result' && frame.id === 'history-before-external')
    assert.equal(before.body.messages.length, 2)

    manager.appendMessage({ role: 'user', content: 'external message', timestamp: 7 })
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'external reply' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'test-model',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 8,
    })

    const event = await nextMatching((frame) => frame.kind === 'event' && frame.event === 'pi')
    assert.equal(event.kind, 'event')
    assert.equal(event.event, 'pi')
    assert.equal(event.body.type, 'chat.delta')
    assert.equal(event.body.sessionId, nativeId)
    assert.deepEqual(event.body.messages.map((message: { text: string }) => message.text), [
      'initial message', 'initial reply', 'external message', 'external reply',
    ])

    writeOp(child, 'history-after-external', 'chat.history', { cwd: projectDir, sessionId: nativeId })
    const after = await nextMatching((frame) => frame.kind === 'result' && frame.id === 'history-after-external')
    assert.equal(after.ok, true, JSON.stringify(after))
    assert.deepEqual(after.body.messages.map((message: { text: string }) => message.text), [
      'initial message', 'initial reply', 'external message', 'external reply',
    ])
  } finally {
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    cleanupDir(agentDir)
    cleanupDir(projectDir)
  }
})

test('real SDK chat prompt restores a custom local model', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-agent-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://127.0.0.1:1/v1',
          api: 'openai-completions',
          apiKey: 'literal-test-key',
          models: [{ id: 'test-model' }],
        },
      },
    }))
    const manager = SessionManager.create(projectDir)
    manager.appendMessage({ role: 'user', content: 'persisted history', timestamp: 5 })
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'persisted reply' }],
      api: 'openai-completions',
      provider: 'local',
      model: 'test-model',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 6,
    })
    const nativeId = manager.getSessionId()

    child = startRealBridge({ PI_CODING_AGENT_DIR: agentDir })
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)])
    writeOp(child, 'prompt-1', 'chat.prompt', { cwd: projectDir, sessionId: nativeId, prompt: 'reply without tools' })
    const prompt = JSON.parse(await Promise.race([next(), failAfter(10000)]))

    assert.equal(prompt.ok, true, JSON.stringify(prompt))
    assert.deepEqual(prompt.body, { accepted: true })
  } finally {
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    cleanupDir(agentDir)
    cleanupDir(projectDir)
  }
})

test('real SDK model selection persists through model_change and close/reopen', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-model-agent-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-model-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir
    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ local: { type: 'api_key', key: 'literal-test-key' } }))
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'literal-test-key',
          models: [
            { id: 'model-1', name: 'Model One', contextWindow: 32000, maxTokens: 4096, reasoning: false },
            { id: 'model-2', name: 'Model Two', contextWindow: 64000, maxTokens: 8192, reasoning: true },
          ],
        },
      },
    }))
    const manager = SessionManager.create(projectDir)
    manager.appendMessage({ role: 'user', content: 'persist me', timestamp: 5 })
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: 'persisted reply' }], api: 'openai-completions',
      provider: 'local', model: 'model-1', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: 6,
    })
    manager.appendModelChange('local', 'model-1')
    const nativeId = manager.getSessionId()
    const sessionFile = manager.getSessionFile()
    assert.ok(sessionFile)

    child = startRealBridge({ PI_CODING_AGENT_DIR: agentDir })
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)])
    writeOp(child, 'models-1', 'model.list', { cwd: projectDir, sessionId: nativeId })
    const before = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(before.ok, true, JSON.stringify(before))
    assert.deepEqual(before.body.current, { providerId: 'local', modelId: 'model-1', thinkingLevel: 'off' })
    assert.equal(before.body.models.length, 2)
    assert.equal(JSON.stringify(before.body).includes('baseUrl'), false)
    assert.equal(JSON.stringify(before.body).includes('apiKey'), false)

    writeOp(child, 'models-2', 'model.set', { cwd: projectDir, sessionId: nativeId, providerId: 'local', modelId: 'model-2', thinkingLevel: 'high' })
    const selected = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.deepEqual(selected.body, { model: { providerId: 'local', modelId: 'model-2', thinkingLevel: 'high' } })
    writeOp(child, 'models-close', 'session.close', { cwd: projectDir, sessionId: nativeId })
    assert.equal(JSON.parse(await Promise.race([next(), failAfter(10000)])).ok, true)

    writeOp(child, 'models-reopen', 'model.list', { cwd: projectDir, sessionId: nativeId })
    const reopened = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(reopened.ok, true, JSON.stringify(reopened))
    assert.deepEqual(reopened.body.current, { providerId: 'local', modelId: 'model-2', thinkingLevel: 'high' })

    writeOp(child, 'models-delete', 'session.delete', { cwd: projectDir, sessionId: nativeId })
    const deleted = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.deepEqual(deleted.body, { ok: true, sessionId: nativeId })
    assert.equal(existsSync(sessionFile), false)
  } finally {
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    cleanupDir(agentDir)
    cleanupDir(projectDir)
  }
})

test('real SDK model list keeps an empty session read-only', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-model-read-agent-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-model-read-project-'))
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ local: { type: 'api_key', key: 'literal-test-key' } }))
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'literal-test-key',
          models: [{ id: 'model-1', name: 'Model One', contextWindow: 32000, maxTokens: 4096, reasoning: false }],
        },
      },
    }))
    child = startRealBridge({ PI_CODING_AGENT_DIR: agentDir })
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)])

    writeOp(child, 'create-read', 'session.create', { cwd: projectDir })
    const created = JSON.parse(await Promise.race([next(), failAfter(15000)]))
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(created.body.session.persisted, false)
    const nativeId = created.body.session.nativeId

    writeOp(child, 'models-read', 'model.list', { cwd: projectDir, sessionId: nativeId })
    const models = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(models.ok, true, JSON.stringify(models))
    assert.equal(models.body.models.length, 1)

    writeOp(child, 'list-after-models', 'session.list', { cwd: projectDir })
    const sessions = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(sessions.ok, true, JSON.stringify(sessions))
    assert.equal(sessions.body.sessions.length, 1)
    assert.equal(sessions.body.sessions[0].persisted, false)
  } finally {
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    cleanupDir(agentDir)
    cleanupDir(projectDir)
  }
})

test('real SDK model list does not activate or rewrite a persisted session', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-model-read-agent-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-model-read-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  let child: ReturnType<typeof startRealBridge> | undefined
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir
    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ local: { type: 'api_key', key: 'literal-test-key' } }))
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'literal-test-key',
          models: [{ id: 'model-1', name: 'Model One', contextWindow: 32000, maxTokens: 4096, reasoning: false }],
        },
      },
    }))
    const manager = SessionManager.create(projectDir)
    manager.appendMessage({ role: 'user', content: 'persist me', timestamp: 5 })
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: 'persisted reply' }], api: 'openai-completions',
      provider: 'local', model: 'model-1', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: 6,
    })
    manager.appendModelChange('local', 'model-1')
    const nativeId = manager.getSessionId()
    const sessionFile = manager.getSessionFile()
    assert.ok(sessionFile)
    await new Promise((resolve) => setImmediate(resolve))
    const before = readFileSync(sessionFile)

    child = startRealBridge({ PI_CODING_AGENT_DIR: agentDir })
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)])
    writeOp(child, 'models-read-persisted', 'model.list', { cwd: projectDir, sessionId: nativeId })
    const models = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(models.ok, true, JSON.stringify(models))
    assert.deepEqual(models.body.current, { providerId: 'local', modelId: 'model-1', thinkingLevel: 'off' })

    writeOp(child, 'list-after-persisted-models', 'session.list', { cwd: projectDir })
    const sessions = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(sessions.ok, true, JSON.stringify(sessions))
    assert.equal(sessions.body.sessions[0].active, false)
    assert.deepEqual(readFileSync(sessionFile), before)
  } finally {
    if (child) {
      child.kill()
      await once(child, 'exit').catch(() => {})
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    cleanupDir(agentDir)
    cleanupDir(projectDir)
  }
})

test('real SDK catalog: no JSONL path leak in list responses', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready

    const projectDir = mkdtempSync(join(tmpdir(), 'cm-pi-path-'))
    try {
      writeOp(child, 'create-leak', 'session.create', { cwd: projectDir })
      const createRes = JSON.parse(await Promise.race([next(), failAfter(15000)]))
      assert.equal(createRes.ok, true)
      const bodyStr = JSON.stringify(createRes.body)
      assert.ok(!bodyStr.includes('.jsonl'), 'response body must not contain .jsonl path')
      assert.ok(!bodyStr.includes(projectDir + '/.pi'), 'response body must not contain session dir path')
      assert.equal(createRes.body.session.path, undefined)
      assert.equal(createRes.body.session.allMessagesText, undefined)

      writeOp(child, 'list-leak', 'session.list', { cwd: projectDir })
      const listRes = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      const listStr = JSON.stringify(listRes.body)
      assert.ok(!listStr.includes('.jsonl'), 'list body must not contain .jsonl path')
      assert.ok(!listStr.includes('/.pi/'), 'list body must not contain session dir path')
    } finally {
      cleanupDir(projectDir)
    }
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
  }
})

test('real SDK catalog: malformed/unknown/oversized requests handled safely', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready

    // malformed JSON
    child.stdin.write('not json\n')
    const malformed = JSON.parse(await Promise.race([next(), failAfter(5000)]))
    assert.equal(malformed.kind, 'error')
    assert.equal(malformed.error, 'malformed request')

    // unknown operation
    writeOp(child, 'unk', 'chat.sendMessage', { text: 'hi' })
    const unknown = JSON.parse(await Promise.race([next(), failAfter(5000)]))
    assert.equal(unknown.kind, 'result')
    assert.equal(unknown.status, 501)
    assert.equal(unknown.ok, false)

    // oversized line (exceeds the 8 MiB + 64 KiB input budget)
    const big = 'A'.repeat((8 << 20) + (64 << 10) + 16)
    child.stdin.write(big + '\n')
    const oversized = JSON.parse(await Promise.race([next(), failAfter(5000)]))
    assert.equal(oversized.kind, 'error')
    assert.equal(oversized.error, 'line too long')

    // missing operation field
    child.stdin.write(JSON.stringify({ type: 'request', id: 'noop', method: 'GET' }) + '\n')
    const noOp = JSON.parse(await Promise.race([next(), failAfter(5000)]))
    assert.equal(noOp.kind, 'error')
    assert.equal(noOp.error, 'malformed request')

    // session.create without cwd
    writeOp(child, 'create-nocwd', 'session.create', { projectId: 'x' })
    const nocwd = JSON.parse(await Promise.race([next(), failAfter(5000)]))
    assert.equal(nocwd.ok, false)
    assert.equal(nocwd.status, 400)
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
  }
})

test('real SDK catalog: v9 capabilities report broker-backed tools and model invocation', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    const readyLine = await Promise.race([next(), failAfter(15000)])
    const ready = JSON.parse(readyLine)
    assert.equal(ready.capabilities.chat, true)
    assert.equal(ready.capabilities.events, true)
    assert.equal(ready.capabilities.direct, false)
    assert.equal(ready.capabilities.modelCatalog, true)
    assert.equal(ready.capabilities.modelSelection, true)
    assert.equal(ready.capabilities.modelInvocation, true)
    assert.equal(ready.capabilities.projects, true)
    assert.equal(ready.capabilities.sessionCatalog, true)
    assert.equal(ready.capabilities.sessionCreate, true)
    assert.equal(ready.capabilities.sessionClose, true)
    assert.equal(ready.capabilities.multiProject, true)
    assert.equal(ready.capabilities.workspaceMutationTools, true)
    assert.equal(ready.capabilities.toolApprovals, true)
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
  }
})

test('real SDK catalog: two projects, close one does not affect other', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready

    const dirA = mkdtempSync(join(tmpdir(), 'cm-pi-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'cm-pi-b-'))
    try {
      writeOp(child, 'create-a', 'session.create', { cwd: dirA, projectId: 'proj_a' })
      const createA = JSON.parse(await Promise.race([next(), failAfter(15000)]))
      assert.equal(createA.ok, true)
      const nativeA = createA.body.session.nativeId

      writeOp(child, 'create-b', 'session.create', { cwd: dirB, projectId: 'proj_b' })
      const createB = JSON.parse(await Promise.race([next(), failAfter(15000)]))
      assert.equal(createB.ok, true)
      const nativeB = createB.body.session.nativeId

      writeOp(child, 'close-a', 'session.close', { sessionId: nativeA, cwd: dirA })
      const closeA = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(closeA.ok, true)

      // Project B session still active after closing A.
      writeOp(child, 'get-b', 'session.get', { sessionId: nativeB, cwd: dirB })
      const getB = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(getB.ok, true)
      assert.equal(getB.body.session.active, true)

      // List for dirA should be empty (A closed), dirB should have B.
      writeOp(child, 'list-a', 'session.list', { cwd: dirA })
      const listA = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(listA.body.sessions.length, 0)

      writeOp(child, 'list-b', 'session.list', { cwd: dirB })
      const listB = JSON.parse(await Promise.race([next(), failAfter(10000)]))
      assert.equal(listB.body.sessions.length, 1)
      assert.equal(listB.body.sessions[0].nativeId, nativeB)
    } finally {
      cleanupDir(dirA)
      cleanupDir(dirB)
    }
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
  }
})

// Item 7 regression: a command-backed API key (marker "!command") in
// auth.json must NOT be executed by catalog-only operations. We point
// PI_CODING_AGENT_DIR at a temp dir containing an auth.json whose provider
// apiKey is a "!command" that, if resolved, would create a marker file.
// session.create must leave the marker untouched (and must not expose any
// credential material in its response). Uses the valid SDK auth format
// {id:{type:'api_key',key:'!command'}} where getAgentDir() returns
// PI_CODING_AGENT_DIR directly (auth.json lives in agentDir, not agentDir/agent).
test('catalog-only session.create does not execute command-backed auth keys', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-auth-'))
  const marker = join(agentDir, 'MARKER')
  // SDK getAgentDir() returns PI_CODING_AGENT_DIR directly; auth.json lives here.
  // A provider whose apiKey is a "!command" that, if resolved, would create the
  // marker file. We use `touch` so a mere path is not silently a no-op command.
  const auth = {
    fakecmd: {
      type: 'api_key',
      key: `!touch ${marker}`,
    },
  }
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify(auth))
  const env = scrubProviderEnv()
  // Item 7: the correct env var is PI_CODING_AGENT_DIR (not PI_AGENT_DIR).
  env.PI_CODING_AGENT_DIR = agentDir
  const child = spawn(process.execPath, [distMain], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready
    const projectDir = mkdtempSync(join(tmpdir(), 'cm-auth-sess-'))
    try {
      writeOp(child, 'create-auth', 'session.create', { cwd: projectDir, projectId: 'proj_x', title: 'Auth' })
      const createRes = JSON.parse(await Promise.race([next(), failAfter(15000)]))
      assert.equal(createRes.ok, true)
      // The command-backed key must not have been executed.
      assert.equal(existsSync(marker), false, 'command-backed auth key must not be executed by session.create')
      // Response body must not leak credential material.
      const bodyStr = JSON.stringify(createRes.body)
      assert.ok(!bodyStr.includes('fakecmd'), 'response must not expose provider id')
      assert.ok(!bodyStr.includes('!touch'), 'response must not expose command marker')
    } finally {
      cleanupDir(projectDir)
    }
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
    cleanupDir(agentDir)
  }
})

// Item 7: a models.json with a provider apiKey must not be read/executed by
// catalog-only operations. Even with PI_CODING_AGENT_DIR pointing at a temp dir
// containing a models.json, session.create must succeed, must not expose the
// provider/apiKey in its response, and must not perform provider network calls.
// Uses the actual ModelConfig schema ({providers:{id:{baseUrl,apiKey,...}}})
// where getAgentDir() returns PI_CODING_AGENT_DIR directly (models.json lives
// in agentDir, not agentDir/agent).
test('catalog-only session.create ignores models.json provider config', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-models-'))
  const marker = join(agentDir, 'MODELS-MARKER')
  // SDK getAgentDir() returns PI_CODING_AGENT_DIR directly; models.json lives here.
  const models = {
    providers: {
      netprobe: {
        baseUrl: 'https://example.invalid/should-not-connect',
        apiKey: `!touch ${marker}`,
      },
    },
  }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify(models))
  const env = scrubProviderEnv()
  env.PI_CODING_AGENT_DIR = agentDir
  const child = spawn(process.execPath, [distMain], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready
    const projectDir = mkdtempSync(join(tmpdir(), 'cm-models-sess-'))
    try {
      writeOp(child, 'create-models', 'session.create', { cwd: projectDir, projectId: 'proj_x', title: 'Models' })
      const createRes = JSON.parse(await Promise.race([next(), failAfter(15000)]))
      assert.equal(createRes.ok, true)
      // The command-backed apiKey must not have been executed.
      assert.equal(existsSync(marker), false, 'command-backed models.json apiKey must not be executed by session.create')
      // Response body must not leak provider/apiKey/baseUrl material.
      const bodyStr = JSON.stringify(createRes.body)
      assert.ok(!bodyStr.includes('netprobe'), 'response must not expose provider id')
      assert.ok(!bodyStr.includes('apiKey'), 'response must not expose apiKey')
      assert.ok(!bodyStr.includes('example.invalid'), 'response must not expose provider baseUrl')
      assert.ok(!bodyStr.includes('!touch'), 'response must not expose command marker')
    } finally {
      cleanupDir(projectDir)
    }
  } finally {
    child.kill()
    await once(child, 'exit').catch(() => {})
    cleanupDir(agentDir)
  }
})
