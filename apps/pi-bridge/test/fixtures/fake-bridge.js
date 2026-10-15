const EXPECTED_SDK_VERSION = '0.84.1'
const PROTOCOL_VERSION = 'pi-bridge.v10'
const MAX_LINE_BYTES = (8 << 20) + (64 << 10)

const capabilities = {
  health: true,
  chat: true,
  events: true,
  direct: false,
  modelCatalog: true,
  modelSelection: true,
  modelInvocation: false,
  readOnlyTools: true,
  workspaceMutationTools: true,
  toolApprovals: true,
  projects: true,
  sessionCatalog: true,
  sessionCreate: true,
  sessionClose: true,
  multiProject: true,
  sdkPackage: '@earendil-works/pi-coding-agent',
  sdkVersion: EXPECTED_SDK_VERSION,
  protocolVersion: PROTOCOL_VERSION,
}

const models = [{
  providerId: 'local', providerName: 'Local', modelId: 'model-1', name: 'Model One',
  contextWindow: 32000, maxOutputTokens: 4096, reasoning: false,
}]
const selectedModels = new Map()

// handle dispatches an operation. session.create honors an optional
// __delayMs param (test hook) so a cancel can arrive mid-construction.
function handle(operation, params) {
  if (operation === 'diagnostics.capabilities') {
    return { status: 200, ok: true, body: capabilities }
  }
  if (operation === 'diagnostics.health') {
    return { status: 200, ok: true, body: { status: 'ok', sdkVersion: EXPECTED_SDK_VERSION, protocolVersion: PROTOCOL_VERSION } }
  }
  if (operation === 'project.list') {
    const roots = (params && params.roots) || []
    const projects = roots.map((cwd) => ({ cwd }))
    return { status: 200, ok: true, body: { projects } }
  }
  if (operation === 'session.list') {
    return { status: 200, ok: true, body: { sessions: [] } }
  }
  if (operation === 'session.create') {
    if (!params || !params.cwd) {
      return { status: 400, ok: false, body: { error: 'cwd is required' } }
    }
    const nativeId = 'pi_' + Buffer.from(params.cwd).toString('base64url').slice(0, 16)
    return { status: 200, ok: true, body: { session: { nativeId, cwd: params.cwd, title: '', messageCount: 0, createdAt: new Date().toISOString(), modifiedAt: new Date().toISOString(), persisted: false, active: true } } }
  }
  if (operation === 'session.get') {
    if (!params || !params.sessionId) {
      return { status: 400, ok: false, body: { error: 'sessionId is required' } }
    }
    return { status: 200, ok: true, body: { session: { nativeId: params.sessionId, cwd: params.cwd || '', title: '', messageCount: 0, createdAt: new Date().toISOString(), modifiedAt: new Date().toISOString(), persisted: true, active: false } } }
  }
  if (operation === 'session.close') {
    if (!params || !params.sessionId) {
      return { status: 400, ok: false, body: { error: 'sessionId is required' } }
    }
    return { status: 200, ok: true, body: { ok: true, sessionId: params.sessionId } }
  }
  if (operation === 'model.list') {
    if (!params || !params.cwd || !params.sessionId) {
      return { status: 400, ok: false, body: { error: 'cwd and sessionId are required' } }
    }
    const current = selectedModels.get(`${params.cwd}\0${params.sessionId}`) || null
    return { status: 200, ok: true, body: { models, current } }
  }
  if (operation === 'model.set') {
    if (!params || !params.cwd || !params.sessionId || !params.providerId || !params.modelId) {
      return { status: 400, ok: false, body: { error: 'cwd, sessionId, providerId, and modelId are required' } }
    }
    const model = models.find((candidate) => candidate.providerId === params.providerId && candidate.modelId === params.modelId)
    if (!model) {
      return { status: 409, ok: false, body: { error: 'model_unavailable' } }
    }
    const selected = { providerId: model.providerId, modelId: model.modelId }
    selectedModels.set(`${params.cwd}\0${params.sessionId}`, selected)
    return { status: 200, ok: true, body: { model: selected } }
  }
  if (operation === 'chat.subscribe') {
    return { status: 200, ok: true, body: { subscribed: true } }
  }
  if (operation === 'limits.set') {
    return { status: 200, ok: true, body: { maxConcurrent: params.maxConcurrent, maxQueued: params.maxQueued } }
  }
  if (operation === 'chat.unsubscribe') {
    return { status: 200, ok: true, body: { unsubscribed: true } }
  }
  return { status: 501, ok: false, body: { error: 'unsupported operation', operation } }
}

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n')
}

function asRecord(value) {
  return (value && typeof value === 'object') ? value : undefined
}

function isRequestFrame(value) {
  const r = asRecord(value)
  return !!(r && r.type === 'request' && typeof r.id === 'string')
}

function isCancelFrame(value) {
  const r = asRecord(value)
  return !!(r && r.type === 'cancel' && typeof r.id === 'string')
}

const controllers = new Map()
// Mirror the real bridge's read loop: serialize requests on a promise chain with
// a per-request AbortController, process cancels immediately, and expose the
// settled queue length via globalThis for deterministic tests. Set before the
// ready frame so tests can observe it as soon as the handshake completes.
globalThis.__bridge = { controllers, pending: () => controllers.size }
process.stdout.write(JSON.stringify({
  kind: 'ready',
  version: process.version,
  sdkVersion: EXPECTED_SDK_VERSION,
  capabilities,
  protocolVersion: PROTOCOL_VERSION,
}) + '\n')

const readline = await import('node:readline')
const rl = readline.createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity })
let queue = Promise.resolve()

for await (const line of rl) {
  if (line.length === 0) continue
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    writeFrame({ kind: 'error', error: 'line too long' })
    continue
  }
  let parsed
  try {
    parsed = JSON.parse(line)
  } catch {
    writeFrame({ kind: 'error', id: undefined, error: 'malformed request' })
    continue
  }
  if (isCancelFrame(parsed)) {
    const ctl = controllers.get(parsed.id)
    if (ctl) {
      ctl.abort()
    }
    continue
  }
  if (!isRequestFrame(parsed) || typeof parsed.operation !== 'string' || parsed.operation === '') {
    writeFrame({ kind: 'error', id: asRecord(parsed) && asRecord(parsed).id, error: 'malformed request' })
    continue
  }
  if (controllers.has(parsed.id)) {
    writeFrame({ kind: 'error', id: parsed.id, error: 'duplicate request id' })
    continue
  }
  const controller = new AbortController()
  controllers.set(parsed.id, controller)
  const id = parsed.id
  const op = parsed.operation
  const params = parsed.params || {}
  queue = queue.then(async () => {
    try {
      // Keep the controller registered until past the abort check so a cancel
      // arriving mid-delay can still find and abort it.
      if (controller.signal.aborted) {
        writeFrame({ kind: 'result', id, ok: false, status: 499, body: { error: 'canceled' } })
        return
      }
      // Test hook: delay session.create so a cancel can arrival mid-flight.
      if (op === 'session.create' && params && params.__delayMs) {
        await new Promise((resolve) => setTimeout(resolve, params.__delayMs))
      }
      if (controller.signal.aborted) {
        writeFrame({ kind: 'result', id, ok: false, status: 499, body: { error: 'canceled' } })
        return
      }
      const { status, body, ok } = handle(op, params)
      writeFrame({ kind: 'result', id, ok, status, body })
    } finally {
      if (controllers.get(id) === controller) {
        controllers.delete(id)
      }
    }
  })
}
controllers.forEach((ctl) => ctl.abort())
controllers.clear()
await queue
