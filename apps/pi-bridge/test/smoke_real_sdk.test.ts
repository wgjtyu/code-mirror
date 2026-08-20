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
  const next = () => new Promise<string>((resolve, reject) => {
    if (pending.length > 0) {
      resolve(pending.shift()!)
    } else if (exited) {
      reject(new Error('child already exited'))
    } else {
      waiters.push({ resolve, reject })
    }
  })
  return { rl, next }
}

function waitForExit(child: import('node:child_process').ChildProcess, timeout = 10000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeout)
    child.on('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

function failAfter(ms: number) {
  return new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
}

test('real SDK bridge: ready handshake under PI_OFFLINE (v6)', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    const line = await Promise.race([next(), failAfter(15000)])
    const frame = JSON.parse(line)
    assert.equal(frame.kind, 'ready')
    assert.equal(frame.sdkVersion, '0.84.1')
    assert.equal(frame.protocolVersion, 'pi-bridge.v6')
    assert.equal(frame.capabilities.health, true)
    assert.equal(frame.capabilities.chat, true)
    assert.equal(frame.capabilities.modelCatalog, true)
    assert.equal(frame.capabilities.modelSelection, true)
    assert.equal(frame.capabilities.readOnlyTools, true)
    assert.equal(frame.capabilities.projects, true)
    assert.equal(frame.capabilities.sessionCatalog, true)
  } finally {
    child.kill()
    await waitForExit(child)
  }
})

test('real SDK bridge: capabilities and health queries via operation/params', async () => {
  const child = startRealBridge()
  try {
    const { next } = readLines(child)
    await Promise.race([next(), failAfter(15000)]) // ready
    child.stdin.write(JSON.stringify({ type: 'request', id: 'cap', operation: 'diagnostics.capabilities' }) + '\n')
    const cap = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(cap.kind, 'result')
    assert.equal(cap.ok, true)
    assert.equal(cap.status, 200)
    assert.equal(cap.body.sdkVersion, '0.84.1')
    assert.equal(cap.body.projects, true)

    child.stdin.write(JSON.stringify({ type: 'request', id: 'health', operation: 'diagnostics.health' }) + '\n')
    const health = JSON.parse(await Promise.race([next(), failAfter(10000)]))
    assert.equal(health.ok, true)
    assert.equal(health.body.status, 'ok')
  } finally {
    child.kill()
    await waitForExit(child)
  }
})

test('real SDK bridge: PI_OFFLINE honored (v2)', async () => {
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
