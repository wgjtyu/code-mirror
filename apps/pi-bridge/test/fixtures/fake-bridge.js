const EXPECTED_SDK_VERSION = '0.84.1'
const PROTOCOL_VERSION = 'pi-bridge.v1'

const capabilities = {
  health: true,
  chat: false,
  events: false,
  direct: false,
  sdkPackage: '@earendil-works/pi-coding-agent',
  sdkVersion: EXPECTED_SDK_VERSION,
  protocolVersion: PROTOCOL_VERSION,
}

function handle(method, path) {
  if (method === 'GET' && path === '/cm/backend-capabilities') {
    return { status: 200, ok: true, body: capabilities }
  }
  if (method === 'GET' && path === '/global/health') {
    return { status: 200, ok: true, body: { status: 'ok', sdkVersion: EXPECTED_SDK_VERSION, protocolVersion: PROTOCOL_VERSION } }
  }
  return { status: 501, ok: false, body: { error: 'unsupported request', path } }
}

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n')
}

process.stdout.write(JSON.stringify({
  kind: 'ready',
  version: process.version,
  sdkVersion: EXPECTED_SDK_VERSION,
  capabilities,
  protocolVersion: PROTOCOL_VERSION,
}) + '\n')

const readline = await import('node:readline')
const rl = readline.createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity })
for await (const line of rl) {
  if (line.length === 0) continue
  if (Buffer.byteLength(line, 'utf8') > (1 << 20)) {
    writeFrame({ kind: 'error', error: 'line too long' })
    continue
  }
  let req
  try {
    req = JSON.parse(line)
  } catch {
    writeFrame({ kind: 'error', id: undefined, error: 'malformed request' })
    continue
  }
  if (!req || typeof req !== 'object' || req.type !== 'request' || typeof req.id !== 'string' || typeof req.method !== 'string' || typeof req.path !== 'string') {
    writeFrame({ kind: 'error', id: req?.id, error: 'malformed request' })
    continue
  }
  const { status, body, ok } = handle(req.method, req.path)
  writeFrame({ kind: 'result', id: req.id, ok, status, body })
}
