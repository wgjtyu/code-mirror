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

test('fixture bridge emits ready frame with correct version and capabilities', async () => {
  const bridge = await startBridge()
  try {
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'ready')
    assert.equal(frame.sdkVersion, '0.84.1')
    assert.equal(frame.protocolVersion, 'pi-bridge.v1')
    assert.equal(frame.capabilities.health, true)
    assert.equal(frame.capabilities.chat, false)
    assert.equal(frame.capabilities.events, false)
    assert.equal(frame.capabilities.direct, false)
    assert.equal(frame.capabilities.sdkPackage, '@earendil-works/pi-coding-agent')
    assert.equal(frame.capabilities.sdkVersion, '0.84.1')
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge answers capabilities.get via request/response', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    const { child } = bridge
    child.stdin.write(JSON.stringify({ type: 'request', id: 'req-1', method: 'GET', path: '/cm/backend-capabilities' }) + '\n')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'result')
    assert.equal(frame.id, 'req-1')
    assert.equal(frame.ok, true)
    assert.equal(frame.status, 200)
    assert.equal(frame.body.chat, false)
    assert.equal(frame.body.health, true)
  } finally {
    await bridge.stop()
  }
})

test('fixture bridge answers health.get via request/response', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    const { child } = bridge
    child.stdin.write(JSON.stringify({ type: 'request', id: 'req-2', method: 'GET', path: '/global/health' }) + '\n')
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

test('fixture bridge returns 501 for unsupported request', async () => {
  const bridge = await startBridge()
  try {
    await bridge.readLine()
    const { child } = bridge
    child.stdin.write(JSON.stringify({ type: 'request', id: 'req-3', method: 'GET', path: '/session' }) + '\n')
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
    const { child } = bridge
    child.stdin.write('not json\n')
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
    const { child } = bridge
    child.stdin.write('\n\n')
    child.stdin.write(JSON.stringify({ type: 'request', id: 'req-4', method: 'GET', path: '/global/health' }) + '\n')
    const line = await bridge.readLine()
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'result')
    assert.equal(frame.id, 'req-4')
  } finally {
    await bridge.stop()
  }
})
