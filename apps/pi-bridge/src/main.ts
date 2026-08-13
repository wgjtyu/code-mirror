import { createInterface } from 'node:readline'
import { stdin, stdout, stderr } from 'node:process'

export const SIDE_PROTOCOL_VERSION = 'pi-bridge.v1'
export const EXPECTED_SDK_VERSION = '0.84.1'
export const EXPECTED_SDK_PACKAGE = '@earendil-works/pi-coding-agent'
export const MAX_LINE_BYTES = 1 << 20

export interface SidecarCapabilities {
  health: boolean
  chat: boolean
  events: boolean
  direct: boolean
  sdkPackage: string
  sdkVersion: string
  protocolVersion: string
}

export type Frame =
  | { kind: 'ready'; version: string; sdkVersion: string; capabilities: SidecarCapabilities; protocolVersion: string }
  | { kind: 'result'; id: string; ok: boolean; status: number; body?: unknown; error?: string }
  | { kind: 'event'; event: string; body?: unknown }
  | { kind: 'error'; id?: string; error: string }

export class PiBridge {
  private readonly caps: SidecarCapabilities

  constructor(sdkVersion: string, sdkPackage: string) {
    this.caps = {
      health: true,
      chat: false,
      events: false,
      direct: false,
      sdkPackage,
      sdkVersion,
      protocolVersion: SIDE_PROTOCOL_VERSION,
    }
  }

  get capabilities(): SidecarCapabilities {
    return this.caps
  }

  handle(method: string, path: string): { status: number; body: unknown; ok: boolean } {
    if (method === 'GET' && path === '/cm/backend-capabilities') {
      return { status: 200, ok: true, body: this.caps }
    }
    if (method === 'GET' && path === '/global/health') {
      return { status: 200, ok: true, body: { status: 'ok', sdkVersion: this.caps.sdkVersion, protocolVersion: this.caps.protocolVersion } }
    }
    return { status: 501, ok: false, body: { error: 'unsupported request', path } }
  }
}

function fatal(message: string): never {
  stderr.write(`sidecar fatal: ${message}\n`)
  process.exit(1)
}

async function verifySdk(): Promise<{ version: string; pkg: string }> {
  let mod: unknown
  try {
    mod = await import(EXPECTED_SDK_PACKAGE)
  } catch (err) {
    fatal(`failed to import SDK: ${(err as Error).message}`)
  }
  const required = ['createAgentSession', 'createAgentSessionRuntime', 'ModelRuntime', 'SessionManager']
  for (const name of required) {
    const value = (mod as Record<string, unknown>)[name]
    if (typeof value !== 'function') {
      fatal(`SDK export missing or not a function: ${name}`)
    }
  }
  const rawVersion = (mod as Record<string, unknown>).VERSION
  if (typeof rawVersion !== 'string') {
    fatal('SDK VERSION is not a string')
  }
  const version: string = rawVersion
  if (version !== EXPECTED_SDK_VERSION) {
    fatal(`SDK version mismatch: expected ${EXPECTED_SDK_VERSION}, got ${version}`)
  }
  return { version, pkg: EXPECTED_SDK_PACKAGE }
}

function writeFrame(frame: Frame): void {
  stdout.write(JSON.stringify(frame) + '\n')
}

function parseLine(line: string, bridge: PiBridge): void {
  let req: unknown
  try {
    req = JSON.parse(line)
  } catch {
    writeFrame({ kind: 'error', id: undefined, error: 'malformed request' })
    return
  }
  if (typeof req !== 'object' || req === null) {
    writeFrame({ kind: 'error', error: 'malformed request' })
    return
  }
  const record = req as Record<string, unknown>
  if (record.type !== 'request' || typeof record.id !== 'string') {
    writeFrame({ kind: 'error', id: record.id as string | undefined, error: 'malformed request' })
    return
  }
  if (typeof record.method !== 'string' || typeof record.path !== 'string') {
    writeFrame({ kind: 'error', id: record.id as string, error: 'malformed request' })
    return
  }
  const { status, body, ok } = bridge.handle(record.method as string, record.path as string)
  writeFrame({ kind: 'result', id: record.id as string, ok, status, body })
}

async function readLines(bridge: PiBridge): Promise<void> {
  const rl = createInterface({ input: stdin, terminal: false, crlfDelay: Infinity })
  for await (const line of rl) {
    if (line.length === 0) continue
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      writeFrame({ kind: 'error', error: 'line too long' })
      continue
    }
    parseLine(line, bridge)
  }
}

async function main(): Promise<void> {
  const { version, pkg } = await verifySdk()
  const bridge = new PiBridge(version, pkg)

  writeFrame({
    kind: 'ready',
    version: process.version,
    sdkVersion: version,
    capabilities: bridge.capabilities,
    protocolVersion: SIDE_PROTOCOL_VERSION,
  })

  await readLines(bridge)
}

main().catch((err) => {
  stderr.write(`sidecar error: ${(err as Error).message}\n`)
  process.exit(1)
})
