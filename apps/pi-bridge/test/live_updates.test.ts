import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { CHAT_UPDATE_THROTTLE_MS, MAX_CONCURRENT_SIDE_REQUESTS, MAX_PENDING_OUTPUT_FRAMES, MAX_QUEUED_SIDE_REQUESTS, PiBridge, SidecarSessionCatalog, ToolBroker, createFrameWriter, readLines, type Frame, type PiChatMessage } from '../dist/main.js'

const ref = { cwd: '/work/proj', sessionId: 'pi_live' }
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 2000
    while (!condition() && Date.now() < deadline) await delay(5)
    assert.ok(condition(), 'expected live update before timeout')
}

class FakeSDKSession {
    state: { messages: unknown[]; streamingMessage?: unknown } = { messages: [] }
    listeners = new Set<(event: { type: string }) => void>()
    oldListeners: Array<(event: { type: string }) => void> = []
    subscriptions = 0
    unsubscriptions = 0
    disposed = 0
    contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined = { tokens: 128, contextWindow: 4096, percent: 3.125 }
    resolveRun?: () => void
    rejectRun?: (error: Error) => void

    getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined {
        return this.contextUsage
    }

    subscribe(listener: (event: { type: string }) => void): () => void {
        this.subscriptions++
        this.listeners.add(listener)
        this.oldListeners.push(listener)
        return () => {
            this.unsubscriptions++
            this.listeners.delete(listener)
        }
    }

    emit(type: string, message?: unknown): void {
        // Match agent-core: reduce state before invoking AgentSession listeners.
        if (type === 'message_start' || type === 'message_update') this.state.streamingMessage = message
        if (type === 'message_end') {
            this.state.streamingMessage = undefined
            this.state.messages.push(message)
        }
        for (const listener of this.listeners) listener({ type, message })
    }

    partial(text: string, options: { usage?: unknown; timestamp?: number } = {}): void {
        this.emit('message_update', { role: 'assistant', content: [{ type: 'text', text }], timestamp: options.timestamp ?? 2, ...(options.usage ? { usage: options.usage } : {}) })
    }

    async prompt(text: string, options?: { preflightResult?: (accepted: boolean) => void }): Promise<void> {
        const run = new Promise<void>((resolve, reject) => {
            this.resolveRun = resolve
            this.rejectRun = reject
        })
        options?.preflightResult?.(true)
        this.emit('message_end', { role: 'user', content: text, timestamp: 1 })
        await run
    }

    finish(text?: string, failed = false): void {
        if (text !== undefined) this.partial(text)
        if (this.state.streamingMessage) this.emit('message_end', this.state.streamingMessage)
        this.emit('agent_end')
        this.emit('agent_settled')
        if (failed) this.rejectRun?.(new Error('PRIVATE SDK FAILURE'))
        else this.resolveRun?.()
        this.resolveRun = undefined
        this.rejectRun = undefined
    }

    async abort(): Promise<void> {
        this.finish(undefined, true)
    }
}

interface ChatEvent {
    type: 'chat.delta' | 'chat.replaced' | 'chat.resync'
    sessionId: string
    cwd: string
    epoch: string
    sequence: number
    status: 'busy' | 'idle'
    baseMessageId?: string
    messages: PiChatMessage[]
    removals?: string[]
    contextUsage: { tokens: number | null; contextWindow: number } | null
    eventId: number
    prevEventId: number
}

async function liveBridge(t: TestContext, options: { sessionFile?: string; onFrame?: (frame: Frame) => void | Promise<void> } = {}) {
    const catalog = new SidecarSessionCatalog()
    const runtimes: FakeSDKSession[] = []
    const frames: Frame[] = []
    const manager = { getSessionId: () => ref.sessionId, getCwd: () => ref.cwd, getSessionFile: () => options.sessionFile }
    catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
    catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {} }, dispose: async () => {} }))
    catalog.setChatRuntimeFactory(async () => {
        const session = new FakeSDKSession()
        runtimes.push(session)
        return { session, dispose: async () => { session.disposed++ } }
    })
    const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true, async (frame) => {
        await options.onFrame?.(frame)
        frames.push(frame)
    })
    t.after(async () => {
        await bridge.dispose()
        await catalog.disposeAll()
    })
    const history = async () => {
        const result = await bridge.handle('chat.history', ref)
        assert.equal(result.ok, true)
        return result.body as { messages: PiChatMessage[]; status: 'busy' | 'idle'; cursor: { epoch: string; sequence: number }; eventId: number; anchorFound: boolean; truncated: boolean }
    }
    assert.equal((await bridge.handle('session.create', ref)).ok, true)
    await history()
    await bridge.handle('chat.subscribe', { subscriptionId: 'live' })
    const events = () => frames.filter((frame) => frame.kind === 'event' && frame.event === 'pi').map((frame) => (frame as { body: ChatEvent }).body)
    // 事件是增量；测试用合并视图模拟网页缓存。
    const view = () => {
        const merged: PiChatMessage[] = []
        for (const event of events()) {
            if (event.type === 'chat.resync') { merged.length = 0; continue }
            const removals = new Set(event.removals ?? [])
            for (let index = merged.length - 1; index >= 0; index--) {
                if (removals.has(merged[index].id)) merged.splice(index, 1)
            }
            for (const message of event.messages) {
                const at = merged.findIndex((item) => item.id === message.id)
                if (at >= 0) merged[at] = message
                else merged.push(message)
            }
        }
        return merged
    }
    const prompt = async () => assert.equal((await bridge.handle('chat.prompt', { ...ref, prompt: 'hello' })).ok, true)
    return { bridge, catalog, runtimes, frames, history, events, view, prompt }
}

test('SidecarBridge fake SDK publishes thinking during the run', async (t) => {
    const { runtimes, events, view, prompt } = await liveBridge(t)
    await prompt()
    const sdk = runtimes[0]
    const update = (thinking: string, text = '') => {
        const content = [{ type: 'thinking', thinking }, ...(text ? [{ type: 'text', text }] : [])]
        sdk.emit('message_update', { role: 'assistant', content, timestamp: 2 })
    }
    update('first thought')
    await waitFor(() => view().at(-1)?.thinking === 'first thought')
    assert.equal(events().at(-1)?.status, 'busy')
    assert.equal(view().at(-1)?.text, undefined)
    update('first thought, still thinking')
    await waitFor(() => view().at(-1)?.thinking === 'first thought, still thinking')
    update('first thought, still thinking', 'answer')
    await waitFor(() => view().at(-1)?.text === 'answer')
    assert.equal(view().at(-1)?.thinking, 'first thought, still thinking')
    sdk.finish()
    await waitFor(() => events().at(-1)?.status === 'idle')
    assert.equal(view().at(-1)?.thinking, 'first thought, still thinking')
})

test('SidecarBridge fake SDK publishes coalesced partials before settlement and flushes final content', async (t) => {
    const { catalog, runtimes, history, events, prompt , view} = await liveBridge(t)
    const sdk = runtimes[0]
    await history()
    await history()
    assert.equal(sdk.subscriptions, 1)
    const entry = catalog.activeEntry(ref.cwd, ref.sessionId)!
    entry.modifiedAt = '2000-01-01T00:00:00.000Z'
    await prompt()
    await waitFor(() => events().length > 0)
    assert.deepEqual(events().at(-1)?.contextUsage, { tokens: 128, contextWindow: 4096 })
    let snapshots = 0
    const original = catalog.chatHistory.bind(catalog)
    catalog.chatHistory = async (params) => { snapshots++; return original(params) }
    for (let index = 0; index < 1000; index++) sdk.partial(`partial ${index}`)
    assert.equal(snapshots, 0, 'tokens must not each enqueue a snapshot')
    await waitFor(() => view().at(-1)?.text === 'partial 999')
    assert.equal(events().at(-1)?.status, 'busy')
    assert.ok(entry.chatRun, 'partial must arrive while prompt is unresolved')
    assert.equal(snapshots, 1)
    const summary = (await catalog.listSessions(ref.cwd))[0]
    assert.equal(summary.messageCount, 2)
    assert.ok(summary.modifiedAt > '2000-01-01T00:00:00.000Z')
    sdk.partial('pending throttle')
    sdk.finish('final answer')
    await waitFor(() => events().at(-1)?.status === 'idle')
    const final = events().at(-1)!
    assert.equal(view().at(-1)?.text, 'final answer')
    assert.equal(view().filter((message) => message.role === 'assistant').length, 1)
    const restored = await history()
    assert.deepEqual(restored.messages, view())
    assert.deepEqual(restored.cursor, { epoch: final.epoch, sequence: final.sequence })
    assert.equal((await catalog.listSessions(ref.cwd))[0].messageCount, 2)
    assert.equal(sdk.subscriptions, 1)
    assert.equal(runtimes.length, 1)
})

test('SidecarBridge reports measured output token speed for the active generation', async (t) => {
    const { runtimes, history, events, prompt , view} = await liveBridge(t)
    await history()
    const startedAt = Date.now() - 2000
    await prompt()
    const sdk = runtimes[0]
    sdk.partial('streaming answer', { timestamp: startedAt, usage: { output: 100 } })
    await waitFor(() => view().at(-1)?.outputTokens === 100)
    const live = view().at(-1)!
    assert.equal(live.outputTokens, 100)
    assert.ok((live.outputTokensPerSecond ?? 0) > 0, 'streaming speed must be measured')
    sdk.partial('final answer', { timestamp: startedAt, usage: { output: 120 } })
    sdk.finish()
    await waitFor(() => events().at(-1)?.status === 'idle')
    const final = view().at(-1)!
    assert.equal(final.outputTokens, 120)
    assert.ok((final.outputTokensPerSecond ?? 0) > 0, 'completed speed must be measured')
    // HTTP history reads repair from the same snapshot and keep the metric.
    assert.equal((await history()).messages.at(-1)?.outputTokens, 120)
})

test('SidecarBridge keeps measured token speed for earlier generations', async (t) => {
    const { runtimes, history, events, prompt, view } = await liveBridge(t)
    await history()
    const sdk = runtimes[0]
    const firstStartedAt = Date.now() - 2000
    await prompt()
    sdk.partial('first answer', { timestamp: firstStartedAt, usage: { output: 100 } })
    sdk.finish()
    await waitFor(() => events().at(-1)?.status === 'idle')
    const first = (await history()).messages.filter((message) => message.role === 'assistant')
    assert.equal(first.length, 1)
    assert.equal(first[0].outputTokens, 100)
    assert.ok((first[0].outputTokensPerSecond ?? 0) > 0)

    await prompt()
    const secondStartedAt = Date.now() - 1000
    // 新生成开始时只清理自己的旧测量，不能丢掉第一轮已完成的速度。
    sdk.emit('message_start', { role: 'assistant', content: [], timestamp: secondStartedAt })
    sdk.partial('second answer', { timestamp: secondStartedAt, usage: { output: 80 } })
    await waitFor(() => view().filter((message) => message.role === 'assistant').length === 2)
    const during = (await history()).messages.filter((message) => message.role === 'assistant')
    assert.equal(during.length, 2)
    assert.equal(during[0].outputTokens, 100)
    assert.ok((during[0].outputTokensPerSecond ?? 0) > 0, 'completed speed must survive the next generation')
    assert.equal(during[1].outputTokens, 80)
    assert.ok((during[1].outputTokensPerSecond ?? 0) > 0, 'streaming speed must be measured')

    sdk.finish()
    await waitFor(() => events().at(-1)?.status === 'idle')
    const completed = (await history()).messages.filter((message) => message.role === 'assistant')
    assert.equal(completed.length, 2)
    assert.equal(completed[0].outputTokens, 100)
    assert.ok((completed[0].outputTokensPerSecond ?? 0) > 0)
    assert.equal(completed[1].outputTokens, 80)
    assert.ok((completed[1].outputTokensPerSecond ?? 0) > 0)
})

test('SidecarBridge publishes an idle compaction summary', async (t) => {
    const { runtimes, history, events, view } = await liveBridge(t)
    await history()
    const sdk = runtimes[0]
    sdk.state.messages = [
        { role: 'compactionSummary', summary: 'Earlier work completed.', tokensBefore: 12_000, timestamp: 10 },
        { role: 'user', content: 'continue', timestamp: 11 },
    ]
    // 手动压缩发生在空闲状态；compaction_end 也必须触发字幕更新。
    sdk.emit('compaction_end')
    await waitFor(() => view().some((message) => message.role === 'compaction'))
    const compaction = view().find((message) => message.role === 'compaction')!
    assert.equal(compaction.text, 'Earlier work completed.')
    assert.equal(compaction.tokensBefore, 12_000)
    assert.equal(compaction.createdAt, '1970-01-01T00:00:00.010Z')
    assert.deepEqual((await history()).messages, view())
    assert.equal(events().at(-1)?.status, 'idle')
})

test('SidecarBridge surfaces failed assistant responses with bounded error text', async (t) => {
    const { runtimes, history, events, prompt , view} = await liveBridge(t)
    await history()
    await prompt()
    const sdk = runtimes[0]
    sdk.emit('message_end', { role: 'assistant', content: [], timestamp: Date.now() - 1000, stopReason: 'error', errorMessage: 'Provider error 500 at /work/proj/router' })
    sdk.finish()
    await waitFor(() => events().at(-1)?.status === 'idle')
    const failed = view().at(-1)!
    assert.deepEqual(failed.error, { reason: 'error', message: 'Provider error 500 at ./router' })
    assert.doesNotMatch(JSON.stringify(view()), /\/work\/proj/)
    assert.deepEqual((await history()).messages.at(-1)?.error, failed.error)
})

for (const phase of ['initial', 'final'] as const) {
    test(`SidecarBridge fake SDK ${phase} snapshot failure emits resync without another SDK event`, async (t) => {
        const { catalog, runtimes, history, events, prompt , view} = await liveBridge(t)
        const original = catalog.chatHistory.bind(catalog)
        let fail = phase === 'initial'
        catalog.chatHistory = async (params) => {
            if (fail) {
                fail = false
                throw new Error('PRIVATE SNAPSHOT FAILURE')
            }
            return original(params)
        }
        await prompt()
        await waitFor(() => events().length > 0)
        if (phase === 'final') {
            fail = true
            runtimes[0].finish('final recovery')
        }
        await waitFor(() => events().at(-1)?.type === 'chat.resync')
        const resync = events().at(-1)!
        assert.equal(resync.status, phase === 'initial' ? 'busy' : 'idle')
        assert.deepEqual(resync.messages, [])
        assert.doesNotMatch(JSON.stringify(events()), /PRIVATE/)
        const recovered = await history()
        assert.ok(recovered.cursor.sequence > resync.sequence)
        if (phase === 'final') assert.equal(recovered.messages.at(-1)?.text, 'final recovery')
    })
}

test('SidecarBridge retains updates that arrive during a failed snapshot', async (t) => {
    const { catalog, runtimes, events, history, prompt , view} = await liveBridge(t)
    await prompt()
    await waitFor(() => events().length > 0)
    const original = catalog.chatHistory.bind(catalog)
    let calls = 0
    let snapshotStarted!: () => void
    let releaseSnapshot!: () => void
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve })
    catalog.chatHistory = async (params) => {
        calls++
        if (calls === 1) {
            snapshotStarted()
            await new Promise<void>((resolve) => { releaseSnapshot = resolve })
            throw new Error('snapshot failed')
        }
        return original(params)
    }

    runtimes[0].partial('first update')
    await started
    runtimes[0].partial('second update')
    releaseSnapshot()

    await waitFor(() => events().at(-1)?.type === 'chat.resync')
    assert.equal((await history()).messages.at(-1)?.text, 'second update')
})

test('SidecarBridge fake SDK history cursor belongs to captured content, not queued final work', async (t) => {
    const { catalog, runtimes, history, events, prompt , view} = await liveBridge(t)
    await prompt()
    await waitFor(() => events().length > 0)
    const original = catalog.chatHistory.bind(catalog)
    let release!: () => void
    let captured = false
    let hold = true
    catalog.chatHistory = async (params) => {
        const snapshot = await original(params)
        if (hold) {
            hold = false
            captured = true
            await new Promise<void>((resolve) => { release = resolve })
        }
        return snapshot
    }
    const delayedHistory = history()
    await waitFor(() => captured)
    runtimes[0].finish('new final')
    await waitFor(() => events().at(-1)?.status === 'idle')
    release()
    const old = await delayedHistory
    const final = events().at(-1)!
    assert.equal(old.status, 'busy')
    assert.ok(old.cursor.sequence < final.sequence)
    assert.notDeepEqual(old.messages, view())
    const current = await history()
    assert.equal(current.cursor.sequence, final.sequence)
})

test('SidecarBridge fake SDK coalesces updates behind a blocked snapshot and retains final flush', async (t) => {
    const { catalog, runtimes, events, prompt , view} = await liveBridge(t)
    const original = catalog.chatHistory.bind(catalog)
    let release!: () => void
    let calls = 0
    catalog.chatHistory = async (params) => {
        const snapshot = await original(params)
        if (++calls === 1) await new Promise<void>((resolve) => { release = resolve })
        return snapshot
    }
    await prompt()
    await waitFor(() => calls === 1)
    for (let index = 0; index < 1000; index++) runtimes[0].partial(`queued ${index}`)
    runtimes[0].finish('final behind blocked snapshot')
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    const blockedCalls = calls
    release()
    assert.equal(blockedCalls, 1)
    await waitFor(() => events().at(-1)?.status === 'idle')
    assert.equal(calls, 2)
    assert.equal(view().at(-1)?.text, 'final behind blocked snapshot')
})

test('SidecarBridge fake SDK cancellation, close, replacement and disposal suppress obsolete listeners', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-pi-live-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'session.jsonl')
    const { bridge, catalog, runtimes, history, events, prompt, frames , view} = await liveBridge(t, { sessionFile: file })
    await prompt()
    const first = runtimes[0]
    first.partial('cancel me')
    writeFileSync(file, 'changed while busy')
    await history()
    await catalog.refreshExternallyModifiedSessions()
    assert.equal(runtimes.length, 1, 'busy runtime must not reload')
    assert.equal((await bridge.handle('chat.cancel', ref)).ok, true)
    await waitFor(() => events().at(-1)?.status === 'idle')
    assert.equal(first.unsubscriptions, 1)
    assert.equal(first.disposed, 1)
    const second = runtimes[1]
    assert.equal(second.subscriptions, 1)
    await prompt()
    await waitFor(() => events().at(-1)?.status === 'busy')
    const beforeOld = events().length
    for (const listener of first.oldListeners) listener({ type: 'message_update' })
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    assert.equal(events().length, beforeOld)
    await bridge.handle('chat.cancel', ref)
    await waitFor(() => events().at(-1)?.status === 'idle')
    const beforeCanceled = events().length
    second.partial('late canceled event')
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    assert.equal(events().length, beforeCanceled)
    await prompt()
    second.partial('pending close')
    await bridge.handle('session.close', ref)
    assert.equal(second.unsubscriptions, 1)
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    const beforeClosed = events().length
    for (const listener of second.oldListeners) listener({ type: 'message_update' })
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    assert.equal(events().length, beforeClosed)
    await bridge.handle('session.create', ref)
    await history()
    const third = runtimes.at(-1)!
    await bridge.dispose()
    assert.equal(third.unsubscriptions, 1)
    const beforeDisposed = frames.length
    for (const listener of third.oldListeners) listener({ type: 'message_update' })
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    assert.equal(frames.length, beforeDisposed)
    assert.equal(catalog.activeEntry(ref.cwd, ref.sessionId)?.runtime.session, third)
})

test('SidecarBridge fake SDK cancel flushes aborted content and ignores later idle events', async (t) => {
    const { bridge, runtimes, history, events, prompt , view} = await liveBridge(t)
    await prompt()
    runtimes[0].partial('aborted partial')
    await bridge.handle('chat.cancel', ref)
    await waitFor(() => events().at(-1)?.status === 'idle')
    assert.equal(view().at(-1)?.text, 'aborted partial')
    const before = events().length
    runtimes[0].partial('late idle partial')
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    assert.equal(events().length, before)
    assert.equal((await history()).messages.at(-1)?.text, 'aborted partial')
})

test('SidecarBridge fake SDK unsubscribe cancels pending work without rebinding the runtime', async (t) => {
    const { bridge, runtimes, history, events, prompt , view} = await liveBridge(t)
    await prompt()
    await waitFor(() => events().length > 0)
    runtimes[0].partial('pending unsubscribe')
    await bridge.handle('chat.unsubscribe', { subscriptionId: 'live' })
    const before = events().length
    runtimes[0].finish('finished while unsubscribed')
    await delay(CHAT_UPDATE_THROTTLE_MS * 2)
    assert.equal(events().length, before)
    await bridge.handle('chat.subscribe', { subscriptionId: 'new' })
    assert.equal((await history()).messages.at(-1)?.text, 'finished while unsubscribed')
    assert.equal(runtimes[0].subscriptions, 1)
})

test('SidecarBridge fake SDK final write failure attempts a sanitized resync', async (t) => {
    let failed = false
    const { runtimes, events, prompt, history , view} = await liveBridge(t, { onFrame: (frame) => {
        if (frame.kind !== 'event' || frame.event !== 'pi') return
        const body = frame.body as ChatEvent
        if (body.type === 'chat.delta' && body.status === 'idle' && !failed) {
            failed = true
            throw new Error('PRIVATE WRITE FAILURE')
        }
    } })
    await prompt()
    runtimes[0].finish('recover final write')
    await waitFor(() => events().at(-1)?.type === 'chat.resync')
    assert.equal(events().at(-1)?.status, 'idle')
    assert.doesNotMatch(JSON.stringify(events()), /PRIVATE/)
    assert.equal((await history()).messages.at(-1)?.text, 'recover final write')
})

test('SidecarBridge fake SDK partial snapshots retain redaction and message, tool and UTF-8 bounds', async (t) => {
    const { runtimes, history, events, prompt , view} = await liveBridge(t)
    await prompt()
    const sdk = runtimes[0]
    const content = [
        { type: 'thinking', thinking: 'visible thinking' },
        { type: 'thinking', thinking: 'PRIVATE SIGNATURE', redacted: true },
        { type: 'image', data: 'PRIVATE IMAGE' },
        { type: 'text', text: '\u4e2d'.repeat(40000) },
        { type: 'toolCall', id: 'PRIVATE-ID', name: 'bash', arguments: { command: 'npm test' } },
        { type: 'toolCall', id: 'PRIVATE-WRITE', name: 'write', arguments: { path: 'file.ts', content: 'PRIVATE WRITE' } },
        { type: 'toolCall', id: 'PRIVATE-EDIT', name: 'edit', arguments: { path: '/outside/PRIVATE', edits: [{ oldText: 'PRIVATE OLD', newText: 'PRIVATE NEW' }] } },
        ...Array.from({ length: 150 }, (_, index) => ({ type: 'toolCall', id: `PRIVATE-${index}`, name: 'ls', arguments: {} })),
        { type: 'text', text: 'PRIVATE BEYOND PART LIMIT' },
    ]
    sdk.emit('message_update', { role: 'assistant', content, timestamp: 2, apiKey: 'PRIVATE KEY' })
    await waitFor(() => view().at(-1)?.tools?.length === 32)
    const partial = view().at(-1)!
    assert.equal(partial.thinking, 'visible thinking')
    assert.ok(Buffer.byteLength(partial.text!, 'utf8') <= 32 << 10)
    assert.equal(partial.text?.includes('\ufffd'), false)
    assert.deepEqual(partial.tools?.slice(0, 3).map(({ input }) => input), [{ command: 'npm test' }, { path: 'file.ts' }, { external: true }])
    assert.doesNotMatch(JSON.stringify(view()), /PRIVATE|\/work\/proj|\/outside/)
    sdk.state.messages = Array.from({ length: 1100 }, (_, index) => ({ role: 'user', content: 'bounded', timestamp: index + 10 }))
    const bounded = await history()
    assert.equal(bounded.messages.length, 1000)
    assert.equal(bounded.messages.at(-1)?.role, 'assistant')
    sdk.state.messages = Array.from({ length: 5000 }, () => ({ role: 'toolResult', content: [] }))
    assert.equal((await history()).messages.length, 1)
    sdk.state.messages = Array.from({ length: 20 }, (_, index) => ({ role: 'user', content: 'x'.repeat(32 << 10), timestamp: index + 10 }))
    sdk.partial('oversized event')
    await waitFor(() => events().at(-1)?.type === 'chat.resync')
    assert.ok(Buffer.byteLength(JSON.stringify(events().at(-1)), 'utf8') < 256 << 10)
    assert.equal((await history()).messages.at(-1)?.text, 'oversized event')
})

class SlowWritable extends Writable {
    blocked = false
    lines: unknown[] = []
    releaseWrite?: (error?: Error | null) => void

    constructor() {
        super({ highWaterMark: 1 })
    }

    _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        this.lines.push(JSON.parse(chunk.toString('utf8')))
        if (this.blocked) this.releaseWrite = callback
        else callback()
    }

    consume(): void {
        this.blocked = false
        const release = this.releaseWrite
        this.releaseWrite = undefined
        release?.()
    }
}

for (const blockedFrame of ['chat', 'status', 'reset'] as const) {
    test(`SidecarBridge bounds SDK bursts and status/reset work while ${blockedFrame} waits for Writable drain`, async (t) => {
        const output = new SlowWritable()
        const write = createFrameWriter(output)
        let writeCalls = 0
        const { bridge, catalog, runtimes, events, view, prompt } = await liveBridge(t, { onFrame: (frame) => {
            writeCalls++
            return write(frame)
        } })
        await prompt()
        await waitFor(() => events().length > 0)
        await delay(20)
        const sdk = runtimes[0]
        const originalStatuses = catalog.sessionStatuses.bind(catalog)
        if (blockedFrame === 'reset') {
            catalog.sessionStatuses = () => Array.from({ length: 1001 }, (_, index) => ({ ...ref, sessionId: `pi_${index}`, status: 'busy' }))
        }
        output.blocked = true
        try {
            if (blockedFrame === 'chat') sdk.partial('blocked chat')
            else await bridge.handle('chat.subscribe', { subscriptionId: 'live' })
            await waitFor(() => output.writableNeedDrain)
            const blockedBytes = output.writableLength
            const blockedCalls = writeCalls
            const blockedLines = output.lines.length
            assert.ok(blockedBytes > 0 && blockedBytes <= (256 << 10) + 1)
            const queue = bridge as unknown as {
                eventTail: Promise<void>
                pendingChatUpdates: Map<string, unknown>
                statusUpdateQueued: boolean
            }
            let tail: Promise<void> | undefined
            for (let round = 0; round < 5; round++) {
                for (let token = 0; token < 200; token++) sdk.partial(`round ${round} token ${token}`)
                for (let request = 0; request < 100; request++) await bridge.handle('chat.subscribe', { subscriptionId: 'live' })
                await delay(CHAT_UPDATE_THROTTLE_MS + 20)
                assert.equal(output.writableLength, blockedBytes, 'stdout bytes must not grow while unread')
                assert.equal(writeCalls, blockedCalls, 'no further frame may reach the slow writer')
                assert.equal(output.lines.length, blockedLines)
                assert.equal(queue.pendingChatUpdates.size, 1)
                assert.equal(queue.statusUpdateQueued, true)
                if (tail) assert.equal(queue.eventTail, tail, 'bursts must not append hidden FIFO jobs')
                tail = queue.eventTail
            }
            catalog.sessionStatuses = originalStatuses
            sdk.finish('final after drain')
            await delay(20)
            assert.equal(writeCalls, blockedCalls)
            output.consume()
            await waitFor(() => events().at(-1)?.status === 'idle')
            assert.equal(view().at(-1)?.text, 'final after drain')
            await delay(20)
            assert.ok(writeCalls - blockedCalls <= 4, 'only coalesced latest chat/status work should remain')
            assert.equal(output.writableLength, 0)
            assert.equal(queue.pendingChatUpdates.size, 0)
        } finally {
            catalog.sessionStatuses = originalStatuses
            output.consume()
        }
    })
}

test('shared JSONL writer preserves event/result/tool FIFO order and bounds queued frames', async () => {
    const output = new SlowWritable()
    output.blocked = true
    const write = createFrameWriter(output)
    const frames = [
        { kind: 'event', event: 'pi', body: { type: 'chat.replaced' } },
        { kind: 'result', id: 'r1', ok: true, status: 200, body: {} },
        { kind: 'tool_request', id: 't1', sessionId: ref.sessionId, cwd: ref.cwd, tool: 'read', input: { path: 'file' } },
        { type: 'tool_cancel', id: 't1' },
        { kind: 'event', event: 'pi.reset', body: {} },
    ] as Parameters<typeof write>[0][]
    const pending = frames.map(write)
    try {
        await waitFor(() => output.writableNeedDrain)
        assert.equal(output.lines.length, 1)
        for (let index = frames.length; index < MAX_PENDING_OUTPUT_FRAMES; index++) {
            const frame = { kind: 'event', event: 'pi.reset', body: {} } as const
            frames.push(frame)
            pending.push(write(frame))
        }
        await assert.rejects(write({ kind: 'event', event: 'pi.reset', body: {} }), /output_queue_full/)
        assert.equal(output.lines.length, 1)
        output.consume()
        await Promise.all(pending)
        assert.deepEqual(output.lines, frames)
        await write({ kind: 'result', id: 'after-drain', ok: true, status: 200 })
        assert.equal(output.lines.length, MAX_PENDING_OUTPUT_FRAMES + 1)
        assert.equal(output.listenerCount('drain'), 0)
        assert.equal(output.listenerCount('error'), 0)
        assert.equal(output.listenerCount('close'), 0)
    } finally {
        output.consume()
        await Promise.allSettled(pending)
    }
})

for (const failure of ['close', 'error'] as const) {
    test(`shared JSONL writer rejects and removes drain listeners on stream ${failure}`, async () => {
        const output = new SlowWritable()
        output.blocked = true
        const write = createFrameWriter(output)
        const pending = write({ kind: 'event', event: 'pi.reset', body: {} })
        const rejected = assert.rejects(pending, /output_(closed|unavailable)/)
        await waitFor(() => output.writableNeedDrain)
        if (failure === 'close') output.destroy()
        else output.releaseWrite?.(new Error('PRIVATE OUTPUT ERROR'))
        await rejected
        assert.equal(output.listenerCount('drain'), 0)
        assert.equal(output.listenerCount('error'), 0)
        assert.equal(output.listenerCount('close'), 0)
        await assert.rejects(write({ kind: 'event', event: 'pi.reset', body: {} }), /output_closed/)
    })
}

for (const failure of ['abort', 'dispose', 'both'] as const) {
    test(`SidecarBridge rebinds exactly one SDK listener after close ${failure} failure`, async (t) => {
        const { bridge, catalog, runtimes, events, view, prompt } = await liveBridge(t)
        await prompt()
        await waitFor(() => events().length > 0)
        const sdk = runtimes[0]
        const entry = catalog.activeEntry(ref.cwd, ref.sessionId)!
        const abort = sdk.abort.bind(sdk)
        const dispose = entry.runtime.dispose.bind(entry.runtime)
        if (failure !== 'dispose') sdk.abort = async () => { throw new Error('fake abort failed') }
        if (failure !== 'abort') entry.runtime.dispose = async () => { throw new Error('fake dispose failed') }
        try {
            const closed = await Promise.all([bridge.handle('session.close', ref), bridge.handle('session.close', ref)])
            assert.ok(closed.every((result) => result.status === 500))
            assert.equal(catalog.activeEntry(ref.cwd, ref.sessionId), entry)
            assert.equal(entry.closing, false)
            assert.equal(sdk.subscriptions, 2)
            assert.equal(sdk.unsubscriptions, 1)
            assert.equal(sdk.listeners.size, 1)
            if (failure === 'dispose') await prompt()
            else assert.ok(entry.chatRun, 'failed abort must leave the existing run busy')
            sdk.partial('partial after failed close')
            await waitFor(() => view().at(-1)?.text === 'partial after failed close')
            assert.equal(events().at(-1)?.status, 'busy')
            assert.equal(sdk.subscriptions, 2, 'delivery must not depend on history rebinding')
            await waitFor(() => (bridge as unknown as { pendingChatUpdates: Map<string, unknown> }).pendingChatUpdates.size === 0)
            const beforeOld = events().length
            sdk.oldListeners[0]({ type: 'message_update' })
            await delay(CHAT_UPDATE_THROTTLE_MS + 20)
            assert.equal(events().length, beforeOld)
            sdk.finish('final after failed close')
            await waitFor(() => events().at(-1)?.status === 'idle')
            assert.equal(view().at(-1)?.text, 'final after failed close')
        } finally {
            sdk.abort = abort
            entry.runtime.dispose = dispose
        }
    })
}

test('tool broker settles asynchronous shared-writer failures without retaining pending requests', async () => {
    const output = new SlowWritable()
    output.blocked = true
    const broker = new ToolBroker(createFrameWriter(output))
    const pending = broker.request('read', { path: 'file' }, ref, ref.cwd)
    const rejected = assert.rejects(pending, /^Error: tool_broker_unavailable$/)
    await waitFor(() => output.writableNeedDrain)
    output.destroy()
    await rejected
    assert.equal(broker.pendingCount, 0)
    broker.shutdown()

    const canceledBroker = new ToolBroker(async (frame) => {
        if ('type' in frame) throw new Error('PRIVATE CANCEL WRITE FAILURE')
    })
    const controller = new AbortController()
    const canceled = canceledBroker.request('read', { path: 'file' }, ref, ref.cwd, controller.signal)
    controller.abort()
    await assert.rejects(canceled, /^Error: tool_canceled$/)
    assert.equal(canceledBroker.pendingCount, 0)
    canceledBroker.shutdown()
})

test('readLines runs bounded reviewer and model catalog operations outside the serialized chat request queue', async () => {
    const input = new PassThrough()
    const written: Frame[] = []
    let releaseChat!: () => void
    const chatGate = new Promise<void>((resolve) => { releaseChat = resolve })
    let chatStarted = false
    let chatFinished = false
    const bridge: Pick<PiBridge, 'handle'> = { async handle(operation) {
        if (operation === 'chat.prompt') {
            chatStarted = true
            await chatGate
            chatFinished = true
            return { ok: true, status: 200, body: { accepted: true } }
        }
        if (operation === 'approval.review') return { ok: true, status: 200, body: { decision: 'allow', reason: 'safe', providerId: 'p', modelId: 'm', policy: 'balanced-v2' } }
        assert.equal(operation, 'model.catalog')
        return { ok: true, status: 200, body: { models: [], current: null } }
    } }
    const broker = new ToolBroker()
    const reading = readLines(bridge, broker, input, async (frame) => { written.push(frame) })
    input.write(JSON.stringify({ type: 'request', id: 'chat', operation: 'chat.prompt', params: {} }) + '\n')
    await waitFor(() => chatStarted)
    input.write(JSON.stringify({ type: 'request', id: 'review', operation: 'approval.review', params: {} }) + '\n')
    await waitFor(() => written.some((frame) => frame.kind === 'result' && frame.id === 'review'))
    input.write(JSON.stringify({ type: 'request', id: 'catalog', operation: 'model.catalog', params: {} }) + '\n')
    await waitFor(() => written.some((frame) => frame.kind === 'result' && frame.id === 'catalog'))
    assert.equal(chatFinished, false)
    releaseChat()
    await waitFor(() => written.some((frame) => frame.kind === 'result' && frame.id === 'chat'))
    input.end()
    await reading
    broker.shutdown()
})

test('readLines queues side operations above the concurrency limit and runs the oldest waiter first', async () => {
    const input = new PassThrough()
    const written: Frame[] = []
    const gates: Array<() => void> = []
    const bridge: Pick<PiBridge, 'handle'> = { async handle(operation) {
        assert.equal(operation, 'approval.review')
        await new Promise<void>((resolve) => { gates.push(resolve) })
        return { ok: true, status: 200, body: { decision: 'allow', reason: 'safe', providerId: 'p', modelId: 'm', policy: 'balanced-v2' } }
    } }
    const broker = new ToolBroker()
    const reading = readLines(bridge, broker, input, async (frame) => { written.push(frame) })
    const total = MAX_CONCURRENT_SIDE_REQUESTS + 1
    for (let index = 0; index < total; index++) {
        input.write(JSON.stringify({ type: 'request', id: `review-${index}`, operation: 'approval.review', params: {} }) + '\n')
    }
    await waitFor(() => gates.length === MAX_CONCURRENT_SIDE_REQUESTS)
    await delay(10)
    assert.equal(gates.length, MAX_CONCURRENT_SIDE_REQUESTS, 'a review above the limit must wait for a slot')
    assert.equal(written.some((frame) => frame.kind === 'result' && frame.id === `review-${MAX_CONCURRENT_SIDE_REQUESTS}`), false)
    gates[0]()
    // The freed slot goes to the oldest waiter, which is the extra review.
    await waitFor(() => gates.length === total)
    for (let index = 1; index < total; index++) gates[index]()
    await waitFor(() => written.filter((frame) => frame.kind === 'result').length === total)
    assert.equal(written.some((frame) => frame.kind === 'result' && frame.status === 503), false)
    input.end()
    await reading
    broker.shutdown()
})

test('readLines cancels a queued side operation without consuming a slot', async () => {
    const input = new PassThrough()
    const written: Frame[] = []
    const gates: Array<() => void> = []
    const bridge: Pick<PiBridge, 'handle'> = { async handle() {
        await new Promise<void>((resolve) => { gates.push(resolve) })
        return { ok: true, status: 200, body: { decision: 'allow', reason: 'safe', providerId: 'p', modelId: 'm', policy: 'balanced-v2' } }
    } }
    const broker = new ToolBroker()
    const reading = readLines(bridge, broker, input, async (frame) => { written.push(frame) })
    for (let index = 0; index < MAX_CONCURRENT_SIDE_REQUESTS; index++) {
        input.write(JSON.stringify({ type: 'request', id: `running-${index}`, operation: 'approval.review', params: {} }) + '\n')
    }
    await waitFor(() => gates.length === MAX_CONCURRENT_SIDE_REQUESTS)
    input.write(JSON.stringify({ type: 'request', id: 'queued', operation: 'approval.review', params: {} }) + '\n')
    await delay(10)
    assert.equal(gates.length, MAX_CONCURRENT_SIDE_REQUESTS, 'a queued review must not start before a slot frees')
    input.write(JSON.stringify({ type: 'cancel', id: 'queued' }) + '\n')
    await waitFor(() => written.some((frame) => frame.kind === 'result' && frame.id === 'queued'))
    const canceled = written.find((frame) => frame.kind === 'result' && frame.id === 'queued')
    assert.equal(canceled?.kind === 'result' ? canceled.status : undefined, 499)
    gates[0]()
    await delay(10)
    assert.equal(gates.length, MAX_CONCURRENT_SIDE_REQUESTS, 'a canceled waiter must never start')
    for (let index = 1; index < MAX_CONCURRENT_SIDE_REQUESTS; index++) gates[index]()
    await waitFor(() => written.filter((frame) => frame.kind === 'result').length === MAX_CONCURRENT_SIDE_REQUESTS + 1)
    input.end()
    await reading
    broker.shutdown()
})

test('readLines admits queued side operations when limits.set raises the concurrency limit', async () => {
    const input = new PassThrough()
    const written: Frame[] = []
    const gates: Array<() => void> = []
    const catalog = new SidecarSessionCatalog()
    const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
    const handle = bridge.handle.bind(bridge)
    bridge.handle = async (operation, params, signal) => {
        if (operation === 'approval.review') {
            await new Promise<void>((resolve) => { gates.push(resolve) })
            return { ok: true, status: 200, body: { decision: 'allow', reason: 'safe', providerId: 'p', modelId: 'm', policy: 'balanced-v2' } }
        }
        return handle(operation, params, signal)
    }
    const broker = new ToolBroker()
    const reading = readLines(bridge, broker, input, async (frame) => { written.push(frame) })
    input.write(JSON.stringify({ type: 'request', id: 'limits', operation: 'limits.set', params: { maxConcurrent: 2, maxQueued: 4 } }) + '\n')
    await waitFor(() => written.some((frame) => frame.kind === 'result' && frame.id === 'limits'))
    assert.deepEqual(bridge.sideOperationLimits, { maxConcurrent: 2, maxQueued: 4 })
    for (let index = 0; index < 3; index++) {
        input.write(JSON.stringify({ type: 'request', id: `review-${index}`, operation: 'approval.review', params: {} }) + '\n')
    }
    await waitFor(() => gates.length === 2)
    await delay(10)
    assert.equal(gates.length, 2, 'the third review must wait at the configured limit')
    input.write(JSON.stringify({ type: 'request', id: 'limits-2', operation: 'limits.set', params: { maxConcurrent: 3, maxQueued: 4 } }) + '\n')
    await waitFor(() => gates.length === 3)
    for (let index = 0; index < gates.length; index++) gates[index]()
    await waitFor(() => written.filter((frame) => frame.kind === 'result').length === 5)
    input.end()
    await reading
    broker.shutdown()
})

test('readLines rejects side operations when the side wait queue is full', async () => {
    const input = new PassThrough()
    const written: Frame[] = []
    let started = 0
    let releaseAll!: () => void
    const gate = new Promise<void>((resolve) => { releaseAll = resolve })
    const bridge: Pick<PiBridge, 'handle'> = { async handle() {
        started++
        await gate
        return { ok: true, status: 200, body: { decision: 'allow', reason: 'safe', providerId: 'p', modelId: 'm', policy: 'balanced-v2' } }
    } }
    const broker = new ToolBroker()
    const reading = readLines(bridge, broker, input, async (frame) => { written.push(frame) })
    const accepted = MAX_CONCURRENT_SIDE_REQUESTS + MAX_QUEUED_SIDE_REQUESTS
    const total = accepted + 1
    for (let index = 0; index < total; index++) {
        input.write(JSON.stringify({ type: 'request', id: `review-${index}`, operation: 'approval.review', params: {} }) + '\n')
    }
    await waitFor(() => started === MAX_CONCURRENT_SIDE_REQUESTS && written.some((frame) => frame.kind === 'result' && frame.id === `review-${accepted}`))
    const rejected = written.find((frame) => frame.kind === 'result' && frame.id === `review-${accepted}`)
    assert.equal(rejected?.kind === 'result' ? rejected.status : undefined, 503)
    assert.deepEqual(rejected?.kind === 'result' ? rejected.body : undefined, { error: 'reviewer_capacity_limited' })
    releaseAll()
    await waitFor(() => written.filter((frame) => frame.kind === 'result').length === total)
    assert.equal(started, accepted, 'every accepted side operation must run after the queue drains')
    input.end()
    await reading
    broker.shutdown()
})

for (const exit of ['error frame failure', 'input failure', 'EOF', 'queue failure'] as const) {
    test(`readLines cancels, shuts down and drains on ${exit} without masking the original error`, async () => {
        const input = new PassThrough()
        const written: Array<{ kind: string; id?: string; status?: number }> = []
        const output = new Writable({ write(chunk, _encoding, callback) {
            const frame = JSON.parse(chunk.toString('utf8')) as typeof written[number]
            written.push(frame)
            if (frame.kind === 'error' || (frame.kind === 'result' && exit !== 'EOF')) {
                callback(new Error('injected output failure'))
            } else callback()
        } })
        const sharedWrite = createFrameWriter(output)
        let primaryWriteError: unknown
        let cleanupWriteError: unknown
        const write: typeof sharedWrite = async (frame) => {
            try {
                await sharedWrite(frame)
            } catch (error) {
                if ('kind' in frame && frame.kind === 'error') primaryWriteError = error
                else cleanupWriteError = error
                throw error
            }
        }
        const broker = new ToolBroker(write)
        const inputError = new Error('injected input failure')
        const queueError = new Error('injected execution failure')
        let releaseRun!: () => void
        const gate = new Promise<void>((resolve) => { releaseRun = resolve })
        let signal: AbortSignal | undefined
        let toolError: Error | undefined
        let handled = 0
        let handlerFinished = false
        const bridge: Pick<PiBridge, 'handle'> = { async handle(_operation, _params, requestSignal) {
            handled++
            signal = requestSignal
            const tool = broker.request('read', { path: 'file' }, ref, ref.cwd).catch((error: Error) => { toolError = error })
            await gate
            if (exit === 'queue failure') {
                handlerFinished = true
                throw queueError
            }
            await tool
            handlerFinished = true
            return { ok: true, status: 200, body: {} }
        } }
        let readerFinished = false
        const reading = readLines(bridge, broker, input, write).then(
            () => { readerFinished = true; return { error: undefined } },
            (error: unknown) => { readerFinished = true; return { error } },
        )
        try {
            input.write(JSON.stringify({ type: 'request', id: 'running', operation: 'chat.history', params: ref }) + '\n')
            await waitFor(() => signal !== undefined && broker.pendingCount === 1)
            input.write(JSON.stringify({ type: 'request', id: 'queued', operation: 'chat.history', params: ref }) + '\n')
            await delay(0)
            if (exit === 'error frame failure') input.write('not json\n')
            else if (exit === 'input failure') input.destroy(inputError)
            else if (exit === 'queue failure') releaseRun()
            else input.end()

            await waitFor(() => broker.pendingCount === 0 && (exit === 'queue failure' ? readerFinished : signal?.aborted === true))
            assert.equal(toolError?.message, 'tool_broker_shutdown')
            assert.throws(() => broker.request('read', { path: 'file' }, ref, ref.cwd), /tool_broker_shutdown/)
            if (exit !== 'queue failure') {
                assert.equal(handlerFinished, false)
                assert.equal(readerFinished, false, 'readLines must wait for the running handler to settle')
            }
            releaseRun()
            const result = await reading
            assert.equal(handlerFinished, true)
            assert.equal(handled, 1, 'a queued request must not start during cleanup')
            assert.equal(input.listenerCount('data'), 0)
            if (exit === 'error frame failure') {
                assert.ok(primaryWriteError instanceof Error)
                assert.equal(primaryWriteError.message, 'output_unavailable')
                assert.ok(cleanupWriteError instanceof Error)
                assert.equal(cleanupWriteError.message, 'output_closed')
                assert.equal(result.error, primaryWriteError)
            } else if (exit === 'input failure') {
                assert.ok(cleanupWriteError instanceof Error)
                assert.equal(result.error, inputError)
            } else if (exit === 'queue failure') {
                assert.equal(result.error, queueError)
            } else {
                assert.equal(result.error, undefined)
                assert.deepEqual(written.filter((frame) => frame.kind === 'result').map(({ id, status }) => ({ id, status })), [
                    { id: 'running', status: 499 },
                    { id: 'queued', status: 499 },
                ])
            }
        } finally {
            input.end()
            broker.shutdown()
            releaseRun()
            await reading
            input.destroy()
            output.destroy()
        }
    })
}

test('chat events carry monotonic event ids that history reads do not advance', async (t) => {
    const { history, events, prompt, runtimes , view} = await liveBridge(t)
    const sdk = runtimes[0]
    assert.equal((await history()).eventId, 0)
    await prompt()
    sdk.partial('first')
    await waitFor(() => events().length > 0)
    assert.equal(events().at(-1)?.eventId, 1)
    assert.equal(events().at(-1)?.prevEventId, 0)
    // HTTP 读取不得推进事件编号。
    assert.equal((await history()).eventId, 1)
    sdk.partial('second')
    await waitFor(() => events().at(-1)?.eventId === 2)
    assert.equal(events().at(-1)?.prevEventId, 1)
    sdk.finish('final')
    await waitFor(() => events().at(-1)?.status === 'idle')
    assert.equal(events().at(-1)?.eventId, 3)
    assert.equal(events().at(-1)?.prevEventId, 2)
})

test('a repaired history snapshot keeps the streaming message id used by deltas', async (t) => {
    const { history, events, prompt, runtimes } = await liveBridge(t)
    await prompt()
    const sdk = runtimes[0]
    sdk.partial('first')
    await waitFor(() => events().length > 0)
    const firstEvent = events().at(-1)!
    const streamingId = firstEvent.messages.at(-1)!.id
    // 内容在下一帧之前继续增长：订阅者此时用 chat.history 修复。
    sdk.partial('second')
    const repaired = await history()
    // 历史窗口必须仍持有上一帧流式消息的 id，否则下一帧的 baseMessageId 永远
    // 找不到，订阅者会在每个聊天事件后重复拉取历史。
    assert.ok(repaired.messages.some((message) => message.id === streamingId),
        'history snapshot must keep the streaming message id stable')
    sdk.partial('third')
    await waitFor(() => events().length > 1)
    const next = events().at(-1)!
    assert.ok(next.baseMessageId, 'delta must carry a base message id')
    assert.ok(repaired.messages.some((message) => message.id === next.baseMessageId),
        'the repaired snapshot must contain the next delta base')
})

test('chat history returns only messages after the anchor', async (t) => {
    const { bridge, runtimes, history , view} = await liveBridge(t)
    const sdk = runtimes[0]
    await history()
    sdk.emit('message_end', { role: 'user', content: 'one', timestamp: 1 })
    sdk.emit('message_end', { role: 'assistant', content: [{ type: 'text', text: 'two' }], timestamp: 2 })
    sdk.emit('message_end', { role: 'user', content: 'three', timestamp: 3 })
    const full = await history()
    assert.equal(full.messages.length, 3)
    const anchor = full.messages[1].id
    const delta = await bridge.handle('chat.history', { ...ref, afterMessageId: anchor })
    assert.equal(delta.ok, true)
    const body = delta.body as { anchorFound: boolean; truncated: boolean; messages: PiChatMessage[] }
    assert.equal(body.anchorFound, true)
    assert.equal(body.truncated, false)
    assert.deepEqual(body.messages.map((message) => message.text), ['three'])
    const missing = await bridge.handle('chat.history', { ...ref, afterMessageId: 'pim_missing' })
    const missingBody = missing.body as { anchorFound: boolean; truncated: boolean; messages: PiChatMessage[] }
    assert.equal(missingBody.anchorFound, false)
    assert.equal(missingBody.messages.length, 3)
    const invalid = await bridge.handle('chat.history', { ...ref, afterMessageId: 'bad id' })
    assert.equal(invalid.status, 400)
})

test('chat events send a one-time baseline catch-up and then deltas', async (t) => {
    const { bridge, runtimes, events, history, view, prompt } = await liveBridge(t)
    await prompt()
    const sdk = runtimes[0]
    sdk.finish('two')
    await waitFor(() => view().at(-1)?.text === 'two')
    const full = await history()
    assert.equal(full.messages.length, 2)
    await bridge.handle('chat.unsubscribe', { subscriptionId: 'live' })
    const before = events().length
    await bridge.handle('chat.subscribe', {
        subscriptionId: 'live',
        baselineSessionId: ref.sessionId,
        baselineCwd: ref.cwd,
        baselineMessageId: full.messages[0].id,
    })
    await prompt()
    await delay(150)
    await waitFor(() => events().length > before)
    const catchUp = events()[before]!
    assert.equal(catchUp.type, 'chat.delta')
    assert.equal(catchUp.baseMessageId, full.messages[0].id)
    assert.deepEqual(catchUp.messages.map((message) => message.text), ['hello', 'two', 'hello'])
    sdk.finish('three')
    await waitFor(() => view().at(-1)?.text === 'three')
    const delta = events().at(-1)!
    assert.equal(delta.type, 'chat.delta')
    assert.equal(delta.baseMessageId, catchUp.messages.at(-1)!.id)
    assert.deepEqual(delta.messages.map((message) => message.text), ['three'])
})

test('status index is not resent when its content is unchanged', async (t) => {
    const { bridge, frames, prompt } = await liveBridge(t)
    const statusFrames = () => frames.filter((frame) => frame.kind === 'event' && frame.event === 'pi-session-status-index')
    await prompt()
    await waitFor(() => statusFrames().length > 0)
    await delay(20)
    const baseline = statusFrames().length
    // session.get 会标记状态为脏，但会话状态集合没有变化。
    for (let index = 0; index < 5; index += 1) {
        assert.equal((await bridge.handle('session.get', ref)).ok, true)
        await new Promise((resolve) => setImmediate(resolve))
    }
    await delay(20)
    assert.equal(statusFrames().length, baseline, 'unchanged status index must not be resent')
})

test('a new subscription forces one status index even when content is unchanged', async (t) => {
    const { bridge, frames, prompt } = await liveBridge(t)
    const statusFrames = () => frames.filter((frame) => frame.kind === 'event' && frame.event === 'pi-session-status-index')
    await prompt()
    await waitFor(() => statusFrames().length > 0)
    await delay(20)
    const baseline = statusFrames().length
    await bridge.handle('chat.subscribe', { subscriptionId: 'second' })
    await waitFor(() => statusFrames().length > baseline)
})

test('session status index includes active title and activity time', async (t) => {
    const { frames, prompt } = await liveBridge(t)
    await prompt()
    await waitFor(() => frames.some((frame) => frame.kind === 'event' && frame.event === 'pi-session-status-index'))
    const status = frames
        .filter((frame) => frame.kind === 'event' && frame.event === 'pi-session-status-index')
        .at(-1) as { body: { refs: Array<{ sessionId: string; cwd: string; title?: string; modifiedAt?: string; createdAt?: string }> } }
    const sessionRef = status.body.refs.find((item) => item.sessionId === ref.sessionId && item.cwd === ref.cwd)
    assert.ok(sessionRef, 'active session missing from status index')
    assert.ok(sessionRef.title, 'active session title missing')
    assert.ok(sessionRef.modifiedAt, 'active session modifiedAt missing')
    assert.ok(sessionRef.createdAt, 'active session createdAt missing')
    assert.ok(Number.isFinite(Date.parse(sessionRef.modifiedAt!)))
})

// scanCatalog 建立一个记录目录扫描次数的 bridge。SDK 的 list/listAll 会逐个解析
// 会话文件，测试只需观察调用次数，不需要真实文件。
async function scanCatalog(t: TestContext) {
    const catalog = new SidecarSessionCatalog()
    const counts = { list: 0, listAll: 0 }
    let failNextList = false
    const manager = { getSessionId: () => ref.sessionId, getCwd: () => ref.cwd, getSessionFile: () => undefined }
    catalog.setSessionManager({
        create: () => manager,
        open: () => manager,
        list: async () => {
            counts.list += 1
            if (failNextList) { failNextList = false; throw new Error('scan failed') }
            return []
        },
        listAll: async () => { counts.listAll += 1; return [] },
    } as never)
    catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {} }, dispose: async () => {} }))
    catalog.setChatRuntimeFactory(async () => ({ session: new FakeSDKSession(), dispose: async () => {} }))
    const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true, async () => {})
    t.after(async () => {
        await bridge.dispose()
        await catalog.disposeAll()
    })
    return { bridge, counts, failList: () => { failNextList = true } }
}

test('chat operations do not rescan the session directory', async (t) => {
    const { bridge, counts } = await scanCatalog(t)
    assert.equal((await bridge.handle('session.create', ref)).ok, true)
    assert.equal((await bridge.handle('chat.history', ref)).ok, true)
    assert.equal((await bridge.handle('chat.history', ref)).ok, true)
    assert.equal(counts.list, 0, 'chat history must not scan the session directory')
    assert.equal(counts.listAll, 0, 'chat history must not scan all session directories')
    // session.get 仍返回持久化元数据，因此保留一次目录扫描。
    assert.equal((await bridge.handle('session.get', ref)).ok, true)
    assert.equal(counts.list, 1, 'session.get must keep discovering persisted metadata')
})

test('session metadata scans are shared within the cache window', async (t) => {
    const { bridge, counts } = await scanCatalog(t)
    assert.equal((await bridge.handle('session.create', ref)).ok, true)
    assert.equal((await bridge.handle('session.get', ref)).ok, true)
    assert.equal((await bridge.handle('session.get', ref)).ok, true)
    assert.equal(counts.list, 1, 'concurrent metadata reads must share one scan')
    // 任何改变目录内容的操作都必须让缓存失效。
    assert.equal((await bridge.handle('session.close', ref)).ok, true)
    assert.equal((await bridge.handle('session.create', ref)).ok, true)
    assert.equal((await bridge.handle('session.get', ref)).ok, true)
    assert.equal(counts.list, 2, 'session writes must invalidate the scan cache')
})

test('a failed metadata scan is not cached', async (t) => {
    const { bridge, counts, failList } = await scanCatalog(t)
    assert.equal((await bridge.handle('session.create', ref)).ok, true)
    failList()
    // 元数据发现失败时活跃 runtime 仍可用。
    assert.equal((await bridge.handle('session.get', ref)).ok, true)
    assert.equal(counts.list, 1)
    assert.equal((await bridge.handle('session.get', ref)).ok, true)
    assert.equal(counts.list, 2, 'a failed scan must be retried on the next call')
})

test('streaming text updates do not resend the session status index', async (t) => {
    const { frames, prompt, runtimes } = await liveBridge(t)
    const statusFrames = () => frames.filter((frame) => frame.kind === 'event' && frame.event === 'pi-session-status-index')
    await prompt()
    await waitFor(() => statusFrames().length > 0)
    await delay(20)
    const baseline = statusFrames().length
    // 流式正文更新只改变聊天事件，不应改变目录索引的活动时间。
    for (const text of ['a', 'ab', 'abc']) {
        runtimes[0].partial(text)
        await delay(5)
    }
    // 等待聊天增量的节流窗口与索引写入完成。
    await delay(250)
    assert.equal(statusFrames().length, baseline, 'streaming updates must not resend the status index')
    // 消息结束后活动时间变化，索引必须更新。
    runtimes[0].finish('done')
    await waitFor(() => statusFrames().length > baseline)
})
