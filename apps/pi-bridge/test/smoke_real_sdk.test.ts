import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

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

function startRealBridge() {
  return spawn(process.execPath, [distMain], {
    env: scrubProviderEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

// readLines returns a single shared line iterator and a resolver so multiple
// consumers read sequentially from one buffered interface without losing lines.
// If the child exits before satisfying a pending read, the promise rejects.
function readLines(child) {
  const rl = createInterface({ input: child.stdout, terminal: false, crlfDelay: Infinity })
  let pending = []
  let waiters = []
  let exited = false
  rl.on('line', (line) => {
    if (waiters.length > 0) {
      waiters.shift().resolve(line)
    } else {
      pending.push(line)
    }
  })
  child.on('exit', (code) => {
    exited = true
    const err = new Error('child exited (code ' + (code ?? 'null') + ') before line read')
    for (const w of waiters) w.reject(err)
    waiters = []
    rl.close()
  })
  const next = () => new Promise((resolve, reject) => {
    if (pending.length > 0) {
      resolve(pending.shift())
    } else if (exited) {
      reject(new Error('child already exited'))
    } else {
      waiters.push({ resolve, reject })
    }
  })
  return { rl, next }
}

function waitForExit(child, timeout = 10000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeout)
    child.on('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

test('real SDK bridge: ready handshake under PI_OFFLINE', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    const line = await Promise.race([next(), failAfter(15000)])
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'ready')
    assert.equal(frame.sdkVersion, '0.84.1')
    assert.equal(frame.protocolVersion, 'pi-bridge.v1')
    assert.equal(frame.capabilities.health, true)
    assert.equal(frame.capabilities.chat, false)
  } finally {
    child.kill()
    await waitForExit(child)
  }
})

test('real SDK bridge: capabilities and health queries', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready
    child.stdin.write(JSON.stringify({ type: 'request', id: 'cap', method: 'GET', path: '/cm/backend-capabilities' }) + '\n')
    const cap = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(cap.kind, 'result')
    assert.equal(cap.ok, true)
    assert.equal(cap.status, 200)
    assert.equal(cap.body.sdkVersion, '0.84.1')

    child.stdin.write(JSON.stringify({ type: 'request', id: 'health', method: 'GET', path: '/global/health' }) + '\n')
    const health = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(health.ok, true)
    assert.equal(health.body.status, 'ok')
  } finally {
    child.kill()
    await waitForExit(child)
  }
})

test('real SDK bridge: PI_OFFLINE honored', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready confirms SDK loaded offline
    assert.equal(child.exitCode, null)
  } finally {
    child.kill()
    await waitForExit(child)
  }
})

function failAfter(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
}
