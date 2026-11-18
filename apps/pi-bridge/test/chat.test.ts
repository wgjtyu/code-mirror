import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MAX_MODELS, MAX_TOOL_NOTE_BYTES, PiBridge, SidecarSessionCatalog, activeKey, ToolBroker, createBrokerBackedTools, createChatModelsFileWatcher, createChatTools, createConfinedReadOnlyTools, createStaticCredentialStore, discoverUserExtensionPaths, forkEntryIDForMessage, normalizeTextMessages, publicMessageID, sanitizeModels, selectChatDeltaBase, staticChatModelsPath } from '../dist/main.js'

test('user extension discovery accepts Pi layouts and ignores unrelated entries', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-pi-extension-discovery-'))
  const extensionDir = join(agentDir, 'extensions')
  try {
    mkdirSync(extensionDir, { recursive: true })
    writeFileSync(join(extensionDir, 'flat.ts'), '')
    writeFileSync(join(extensionDir, 'flat.js'), '')
    writeFileSync(join(extensionDir, 'ignored.mjs'), '')
    writeFileSync(join(extensionDir, '.hidden.ts'), '')
    mkdirSync(join(extensionDir, 'typescript'))
    writeFileSync(join(extensionDir, 'typescript', 'index.ts'), '')
    mkdirSync(join(extensionDir, 'javascript'))
    writeFileSync(join(extensionDir, 'javascript', 'index.js'), '')
    mkdirSync(join(extensionDir, 'package', 'src'), { recursive: true })
    writeFileSync(join(extensionDir, 'package', 'package.json'), JSON.stringify({ pi: { extensions: ['./src/index.ts'] } }))
    writeFileSync(join(extensionDir, 'package', 'src', 'index.ts'), '')
    mkdirSync(join(extensionDir, 'unrelated'))

    assert.deepEqual(discoverUserExtensionPaths(agentDir), [
      join(extensionDir, 'flat.js'),
      join(extensionDir, 'flat.ts'),
      join(extensionDir, 'javascript'),
      join(extensionDir, 'package'),
      join(extensionDir, 'typescript'),
    ])
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
  assert.deepEqual(discoverUserExtensionPaths(agentDir), [])
})

function makeManager() {
  return {
    getSessionId: () => 'pi_chat',
    getCwd: () => '/work/proj',
  }
}

test('chat history keeps a message id stable while its content grows', () => {
  const timestamp = 2
  const partial = (text: string) => normalizeTextMessages([], undefined, { role: 'assistant', content: [{ type: 'text', text }], timestamp })
  const before = partial('par')
  const after = partial('partial')
  assert.equal(before.length, 1)
  assert.equal(after.length, 1)
  // 流式消息在每次更新时内容都会变；id 必须只由位置和身份决定。
  assert.equal(before[0].id, after[0].id)
  assert.notEqual(before[0].text, after[0].text)
})

test('fork entry lookup follows the compacted context order', () => {
  const manager = {
    buildContextEntries: () => [
      { id: 'compact_1', parentId: null, type: 'compaction', summary: 'earlier context' },
      { id: 'user_1', parentId: 'compact_1', type: 'message', message: { role: 'user', content: 'after compact', timestamp: 1000 } },
      { id: 'custom_1', parentId: 'user_1', type: 'custom_message' },
      { id: 'user_2', parentId: 'custom_1', type: 'message', message: { role: 'user', content: 'last question', timestamp: 3000 } },
    ],
  }
  const messages = [
    { role: 'compactionSummary', summary: 'earlier context', timestamp: 500 },
    { role: 'user', content: 'after compact', timestamp: 1000 },
    { role: 'user', content: 'extension note', timestamp: 2000 },
    { role: 'user', content: 'last question', timestamp: 3000 },
  ]
  assert.equal(forkEntryIDForMessage(manager as never, messages, publicMessageID(1, 'user', 1000)), 'user_1')
  assert.equal(forkEntryIDForMessage(manager as never, messages, publicMessageID(3, 'user', 3000)), 'user_2')
  // 自定义消息不产生可 fork 的 message entry。
  assert.equal(forkEntryIDForMessage(manager as never, messages, publicMessageID(2, 'user', 2000)), undefined)
})

test('chat delta base falls back to the newest message still in the window', () => {
  const current = new Set(['pim_a', 'pim_b'])
  // 首选基线仍在窗口内时直接使用。
  assert.equal(selectChatDeltaBase(['pim_a', 'pim_b'], current, 'pim_b'), 'pim_b')
  // 首选基线已被替换时退回上一窗口里仍然存在的最后一条。
  assert.equal(selectChatDeltaBase(['pim_a', 'pim_gone'], current, 'pim_gone'), 'pim_a')
  // 两个窗口没有共同消息时没有安全基线。
  assert.equal(selectChatDeltaBase(['pim_gone'], current, 'pim_gone'), undefined)
})

test('chat history normalizes text and thinking and drops unknown SDK content', () => {
  const messages = normalizeTextMessages([
    { role: 'user', content: 'hello', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'inspect the request' }, { type: 'text', text: 'world' }, { type: 'toolCall', id: 'tool' }], timestamp: 2 },
    { role: 'toolResult', content: [{ type: 'text', text: 'secret tool output' }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'image' }], timestamp: 4 },
  ])
  assert.deepEqual(messages.map(({ id: _id, ...message }) => message), [
    { role: 'user', text: 'hello', createdAt: '1970-01-01T00:00:00.001Z' },
    { role: 'assistant', thinking: 'inspect the request', text: 'world', createdAt: '1970-01-01T00:00:00.002Z' },
  ])
  assert.ok(messages.every((message) => message.id.startsWith('pim_')))
})

test('chat history bounds visible thinking and keeps redacted thinking local', () => {
  const huge = '思'.repeat(20_000)
  const messages = normalizeTextMessages([
    // 只有 thinking 的助手消息也必须保留，Web 才有内容可展示。
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'thinking only' }], timestamp: 1 },
    // redacted thinking 的正文和密文都不得离开本地。
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'PRIVATE SIGNATURE', redacted: true }], timestamp: 2 },
    // thinking 与正文一样有 32 KiB 上限。
    { role: 'assistant', content: [{ type: 'thinking', thinking: huge }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'before\u0000after' }], timestamp: 4 },
  ])
  assert.deepEqual(messages.map(({ id: _id, ...message }) => message), [
    { role: 'assistant', thinking: 'thinking only', createdAt: '1970-01-01T00:00:00.001Z' },
    { role: 'assistant', thinking: '思'.repeat(messages[1].thinking?.length ?? 0), createdAt: '1970-01-01T00:00:00.003Z' },
    { role: 'assistant', thinking: 'beforeafter', createdAt: '1970-01-01T00:00:00.004Z' },
  ])
  assert.ok(Buffer.byteLength(messages[1].thinking ?? '', 'utf8') <= 32 << 10)
  assert.equal(messages[1].thinking?.includes('\ufffd'), false)
  assert.doesNotMatch(JSON.stringify(messages), /PRIVATE SIGNATURE/)
})

test('chat history keeps pi compaction summaries as bounded messages', () => {
  const messages = normalizeTextMessages([
    { role: 'compactionSummary', summary: 'Earlier work completed.', tokensBefore: 12_000, timestamp: 1 },
    { role: 'user', content: 'continue', timestamp: 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'next' }], timestamp: 3 },
    // 摘要文本也有上限；超长内容截断但消息保留。
    { role: 'compactionSummary', summary: 'x'.repeat(64 << 10), tokensBefore: -1, timestamp: 4 },
    { role: 'compactionSummary', summary: '   ', tokensBefore: 1, timestamp: 5 },
    { role: 'compactionSummary', timestamp: 6 },
  ])
  assert.deepEqual(messages.map(({ id: _id, ...message }) => message), [
    { role: 'compaction', text: 'Earlier work completed.', tokensBefore: 12_000, createdAt: '1970-01-01T00:00:00.001Z' },
    { role: 'user', text: 'continue', createdAt: '1970-01-01T00:00:00.002Z' },
    { role: 'assistant', text: 'next', createdAt: '1970-01-01T00:00:00.003Z' },
    { role: 'compaction', text: 'x'.repeat(messages[3].text?.length ?? 0), createdAt: '1970-01-01T00:00:00.004Z' },
  ])
  assert.ok(Buffer.byteLength(messages[3].text ?? '', 'utf8') <= 32 << 10)
  assert.equal(messages[3].tokensBefore, undefined)
  assert.ok(messages.every((message) => message.id.startsWith('pim_')))
})

test('chat history surfaces failed and truncated assistant responses', () => {
  const messages = normalizeTextMessages([
    { role: 'user', content: 'go', timestamp: 1 },
    { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Provider error 500 from /work/proj/router', timestamp: 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'cut off' }], stopReason: 'length', timestamp: 3 },
    // 用户主动取消不是错误，不应进入消息列表。
    { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Request was aborted', timestamp: 4 },
  ], '/work/proj')
  assert.equal(messages.length, 3)
  assert.deepEqual(messages[1].error, { reason: 'error', message: 'Provider error 500 from ./router' })
  assert.equal(messages[2].text, 'cut off')
  assert.deepEqual(messages[2].error, { reason: 'length' })
  assert.doesNotMatch(JSON.stringify(messages), /Request was aborted|\/work\/proj/)

  const bounded = normalizeTextMessages([{
    role: 'assistant', content: [], stopReason: 'error', errorMessage: `bad\u0000 ${'e'.repeat(4096)}`, timestamp: 1,
  }], '/work/proj')
  assert.equal(bounded[0].error?.reason, 'error')
  assert.equal(bounded[0].error?.message?.includes('\u0000'), false)
  assert.ok(Buffer.byteLength(bounded[0].error?.message ?? '', 'utf8') <= 2048)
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

test('chat history redacts mutation content and native ids while retaining bounded commands', () => {
  const messages = normalizeTextMessages([
    { role: 'assistant', content: [
      { type: 'toolCall', id: 'pitr_native_write', name: 'write', arguments: { path: 'src/new.ts', content: 'WRITE SECRET' } },
      { type: 'toolCall', id: 'pitr_native_edit', name: 'edit', arguments: { path: '/private/outside.ts', edits: [{ oldText: 'OLD SECRET', newText: 'NEW SECRET' }] } },
      { type: 'toolCall', id: 'pitr_native_bash', name: 'bash', arguments: { command: 'echo COMMAND SECRET', timeout: 1000 } },
    ], timestamp: 1 },
    { role: 'toolResult', toolCallId: 'pitr_native_write', content: [{ type: 'text', text: 'WRITE OUTPUT SECRET' }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'pitr_native_edit', content: [{ type: 'text', text: 'EDIT OUTPUT SECRET' }], timestamp: 3 },
    { role: 'toolResult', toolCallId: 'pitr_native_bash', content: [{ type: 'text', text: 'shell output' }], timestamp: 4 },
  ], '/work/proj')

  assert.deepEqual(messages[0].tools?.map(({ id: _id, ...tool }) => tool), [
    { name: 'write', input: { path: 'src/new.ts' }, status: 'completed' },
    { name: 'edit', input: { external: true }, status: 'completed' },
    { name: 'bash', input: { command: 'echo COMMAND SECRET' }, status: 'completed', output: 'shell output' },
  ])
  assert.doesNotMatch(JSON.stringify(messages), /WRITE SECRET|EDIT OUTPUT SECRET|private|pitr_native/)
  assert.match(JSON.stringify(messages), /echo COMMAND SECRET/)
  assert.ok(messages[0].tools?.every((tool) => /^pit_[A-Za-z0-9_-]{32}$/.test(tool.id)))

  const driveRelative = normalizeTextMessages([{ role: 'assistant', content: [
    { type: 'toolCall', id: 'pitr_drive', name: 'write', arguments: { path: 'C:private/file.ts', content: 'secret' } },
  ], timestamp: 1 }], '/work/proj')
  assert.deepEqual(driveRelative[0].tools?.[0].input, { external: true })

  const longCommand = normalizeTextMessages([{ role: 'assistant', content: [
    { type: 'toolCall', id: 'pitr_long_bash', name: 'bash', arguments: { command: '\u4e2d'.repeat(5000) } },
  ], timestamp: 1 }], '/work/proj')
  const command = longCommand[0].tools?.[0].input.command
  assert.equal(typeof command, 'string')
  assert.ok(Buffer.byteLength(command as string, 'utf8') <= 4096)
  assert.equal((command as string).includes('\ufffd'), false)
})

test('chat tools register in v8 order and broker read, write, edit, and bash without local effects', async () => {
  const sdk = await import('@earendil-works/pi-coding-agent')
  const root = mkdtempSync(join(tmpdir(), 'cm-pi-broker-tools-'))
  const marker = join(root, 'must-not-exist.txt')
  const frames: Array<Record<string, unknown>> = []
  const broker = new ToolBroker((frame) => { frames.push(frame) })
  try {
    const tools = createChatTools(sdk as never, root, broker, { sessionId: 'pi_session' }) as Array<{
      name: string
      promptGuidelines: string[]
      execute(id: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: Array<{ type: string; text: string }> }>
    }>
    assert.deepEqual(tools.map((tool) => tool.name), ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash'])
    assert.ok(tools.find((tool) => tool.name === 'bash')!.promptGuidelines.some((guideline) => /positive integer.*seconds.*120 seconds/.test(guideline)))

    const cases = [
      { name: 'read', input: { path: marker, offset: 2, limit: 3 }, expected: { path: marker, offset: 2, limit: 3 } },
      { name: 'write', input: { path: marker, content: 'not written' }, expected: { path: marker, content: 'not written' } },
      { name: 'edit', input: { path: marker, edits: [{ oldText: 'a', newText: 'b' }] }, expected: { path: marker, edits: [{ oldText: 'a', newText: 'b' }] } },
      { name: 'bash', input: { command: `touch ${marker}`, timeout: 60 }, expected: { command: `touch ${marker}`, timeout: 60_000 } },
    ]
    for (const item of cases) {
      const tool = tools.find((candidate) => candidate.name === item.name)!
      const resultPromise = tool.execute('native-call-id', item.input)
      const frame = frames.at(-1)!
      assert.deepEqual(Object.keys(frame).sort(), ['cwd', 'id', 'input', 'kind', 'sessionId', 'tool'])
      assert.deepEqual({ ...frame, id: '<opaque>' }, {
        kind: 'tool_request', id: '<opaque>', sessionId: 'pi_session', cwd: root, tool: item.name, input: item.expected,
      })
      assert.match(String(frame.id), /^pitr_[A-Za-z0-9_-]+$/)
      assert.ok(Buffer.byteLength(String(frame.id), 'utf8') <= 128)
      assert.equal(broker.handleResult({ type: 'tool_result', id: frame.id, ok: true, output: `${item.name} output` }), 'settled')
      assert.deepEqual(await resultPromise, { content: [{ type: 'text', text: `${item.name} output` }], details: undefined })
      assert.equal(broker.pendingCount, 0)
      assert.equal(existsSync(marker), false)
    }
  } finally {
    broker.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('broker abort emits one exact cancel frame and releases pending state', async () => {
  const sdk = await import('@earendil-works/pi-coding-agent')
  const frames: Array<Record<string, unknown>> = []
  const broker = new ToolBroker((frame) => { frames.push(frame) })
  const tools = createBrokerBackedTools(sdk as never, '/work/proj', broker, { sessionId: 'pi_session' }) as Array<{
    name: string
    execute(id: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  }>
  const controller = new AbortController()
  const pending = tools.find((tool) => tool.name === 'bash')!.execute('native', { command: 'sleep 10' }, controller.signal)
  const requestID = frames[0].id

  controller.abort()

  await assert.rejects(pending, /^Error: tool_canceled$/)
  assert.deepEqual(frames[1], { type: 'tool_cancel', id: requestID })
  assert.equal(frames.length, 2)
  assert.equal(broker.pendingCount, 0)
  assert.equal(broker.handleResult({ type: 'tool_result', id: requestID, ok: true, output: 'late' }), 'unknown')
  broker.shutdown()
})

test('broker validates input bounds and converts timeout seconds for the wire', async () => {
  const sdk = await import('@earendil-works/pi-coding-agent')
  const frames: unknown[] = []
  const broker = new ToolBroker((frame) => { frames.push(frame) })
  const tools = createBrokerBackedTools(sdk as never, '/work/proj', broker, { sessionId: 'pi_session' }) as Array<{
    name: string
    execute(id: string, input: Record<string, unknown>): Promise<unknown>
  }>
  const execute = (name: string, input: Record<string, unknown>) => tools.find((tool) => tool.name === name)!.execute('native', input)

  await assert.rejects(execute('read', { path: `x${'a'.repeat(4096)}` }), /^Error: invalid_tool_input$/)
  await assert.rejects(execute('write', { path: 'x', content: 'x'.repeat((1 << 20) + 1) }), /^Error: invalid_tool_input$/)
  await assert.rejects(execute('edit', { path: 'x', edits: Array.from({ length: 129 }, () => ({ oldText: 'a', newText: 'b' })) }), /^Error: invalid_tool_input$/)
  await assert.rejects(execute('edit', { path: 'x', edits: [{ oldText: 'x'.repeat(1 << 20), newText: 'y' }] }), /^Error: invalid_tool_input$/)
  await assert.rejects(execute('bash', { command: `x${'a'.repeat(8192)}` }), /^Error: invalid_tool_input$/)
  await assert.rejects(execute('bash', { command: 'pwd', timeout: 1.5 }), /^Error: invalid_tool_input$/)

  const boundary = execute('bash', { command: 'pwd', timeout: 180 })
  const boundaryFrame = frames.at(-1) as { id: string; input: Record<string, unknown> }
  assert.deepEqual(boundaryFrame.input, { command: 'pwd', timeout: 180_000 })
  assert.equal(broker.handleResult({ type: 'tool_result', id: boundaryFrame.id, ok: true, output: '' }), 'settled')
  await boundary

  const omitted = execute('bash', { command: 'pwd' })
  const omittedFrame = frames.at(-1) as { id: string; input: Record<string, unknown> }
  assert.deepEqual(omittedFrame.input, { command: 'pwd', timeout: 120_000 })
  assert.equal(broker.handleResult({ type: 'tool_result', id: omittedFrame.id, ok: true, output: '' }), 'settled')
  await omitted

  assert.throws(() => broker.request('read', { path: 'x' }, {}, '/work/proj'), /^Error: tool_broker_unavailable$/)
  assert.equal(frames.length, 2)
  assert.equal(broker.pendingCount, 0)
  broker.shutdown()
})

test('broker preserves allowlisted result errors and folds unknown codes', async () => {
    const frames: Array<Record<string, unknown>> = []
    const broker = new ToolBroker((frame) => { frames.push(frame) })
    const safeCodes = ['approval_expired', 'approval_rejected', 'tool_timed_out', 'tool_canceled', 'tool_broker_unavailable', 'tool_broker_busy', 'tool_failed']

    for (const code of safeCodes) {
        const pending = broker.request('read', { path: 'file' }, { sessionId: 'pi_session' }, '/work/proj')
        assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: false, error: code }), 'settled')
        await assert.rejects(pending, new RegExp(`^Error: ${code}$`))
    }

    const unknown = broker.request('read', { path: 'file' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: false, error: 'future_safe_code' }), 'settled')
    await assert.rejects(unknown, /^Error: tool_failed$/)
    broker.shutdown()
})

test('broker keeps failure output with the error code', async () => {
    const frames: Array<Record<string, unknown>> = []
    const broker = new ToolBroker((frame) => { frames.push(frame) })
    const pending = broker.request('bash', { command: 'false' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: false, error: 'tool_failed', output: 'partial-out\n\nCommand exited with code 3' }), 'settled')
    await assert.rejects(pending, /^Error: tool_failed\n\npartial-out\n\nCommand exited with code 3$/)

    const timedOut = broker.request('bash', { command: 'sleep 5' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: false, error: 'tool_timed_out', output: 'before-timeout' }), 'settled')
    await assert.rejects(timedOut, /^Error: tool_timed_out\n\nbefore-timeout$/)

    const malformed = broker.request('bash', { command: 'false' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: false, error: 'tool_failed', output: 'x', extra: true }), 'malformed')
    await assert.rejects(malformed, /^Error: tool_failed$/)
    broker.shutdown()
})

test('broker keeps the approval note separate from tool output', async () => {
    const frames: Array<Record<string, unknown>> = []
    const broker = new ToolBroker((frame) => { frames.push(frame) })
    const pending = broker.request('read', { path: 'file' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: true, output: 'file content', note: 'Keep the change small.' }), 'settled')
    assert.deepEqual(await pending, { output: 'file content', note: 'Keep the change small.' })

    const rejected = broker.request('bash', { command: 'false' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: false, error: 'approval_rejected', note: 'Use the read tool instead.' }), 'settled')
    await assert.rejects(rejected, /^Error: approval_rejected\n\nUse the read tool instead\.$/)

    const oversized = broker.request('read', { path: 'file' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: true, output: 'file content', note: 'n'.repeat(MAX_TOOL_NOTE_BYTES + 1) }), 'malformed')
    await assert.rejects(oversized, /^Error: tool_failed$/)

    const nul = broker.request('read', { path: 'file' }, { sessionId: 'pi_session' }, '/work/proj')
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: true, output: 'file content', note: 'bad\x00note' }), 'malformed')
    await assert.rejects(nul, /^Error: tool_failed$/)
    broker.shutdown()
})

test('broker-backed tools expose the note as a second text block', async () => {
    const sdk = await import('@earendil-works/pi-coding-agent')
    const frames: Array<Record<string, unknown>> = []
    const broker = new ToolBroker((frame) => { frames.push(frame) })
    const tools = createBrokerBackedTools(sdk as never, '/work/proj', broker, { sessionId: 'pi_session' }) as Array<{
        name: string
        execute(id: string, input: Record<string, unknown>): Promise<unknown>
    }>
    const pending = tools.find((tool) => tool.name === 'read')!.execute('native', { path: 'file' })
    assert.equal(broker.handleResult({ type: 'tool_result', id: frames.at(-1)!.id, ok: true, output: 'file content', note: 'Keep the change small.' }), 'settled')
    assert.deepEqual(await pending, {
        content: [
            { type: 'text', text: 'file content' },
            { type: 'text', text: 'User note on this approval:\nKeep the change small.' },
        ],
        details: undefined,
    })
    broker.shutdown()
})

test('broker bounds pending requests and clears malformed results and shutdown', async () => {
  const frames: Array<Record<string, unknown>> = []
  const broker = new ToolBroker((frame) => { frames.push(frame) })
  const runtime = { sessionId: 'pi_session' }
  const pending = Array.from({ length: 32 }, (_, index) => broker.request('read', { path: `file-${index}` }, runtime, '/work/proj'))
  assert.throws(() => broker.request('read', { path: 'overflow' }, runtime, '/work/proj'), /^Error: tool_broker_busy$/)
  assert.equal(frames.length, 32)
  assert.equal(broker.pendingCount, 32)

  assert.equal(broker.handleResult({ type: 'tool_result', id: frames[31].id, ok: false, error: 'approval_rejected' }), 'settled')
  await assert.rejects(pending[31], /^Error: approval_rejected$/)
  assert.equal(broker.pendingCount, 31)

  const malformed = pending[0]
  assert.equal(broker.handleResult({ type: 'tool_result', id: frames[0].id, ok: true, output: 'ok', extra: true }), 'malformed')
  await assert.rejects(malformed, /^Error: tool_failed$/)
  assert.equal(broker.pendingCount, 30)
  assert.equal(broker.handleResult({ type: 'tool_result', id: 'pitr_unknown', ok: true, output: '' }), 'unknown')

  broker.shutdown()
  const settled = await Promise.allSettled(pending.slice(1, 31))
  assert.ok(settled.every((result) => result.status === 'rejected' && result.reason.message === 'tool_broker_shutdown'))
  assert.equal(broker.pendingCount, 0)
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

test('chat models watcher keeps returning the latest runtime after config reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-model-watch-'))
  const modelsPath = join(dir, 'models.json')
  const created: Array<{ runtime: { generation: number; getAvailableSnapshot: () => readonly unknown[]; refresh: () => Promise<void> }; options: Record<string, unknown> }> = []
  let refreshes = 0
  try {
    writeFileSync(modelsPath, JSON.stringify({ providers: {} }))
    const initial = { generation: 0, getAvailableSnapshot: () => [{ provider: 'initial', id: 'model', reasoning: false }], refresh: async () => {} }
    const reload = createChatModelsFileWatcher({
      getAgentDir: () => dir,
      ModelRuntime: {
        create: async (options: Record<string, unknown>) => {
          const runtime = { generation: created.length + 1, getAvailableSnapshot: () => [], refresh: async () => { refreshes += 1 } }
          created.push({ runtime, options })
          return runtime
        },
      },
    }, initial)

    // An unchanged file must expose the startup runtime immediately. The
    // sessionless model.catalog path has no session runtime to fall back to.
    assert.equal(await reload(), initial)
    assert.equal(created.length, 0)
    const initialCatalog = new SidecarSessionCatalog()
    initialCatalog.setModelRuntimeReload(reload)
    const listed = await initialCatalog.modelCatalog({})
    assert.deepEqual(listed.models.map((model) => ({ providerId: model.providerId, modelId: model.modelId })), [{ providerId: 'initial', modelId: 'model' }])
    assert.equal(listed.current, null)

    writeFileSync(modelsPath, JSON.stringify({ providers: { local: { apiKey: 'literal', models: [{ id: 'new-model' }] } } }))
    const refreshed = await reload() as { generation: number }
    assert.equal(refreshed.generation, 1)
    assert.equal(created.length, 1)
    assert.equal(refreshes, 1)
    assert.equal(created[0].options.modelsPath, modelsPath)

    // An unchanged file must keep using the replacement runtime. Returning
    // null here would make catalogSnapshot fall back to the startup snapshot.
    assert.equal(await reload(), refreshed)
    assert.equal(created.length, 1)

    // Same-size replacements must still be detected; mtime+size alone can miss
    // rapid or timestamp-preserving configuration updates.
    writeFileSync(modelsPath, JSON.stringify({ providers: { local: { apiKey: 'literal', models: [{ id: 'alt-model' }] } } }))
    const replaced = await reload() as { generation: number }
    assert.equal(replaced.generation, 2)
    assert.equal(created.length, 2)
    assert.equal(refreshes, 2)
    assert.equal(await reload(), replaced)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chat models watcher does not cache an invalid replacement catalog', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-pi-chat-model-invalid-'))
    const modelsPath = join(dir, 'models.json')
    let attempts = 0
    try {
        writeFileSync(modelsPath, JSON.stringify({ providers: {} }))
        const initial = { generation: 0, getAvailableSnapshot: () => [], refresh: async () => {} }
        const reload = createChatModelsFileWatcher({
            getAgentDir: () => dir,
            ModelRuntime: {
                create: async () => {
                    attempts += 1
                    const snapshot = attempts === 1
                        ? [
                            { provider: 'local', id: 'duplicate', reasoning: false },
                            { provider: 'local', id: 'duplicate', reasoning: false },
                        ]
                        : []
                    return { generation: attempts, getAvailableSnapshot: () => snapshot, refresh: async () => {} }
                },
            },
        }, initial)

        writeFileSync(modelsPath, JSON.stringify({ providers: { local: { models: [{ id: 'changed' }] } } }))
        await assert.rejects(() => reload(), /invalid model catalog/)
        assert.equal(attempts, 1)

        const recovered = await reload() as { generation: number }
        assert.equal(recovered.generation, 2)
        assert.equal(attempts, 2)
        assert.equal(await reload(), recovered)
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
    assert.equal((history.body as { cursor: { sequence: number } }).cursor.sequence, 1)

  const prompt = await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: '/literal prompt' })
  assert.deepEqual(prompt.body, { accepted: true })
  assert.deepEqual(created, ['/literal prompt'])
  assert.equal(promptOptions?.expandPromptTemplates, false)

  const cancel = await bridge.handle('chat.cancel', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.deepEqual(cancel.body, { canceled: true })
  assert.equal(aborted, 1)
})

test('bridge chat.compact compacts an idle session and maps failures', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let compactCalls = 0
  let compacting = false
  let compactError: Error | undefined
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => {},
      state: { messages: [] },
      get isCompacting() { return compacting },
      compact: async () => {
        compactCalls++
        if (compactError) throw compactError
        return { summary: 'compacted' }
      },
    },
    dispose: async () => {},
  }))
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
  assert.equal((await bridge.handle('session.create', { cwd: '/work/proj' })).ok, true)

  assert.deepEqual((await bridge.handle('chat.compact', { cwd: '/work/proj', sessionId: 'pi_chat' })).body, { compacted: true })
  assert.equal(compactCalls, 1)

  compacting = true
  const busy = await bridge.handle('chat.compact', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.equal(busy.status, 409)
  assert.deepEqual(busy.body, { error: 'session_busy' })
  compacting = false

  compactError = new Error('Nothing to compact (session too small)')
  const empty = await bridge.handle('chat.compact', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.equal(empty.status, 409)
  assert.deepEqual(empty.body, { error: 'nothing_to_compact' })

  compactError = new Error('provider exploded with secret')
  const failed = await bridge.handle('chat.compact', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.equal(failed.status, 500)
  assert.deepEqual(failed.body, { error: 'compact_failed' })

  const bad = await bridge.handle('chat.compact', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'no' })
  assert.equal(bad.status, 400)
})

test('bridge chat.compact aborts summarization when the request is canceled', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let abortCompaction = 0
  let rejectCompact!: (error: Error) => void
  let compactStarted!: () => void
  const started = new Promise<void>((resolve) => { compactStarted = resolve })
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => {},
      state: { messages: [] },
      abortCompaction: () => { abortCompaction++ },
      compact: async () => {
        compactStarted()
        await new Promise<void>((_, reject) => { rejectCompact = reject })
        return { summary: 'never' }
      },
    },
    dispose: async () => {},
  }))
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
  assert.equal((await bridge.handle('session.create', { cwd: '/work/proj' })).ok, true)
  const controller = new AbortController()
  const pending = bridge.handle('chat.compact', { cwd: '/work/proj', sessionId: 'pi_chat' }, controller.signal)
  await started
  controller.abort()
  rejectCompact(new Error('Compaction cancelled'))
  const result = await pending
  assert.equal(abortCompaction, 1)
  assert.equal(result.status, 409)
  assert.deepEqual(result.body, { error: 'compaction_canceled' })
})

test('bridge chat.compact reports an unsupported old runtime', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
  assert.equal((await bridge.handle('session.create', { cwd: '/work/proj' })).ok, true)
  const result = await bridge.handle('chat.compact', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.equal(result.status, 501)
  assert.deepEqual(result.body, { error: 'compact_unsupported' })
})

test('chat history reports Pi context usage and drops out-of-range values', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined = { tokens: 150, contextWindow: 1000, percent: 15 }
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: { abort: async () => {}, state: { messages: [] }, getContextUsage: () => usage },
    dispose: async () => {},
  }))
  await catalog.createSession({ cwd: '/work/proj' })
  assert.deepEqual((await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })).contextUsage, { tokens: 150, contextWindow: 1000 })
  // 压缩后 token 数未知，窗口仍可展示。
  usage = { tokens: null, contextWindow: 1000, percent: null }
  assert.deepEqual((await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })).contextUsage, { tokens: null, contextWindow: 1000 })
  // 越界的 SDK 值不能被中继校验拒绝整个快照，只能降级为未知。
  usage = { tokens: -5, contextWindow: 1000, percent: null }
  assert.equal((await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })).contextUsage, null)
  usage = { tokens: 5, contextWindow: 0, percent: null }
  assert.equal((await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })).contextUsage, null)
  usage = undefined
  assert.equal((await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })).contextUsage, null)
})

test('chat history restores per-generation speed from persisted entries', async () => {
  const catalog = new SidecarSessionCatalog()
  const startedAt = Date.now() - 5000
  const messages = [
    { role: 'user', content: 'first question', timestamp: startedAt },
    { role: 'assistant', content: [{ type: 'text', text: 'first answer' }], usage: { output: 100 }, timestamp: startedAt + 1000 },
    { role: 'user', content: 'second question', timestamp: startedAt + 2000 },
    { role: 'assistant', content: [{ type: 'text', text: 'second answer' }], usage: { output: 50 }, timestamp: startedAt + 3000 },
  ]
  const manager = {
    ...makeManager(),
    // 助手消息的 timestamp 是生成开始时间，entry.timestamp 是持久化时间。
    buildContextEntries: () => [
      { id: 'u1', parentId: null, type: 'message', timestamp: new Date(startedAt + 1500).toISOString(), message: messages[0] },
      { id: 'a1', parentId: 'u1', type: 'message', timestamp: new Date(startedAt + 2000).toISOString(), message: messages[1] },
      { id: 'u2', parentId: 'a1', type: 'message', timestamp: new Date(startedAt + 2500).toISOString(), message: messages[2] },
      { id: 'a2', parentId: 'u2', type: 'message', timestamp: new Date(startedAt + 3500).toISOString(), message: messages[3] },
    ],
  }
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: { abort: async () => {}, state: { messages } },
    dispose: async () => {},
  }))
  await catalog.createSession({ cwd: '/work/proj' })
  const assistants = (await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })).messages.filter((message) => message.role === 'assistant')
  assert.equal(assistants.length, 2)
  assert.equal(assistants[0].outputTokens, 100)
  assert.equal(assistants[0].outputTokensPerSecond, 100)
  assert.equal(assistants[1].outputTokens, 50)
  assert.equal(assistants[1].outputTokensPerSecond, 100)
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

test('external session refresh waits for an active chat run to settle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pi-active-refresh-'))
  const sessionFile = join(dir, 'session.jsonl')
  const catalog = new SidecarSessionCatalog()
  const manager = { ...makeManager(), getSessionFile: () => sessionFile }
  let settleRun!: () => void
  let chatRuntimeCalls = 0
  const fileMessages = () => existsSync(sessionFile)
    ? (JSON.parse(readFileSync(sessionFile, 'utf8')) as string[]).map((content, index) => ({ role: 'user', content, timestamp: index + 1 }))
    : []
  try {
    catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
    catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: fileMessages() } }, dispose: async () => {} }))
    catalog.setChatRuntimeFactory(async () => {
      chatRuntimeCalls++
      return {
        session: {
          abort: async () => { settleRun?.() },
          state: { messages: fileMessages() },
          prompt: async (_text, options) => {
            options?.preflightResult?.(true)
            await new Promise<void>((resolve) => { settleRun = resolve })
          },
        },
        dispose: async () => {},
      }
    })
    await catalog.createSession({ cwd: '/work/proj' })
    await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })
    writeFileSync(sessionFile, JSON.stringify(['before']))
    await catalog.chatPrompt({ cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'run' })
    assert.equal(chatRuntimeCalls, 2)

    writeFileSync(sessionFile, JSON.stringify(['before', 'external']))
    assert.deepEqual(await catalog.refreshExternallyModifiedSessions(), [])
    assert.equal(chatRuntimeCalls, 2)

    const activeRun = catalog.activeEntry('/work/proj', 'pi_chat')?.chatRun
    assert.ok(activeRun)
    settleRun()
    await activeRun
    const history = await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })
    assert.deepEqual(history.messages.map((message) => message.text), ['before', 'external'])
    assert.equal(chatRuntimeCalls, 3)
  } finally {
    await catalog.disposeAll().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('metadata-only file rewrites do not advance semantic session activity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pi-metadata-refresh-'))
  const sessionFile = join(dir, 'session.jsonl')
  const catalog = new SidecarSessionCatalog()
  const manager = { ...makeManager(), getSessionFile: () => sessionFile }
  const semanticModified = '2020-01-02T00:00:00.000Z'
  const summary = {
    path: sessionFile,
    id: 'pi_chat',
    cwd: '/work/proj',
    name: 'Stable title',
    firstMessage: 'unchanged',
    allMessagesText: 'unchanged',
    created: new Date('2020-01-01T00:00:00.000Z'),
    modified: new Date(semanticModified),
    messageCount: 1,
  }
  const fileMessages = () => (JSON.parse(readFileSync(sessionFile, 'utf8')) as string[])
    .map((content, index) => ({ role: 'user', content, timestamp: index + 1 }))
  try {
    writeFileSync(sessionFile, JSON.stringify(['unchanged']))
    catalog.setSessionManager({
      create: () => manager,
      open: () => manager,
      list: async () => [summary],
      listAll: async () => [summary],
    } as never)
    catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: fileMessages() } }, dispose: async () => {} }))
    catalog.setChatRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: fileMessages() } }, dispose: async () => {} }))
    await catalog.createSession({ cwd: '/work/proj' })
    await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })
    const entry = catalog.activeEntry('/work/proj', 'pi_chat')!
    entry.modifiedAt = semanticModified

    writeFileSync(sessionFile, '[ "unchanged" ]')
    await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })

    assert.equal(entry.modifiedAt, semanticModified)
    assert.equal(entry.messageCount, 1)
    assert.equal(entry.title, 'Stable title')

    summary.name = 'Updated title'
    summary.modified = new Date('2020-01-03T00:00:00.000Z')
    summary.messageCount = 2
    writeFileSync(sessionFile, JSON.stringify(['unchanged', 'new message']))
    await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })

    assert.equal(entry.modifiedAt, '2020-01-03T00:00:00.000Z')
    assert.equal(entry.messageCount, 2)
    assert.equal(entry.title, 'Updated title')
  } finally {
    await catalog.disposeAll().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external refresh replaces the runtime when metadata discovery fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pi-refresh-metadata-failure-'))
  const sessionFile = join(dir, 'session.jsonl')
  const catalog = new SidecarSessionCatalog()
  const manager = { ...makeManager(), getSessionFile: () => sessionFile }
  let runtimeCalls = 0
  const fileMessages = () => existsSync(sessionFile)
    ? (JSON.parse(readFileSync(sessionFile, 'utf8')) as string[]).map((content, index) => ({ role: 'user', content, timestamp: index + 1 }))
    : []
  try {
    catalog.setSessionManager({
      create: () => manager,
      open: () => manager,
      list: async () => { throw new Error('metadata unavailable') },
      listAll: async () => [],
    } as never)
    const factory = async () => {
      runtimeCalls++
      return { session: { abort: async () => {}, state: { messages: fileMessages() } }, dispose: async () => {} }
    }
    catalog.setRuntimeFactory(factory)
    catalog.setChatRuntimeFactory(factory)
    await catalog.createSession({ cwd: '/work/proj' })
    await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })
    writeFileSync(sessionFile, JSON.stringify(['external']))

    const history = await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })
    assert.deepEqual(history.messages.map((message) => message.text), ['external'])
    assert.equal(runtimeCalls, 3)
  } finally {
    await catalog.disposeAll().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external refresh keeps the replacement when previous runtime cleanup fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pi-refresh-cleanup-'))
  const sessionFile = join(dir, 'session.jsonl')
  const catalog = new SidecarSessionCatalog()
  const manager = { ...makeManager(), getSessionFile: () => sessionFile }
  let chatRuntimeCalls = 0
  const fileMessages = () => existsSync(sessionFile)
    ? (JSON.parse(readFileSync(sessionFile, 'utf8')) as string[]).map((content, index) => ({ role: 'user', content, timestamp: index + 1 }))
    : []
  try {
    catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
    catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
    catalog.setChatRuntimeFactory(async () => {
      const call = ++chatRuntimeCalls
      return {
        session: { abort: async () => {}, state: { messages: fileMessages() } },
        dispose: async () => { if (call === 1) throw new Error('old runtime dispose failed') },
      }
    })
    await catalog.createSession({ cwd: '/work/proj' })
    await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })
    writeFileSync(sessionFile, JSON.stringify(['external']))

    const history = await catalog.chatHistory({ cwd: '/work/proj', sessionId: 'pi_chat' })
    assert.deepEqual(history.messages.map((message) => message.text), ['external'])
    assert.equal(chatRuntimeCalls, 2)
  } finally {
    await catalog.disposeAll().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bridge disposal suppresses settlement events while catalog runtimes close', async () => {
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
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
  await bridge.handle('chat.subscribe', { subscriptionId: 'sub.dispose' })
  await bridge.handle('session.create', { cwd: '/work/proj' })
  await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'run' })
  await bridge.dispose()
  let shutdownHistoryCalls = 0
  const originalHistory = catalog.chatHistory.bind(catalog)
  catalog.chatHistory = async (params) => {
    shutdownHistoryCalls++
    return originalHistory(params)
  }

  await catalog.disposeAll()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(shutdownHistoryCalls, 0)
  assert.equal(catalog.activeEntry('/work/proj', 'pi_chat'), undefined)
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

test('close through a canonical alias invalidates delayed bridge settlement events', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'cm-pi-close-alias-'))
  const cwd = join(parent, 'real')
  const alias = join(parent, 'link')
  mkdirSync(cwd)
  symlinkSync(cwd, alias)
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  let settleRun!: () => void
  let releaseHistory!: () => void
  let historyCalls = 0
    let snapshotStarted!: () => void
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve })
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
    if (historyCalls === 1) {
        snapshotStarted()
        await new Promise<void>((resolve) => { releaseHistory = resolve })
    }
    return originalHistory(params)
  }
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
  await bridge.handle('chat.subscribe', { subscriptionId: 'sub.1' })
  await bridge.handle('session.create', { cwd: alias })
  await bridge.handle('chat.prompt', { cwd: alias, sessionId: 'pi_chat', prompt: 'hello' })
    await started
  const acceptedHistory = await bridge.handle('chat.history', { cwd: alias, sessionId: 'pi_chat' })
  assert.equal((acceptedHistory.body as { status: string }).status, 'busy')
  assert.equal((acceptedHistory.body as { cursor: { sequence: number } }).cursor.sequence, 1)
  await new Promise((resolve) => setImmediate(resolve))

  await bridge.handle('session.close', { cwd, sessionId: 'pi_chat' })
  releaseHistory()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(historyCalls, 2)
  assert.equal(catalog.activeEntry(alias, 'pi_chat'), undefined)
})

test('bridge event subscriptions are explicit and idempotent', async () => {
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', new SidecarSessionCatalog(), true)
  assert.deepEqual((await bridge.handle('chat.subscribe', { subscriptionId: 'sub.1' })).body, { subscribed: true })
  assert.deepEqual((await bridge.handle('chat.subscribe', { subscriptionId: 'sub.1' })).body, { subscribed: true })
  assert.deepEqual((await bridge.handle('chat.unsubscribe', { subscriptionId: 'sub.1' })).body, { unsubscribed: true })
  assert.equal((await bridge.handle('chat.subscribe', { subscriptionId: '../bad' })).status, 400)
})

test('session status snapshots merge catalog metadata from the pushed index', () => {
  const catalog = new SidecarSessionCatalog()
  catalog.setSessionManager({ create: () => makeManager(), open: () => makeManager(), list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {} }, dispose: async () => {} }))
  const index = new Map([
    [activeKey('/work/a', 'pi_index'), { sessionId: 'pi_index', cwd: '/work/a', status: 'idle' as const, title: 'Indexed title', createdAt: '2026-01-01T00:00:00Z', modifiedAt: '2026-01-02T00:00:00Z' }],
  ])
  assert.deepEqual(catalog.sessionStatuses(undefined, index), [{
    sessionId: 'pi_index', cwd: '/work/a', status: 'idle',
    title: 'Indexed title', createdAt: '2026-01-01T00:00:00Z', modifiedAt: '2026-01-02T00:00:00Z',
  }])
})

test('session status snapshots keep reused native ids isolated by cwd', async () => {
  const catalog = new SidecarSessionCatalog()
  let settleRun!: () => void
  catalog.setSessionManager({ create: () => makeManager(), open: () => makeManager(), list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({
    session: {
      abort: async () => {},
      state: { messages: [] },
      prompt: async (_text, options) => {
        options?.preflightResult?.(true)
        await new Promise<void>((resolve) => { settleRun = resolve })
      },
    },
    dispose: async () => {},
  }))
  // 活动会话会携带 createdAt/modifiedAt；这里只比较状态与身份字段。
  const core = () => catalog.sessionStatuses().map(({ sessionId, cwd, status, title }) => ({ sessionId, cwd, status, title }))
  await catalog.createSession({ cwd: '/work/a' })
  await catalog.createSession({ cwd: '/work/b' })
  assert.deepEqual(core(), [
    { sessionId: 'pi_chat', cwd: '/work/a', status: 'idle', title: 'Pi session' },
    { sessionId: 'pi_chat', cwd: '/work/b', status: 'idle', title: 'Pi session' },
  ])
  assert.ok(catalog.sessionStatuses().every((ref) => ref.createdAt && ref.modifiedAt))

  await catalog.chatPrompt({ cwd: '/work/a', sessionId: 'pi_chat', prompt: 'run' })
  assert.deepEqual(core(), [
    { sessionId: 'pi_chat', cwd: '/work/a', status: 'busy', title: 'Pi session' },
    { sessionId: 'pi_chat', cwd: '/work/b', status: 'idle', title: 'Pi session' },
  ])
  settleRun()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(core(), [
    { sessionId: 'pi_chat', cwd: '/work/a', status: 'idle', title: 'Pi session' },
    { sessionId: 'pi_chat', cwd: '/work/b', status: 'idle', title: 'Pi session' },
  ])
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
    assert.deepEqual(sanitizeModels([{ provider: 'bad provider', id: 'model', reasoning: false }]), [])
    assert.deepEqual(sanitizeModels([{ provider: 'local', id: ' model', reasoning: false }]), [])
    assert.deepEqual(sanitizeModels([{ provider: 'local', id: 'model', contextWindow: 0, reasoning: false }]), [])
  assert.deepEqual(sanitizeModels([
    { provider: 'openrouter', id: 'anthropic/claude', providerName: 'Provider [/Users/private/config]', name: 'endpoint:https://secret.invalid/v1', reasoning: false },
    { provider: 'local', id: '/Users/private/model.gguf', reasoning: false },
    { provider: 'local', id: '../private/model.gguf', reasoning: false },
    { provider: 'local', id: 'C:\\private\\model.gguf', reasoning: false },
  ]), [{ providerId: 'openrouter', modelId: 'anthropic/claude', reasoning: false }])
})

test('model sanitizer isolates invalid records without changing valid model capabilities', () => {
    const first = { provider: 'local', id: 'first', reasoning: false }
    const last = { provider: 'local', id: 'last', reasoning: true, contextWindow: 32000, maxTokens: 4096 }
    const invalid = [
        null, undefined, 42, [], 'model',
        { provider: 'github-copilot', id: 'microsoft-decision-1', contextWindow: 32768 },
        { provider: 'local', id: 'null-reasoning', reasoning: null },
        { provider: 'local', id: 'string-reasoning', reasoning: 'true' },
        { provider: 'bad provider', id: 'bad-provider', reasoning: false },
        { provider: 'local', id: ' bad-id', reasoning: false },
        { provider: 'local', id: 'bad-name', reasoning: false, name: 42 },
        { provider: 'local', id: 'bad-provider-name', reasoning: false, providerName: 'x'.repeat(257) },
        { provider: 'local', id: 'bad-context', reasoning: false, contextWindow: 0 },
        { provider: 'local', id: 'bad-output', reasoning: false, maxTokens: -1 },
    ]
    assert.deepEqual(sanitizeModels([first, ...invalid, last]), [
        { providerId: 'local', modelId: 'first', reasoning: false },
        { providerId: 'local', modelId: 'last', reasoning: true, contextWindow: 32000, maxOutputTokens: 4096 },
    ])
    assert.deepEqual(sanitizeModels(invalid), [])
})

test('model list and set use exact SDK snapshot objects and report current selection', async () => {
  const catalog = new SidecarSessionCatalog()
  const manager = makeManager()
  const first = { provider: 'local', id: 'model-1', name: 'One', contextWindow: 1000, maxTokens: 100, reasoning: false, apiKey: 'hidden' }
  const second = { provider: 'local', id: 'model-2', name: 'Two', contextWindow: 2000, maxTokens: 200, reasoning: true, headers: { Authorization: 'hidden' } }
    // 无效记录与有效记录共用身份时，setModel 也不能误选前面的无效 SDK 对象。
    const invalid = { provider: 'local', id: 'model-2', apiKey: 'hidden' }
    const snapshot = [first, invalid, second]
  let selected: unknown
  const session: {
    abort(): Promise<void>
    state: { messages: unknown[] }
    model: unknown
    thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    modelRuntime: { getAvailableSnapshot(): readonly unknown[] }
    setModel(model: unknown): Promise<void>
    setThinkingLevel(level: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'): void
  } = {
    abort: async () => {}, state: { messages: [] }, model: first,
    modelRuntime: { getAvailableSnapshot: () => snapshot },
    setModel: async (model) => { selected = model; session.model = model },
    setThinkingLevel: (level) => { session.thinkingLevel = level },
  }
  catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
  catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
  catalog.setChatRuntimeFactory(async () => ({ session, dispose: async () => {} }))
  catalog.setModelRuntimeFactory(async () => ({ session, dispose: async () => {} }))
  await catalog.createSession({ cwd: '/work/proj' })
  const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)

  const listed = await bridge.handle('model.list', { cwd: '/work/proj', sessionId: 'pi_chat' })
  assert.equal(listed.status, 200)
  assert.deepEqual((listed.body as { current: unknown }).current, { providerId: 'local', modelId: 'model-1' })
  assert.equal(JSON.stringify(listed.body).includes('apiKey'), false)

  const set = await bridge.handle('model.set', { cwd: '/work/proj', sessionId: 'pi_chat', providerId: 'local', modelId: 'model-2', thinkingLevel: 'high' })
  assert.deepEqual(set, { status: 200, ok: true, body: { model: { providerId: 'local', modelId: 'model-2', thinkingLevel: 'high' } } })
  assert.equal(selected, second, 'setModel must receive the SDK-owned snapshot object')
  assert.deepEqual((await bridge.handle('model.list', { cwd: '/work/proj', sessionId: 'pi_chat' })).body, {
    models: [
      { providerId: 'local', modelId: 'model-1', name: 'One', contextWindow: 1000, maxOutputTokens: 100, reasoning: false },
      { providerId: 'local', modelId: 'model-2', name: 'Two', contextWindow: 2000, maxOutputTokens: 200, reasoning: true },
    ],
    current: { providerId: 'local', modelId: 'model-2', thinkingLevel: 'high' },
  })
    snapshot.push({ provider: 'github-copilot', id: 'microsoft-decision-1', apiKey: 'hidden' })
    assert.deepEqual(await bridge.handle('model.set', { cwd: '/work/proj', sessionId: 'pi_chat', providerId: 'github-copilot', modelId: 'microsoft-decision-1' }), {
        status: 409, ok: false, body: { error: 'model_unavailable' },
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
  catalog.setModelRuntimeFactory(async (readOnlyManager) => {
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
