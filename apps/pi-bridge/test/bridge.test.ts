import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixtureDir = join(__dirname, 'fixtures')

interface Bridge {
  child: import('node:child_process').ChildProcess
  readLine: () => Promise<string>
  stop: () => Promise<void>
}

async function startBridge(): Promise<Bridge> {
  const child = spawn(process.execPath, [join(fixtureDir, 'fake-bridge.js')], { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: child.stdout, terminal: false, crlfDelay: Infinity })
  const lineIter = rl[Symbol.asyncIterator]()
  async function readLine(): Promise<string> {
    const next = await lineIter.next()
    if (next.done || typeof next.value !== 'string') {
      throw new Error('bridge closed before line')
    }
    return next.value
  }
  async function stop(): Promise<void> {
    child.kill()
    await once(child, 'exit')
  }
  return { child, readLine, stop }
}

function writeReq(child: import('node:child_process').ChildProcess, id: string, operation: string, params?: Record<string, unknown>) {
  child.stdin.write(JSON.stringify({ type: 'request', id, operation, params }) + '\n')
}

test('fixture bridge emits exact ready frame with v9 tool capabilities', async () => {
  const bridge = await startBridge()
  try {
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'ready')
    assert.equal(frame.sdkVersion, '0.84.1')
    assert.equal(frame.protocolVersion, 'pi-bridge.v10')
    assert.equal(frame.capabilities.health, true)
    assert.equal(frame.capabilities.chat, true)
    assert.equal(frame.capabilities.events, true)
    assert.equal(frame.capabilities.direct, false)
    assert.equal(frame.capabilities.modelCatalog, true)
    assert.equal(frame.capabilities.modelSelection, true)
    assert.equal(frame.capabilities.modelInvocation, false)
    assert.equal(frame.capabilities.readOnlyTools, true)
    assert.equal(frame.capabilities.workspaceMutationTools, true)
    assert.equal(frame.capabilities.toolApprovals, true)
    assert.equal(frame.capabilities.projects, true)
    assert.equal(frame.capabilities.sessionCatalog, true)
    assert.equal(frame.capabilities.sessionCreate, true)
    assert.equal(frame.capabilities.sessionClose, true)
    assert.equal(frame.capabilities.multiProject, true)
    assert.equal(frame.capabilities.sdkPackage, '@earendil-works/pi-coding-agent')
    assert.deepEqual(Object.keys(frame).sort(), ['capabilities', 'kind', 'protocolVersion', 'sdkVersion', 'version'])
    assert.deepEqual(Object.keys(frame.capabilities).sort(), [
      'chat', 'direct', 'events', 'health', 'modelCatalog', 'modelInvocation', 'modelSelection', 'multiProject',
      'projects', 'protocolVersion', 'readOnlyTools', 'sdkPackage', 'sdkVersion', 'sessionCatalog', 'sessionClose',
      'sessionCreate', 'toolApprovals', 'workspaceMutationTools',
    ])
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge answers diagnostics.capabilities via operation/params', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-1', 'diagnostics.capabilities')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'result')
    assert.equal(frame.id, 'req-1')
    assert.equal(frame.ok, true)
    assert.equal(frame.status, 200)
    assert.equal(frame.body.chat, true)
    assert.equal(frame.body.projects, true)
    assert.equal(frame.body.sessionCatalog, true)
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge answers diagnostics.health via operation/params', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-2', 'diagnostics.health')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'result')
    assert.equal(frame.id, 'req-2')
    assert.equal(frame.ok, true)
    assert.equal(frame.status, 200)
    assert.equal(frame.body.status, 'ok')
    assert.equal(frame.body.sdkVersion, '0.84.1')
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge lists and selects exact models', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    const scope = { cwd: '/work/a', sessionId: 'native-1' }
    writeReq(bridge.child, 'model-list-1', 'model.list', scope)
    let frame = JSON.parse(await bridge.readLine())
    assert.equal(frame.ok, true)
    assert.deepEqual(frame.body.current, null)
    assert.deepEqual(frame.body.models, [{
      providerId: 'local', providerName: 'Local', modelId: 'model-1', name: 'Model One',
      contextWindow: 32000, maxOutputTokens: 4096, reasoning: false,
    }])

    writeReq(bridge.child, 'model-set-1', 'model.set', { ...scope, providerId: 'local', modelId: 'model-1' })
    frame = JSON.parse(await bridge.readLine())
    assert.deepEqual(frame.body, { model: { providerId: 'local', modelId: 'model-1' } })

    writeReq(bridge.child, 'model-list-2', 'model.list', scope)
    frame = JSON.parse(await bridge.readLine())
    assert.deepEqual(frame.body.current, { providerId: 'local', modelId: 'model-1' })

    writeReq(bridge.child, 'model-set-2', 'model.set', { ...scope, providerId: 'local', modelId: 'missing' })
    frame = JSON.parse(await bridge.readLine())
    assert.equal(frame.status, 409)
    assert.equal(frame.body.error, 'model_unavailable')
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge returns 501 for unsupported operation', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-3', 'session.sendMessage')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'result')
    assert.equal(frame.id, 'req-3')
    assert.equal(frame.ok, false)
    assert.equal(frame.status, 501)
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge returns structured error for malformed request', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    bridge.child.stdin.write('not json\n')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'error')
    assert.equal(frame.error, 'malformed request')
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge returns error when operation missing', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    bridge.child.stdin.write(JSON.stringify({ type: 'request', id: 'req-5', method: 'GET', path: '/global/health' }) + '\n')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'error')
    assert.equal(frame.error, 'malformed request')
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge does not crash on empty lines', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    bridge.child.stdin.write('\n\n')
    writeReq(bridge.child, 'req-6', 'diagnostics.health')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'result')
    assert.equal(frame.id, 'req-6')
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge: project.list returns only cwd', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-7', 'project.list', { roots: ['/work/a', '/work/b'] })
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.ok, true)
    assert.equal(frame.status, 200)
    assert.equal(frame.body.projects.length, 2)
    assert.equal(frame.body.projects[0].cwd, '/work/a')
    assert.equal(frame.body.projects[0].id, undefined)
    assert.equal(frame.body.projects[0].deviceId, undefined)
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge: session.create requires cwd', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-8', 'session.create', { projectId: 'x' })
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.ok, false)
    assert.equal(frame.status, 400)
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge: session.create returns nativeId not canonical', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-9', 'session.create', { cwd: '/work/proj' })
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.ok, true)
    assert.equal(frame.status, 200)
    assert.equal(frame.body.session.nativeId.length > 0, true)
    assert.equal(frame.body.session.persisted, false)
    assert.equal(frame.body.session.active, true)
    assert.equal(frame.body.session.path, undefined)
    assert.equal(frame.body.session.allMessagesText, undefined)
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge: session.close idempotent', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-10', 'session.close', { sessionId: 'pi_abc' })
    const line1 = await bridge.readLine()
    const frame1 = JSON.parse(line1)
    assert.equal(frame1.ok, true)
    assert.equal(frame1.body.sessionId, 'pi_abc')
    writeReq(bridge.child, 'req-11', 'session.close', { sessionId: 'pi_abc' })
    const line2 = await bridge.readLine()
    const frame2 = JSON.parse(line2)
    assert.equal(frame2.ok, true)
  } finally {
    await bridge.stop()
  }
})

// Item 1: a cancel frame arriving mid-flight aborts the in-flight request and
// the bridge emits ONE correlated terminal canceled frame (status 499 / code
// "canceled") instead of returning silently, so the reader's cancel
// bookkeeping can settle. The reservation is held until the queued operation
// settles, so a duplicate same-id before settlement is rejected, and other
// in-flight requests are unaffected.
test('fixture bridge: cancel emits terminal 499/canceled frame', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-c', 'session.create', { cwd: '/work/proj', __delayMs: 500 })
    // Let the delayed create register, then cancel it.
    await new Promise((r) => setTimeout(r, 100))
    bridge.child.stdin.write(JSON.stringify({ type: 'cancel', id: 'req-c' }) + '\n')
    // A non-delayed create for a different id is issued after the cancel.
    writeReq(bridge.child, 'req-ok', 'session.create', { cwd: '/work/other' })
    // Read frames until req-ok arrives. The canceled req-c must emit exactly one
    // terminal frame: a result with ok:false, status 499, body.error
    // "canceled".
    const deadline = Date.now() + 3000
    let canceledFrames = 0
    while (Date.now() < deadline) {
      const line = await bridge.readLine()
      const frame = JSON.parse(line)
      if (frame.id === 'req-c') {
        canceledFrames++
        assert.equal(frame.kind, 'result')
        assert.equal(frame.ok, false)
        assert.equal(frame.status, 499)
        assert.equal(frame.body.error, 'canceled')
      }
      if (frame.kind === 'result' && frame.id === 'req-ok') {
        assert.equal(frame.ok, true)
        break
      }
    }
    assert.equal(canceledFrames, 1, 'canceled request must emit exactly one terminal canceled frame')
  } finally {
    await bridge.stop()
  }
})

// Item 1: because the id reservation is held until the queued/running
// operation settles, a duplicate same-id request arriving before settlement
// must be rejected with a correlated "duplicate request id" error rather than
// overwriting the still-reserved controller.
test('fixture bridge: duplicate same-id before settlement rejected', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    // Delayed create keeps the id reserved past the cancel.
    writeReq(bridge.child, 'req-dup', 'session.create', { cwd: '/work/a', __delayMs: 500 })
    await new Promise((r) => setTimeout(r, 100))
    bridge.child.stdin.write(JSON.stringify({ type: 'cancel', id: 'req-dup' }) + '\n')
    // Immediately issue a duplicate for the same id while it is still reserved
    // (canceled but not yet settled).
    writeReq(bridge.child, 'req-dup', 'session.create', { cwd: '/work/b' })
    // The duplicate must be answered with an error frame correlated to req-dup.
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'error')
    assert.equal(frame.id, 'req-dup')
    assert.equal(frame.error, 'duplicate request id')
  } finally {
    await bridge.stop()
  }
})

// Item 1: a normal cancel must not dispose/kill unrelated active sessions.
// Here two distinct creates are in flight; canceling one must leave the other
// to complete normally.
test('fixture bridge: cancel does not affect unrelated active session', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    writeReq(bridge.child, 'req-a', 'session.create', { cwd: '/work/a' })
    // Let req-a register first.
    await new Promise((r) => setTimeout(r, 50))
    writeReq(bridge.child, 'req-b', 'session.create', { cwd: '/work/b' })
    await new Promise((r) => setTimeout(r, 50))
    // Cancel req-a; req-b must still complete with ok:true.
    bridge.child.stdin.write(JSON.stringify({ type: 'cancel', id: 'req-a' }) + '\n')
    const deadline = Date.now() + 3000
    let sawB = false
    while (Date.now() < deadline) {
      const line = await bridge.readLine()
      const frame = JSON.parse(line)
      if (frame.kind === 'result' && frame.id === 'req-b') {
        assert.equal(frame.ok, true)
        assert.equal(frame.status, 200)
        sawB = true
        break
      }
    }
    assert.ok(sawB, 'unrelated session req-b must still complete after canceling req-a')
  } finally {
    await bridge.stop()
  }
})
