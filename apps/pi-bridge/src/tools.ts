import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { BROKER_TOOL_NAMES, CHAT_TOOL_NAMES, DEFAULT_BASH_TIMEOUT_SECONDS, MAX_PENDING_TOOL_REQUESTS, MAX_TOOL_CONTENT_BYTES, MAX_TOOL_FILE_BYTES, MAX_TOOL_NOTE_BYTES, MAX_TOOL_OUTPUT_BYTES, MILLISECONDS_PER_SECOND, MIN_BASH_TIMEOUT_SECONDS, READ_ONLY_TOOL_NAMES, SAFE_BROKER_RESULT_ERROR_CODES } from './constants.js'
import { asRecord, hasExactKeys, hasOnlyKeys } from './util.js'
import { writeFrame } from './frame-writer.js'
import type { BrokerToolInput, BrokerToolName, BrokerToolResult, FixedToolErrorCode, PendingToolRequest, ReadOnlyToolLike, SdkModule, ToolCancelFrame, ToolRequestFrame, ToolRuntimeRef } from './types.js'

export function fixedToolError(code: FixedToolErrorCode, output = ''): Error {
  // 失败结果可以携带已脱敏的工具输出。模型必须同时看到错误码和输出，
  // 否则非零退出、超时等情况只剩一个无法诊断的错误码。
  const detail = output.trim()
  return new Error(detail ? `${code}\n\n${detail}` : code)
}

export class ToolBroker {
  private readonly pending = new Map<string, PendingToolRequest>()
  private closed = false

    constructor(private readonly write: (frame: ToolRequestFrame | ToolCancelFrame) => void | Promise<void> = writeFrame) {}

  get pendingCount(): number {
    return this.pending.size
  }

  request(tool: BrokerToolName, rawInput: Record<string, unknown>, runtime: ToolRuntimeRef, cwd: string, signal?: AbortSignal): Promise<BrokerToolResult> {
    const input = validateBrokerToolInput(tool, rawInput)
    const sessionId = runtime.sessionId
    if (!sessionId || sessionId.includes('\x00') || Buffer.byteLength(sessionId, 'utf8') > 256) throw fixedToolError('tool_broker_unavailable')
    if (this.closed) throw fixedToolError('tool_broker_shutdown')
    if (signal?.aborted) throw fixedToolError('tool_canceled')
    if (this.pending.size >= MAX_PENDING_TOOL_REQUESTS) throw fixedToolError('tool_broker_busy')

    let id: string
    do {
      id = `pitr_${randomBytes(24).toString('base64url')}`
    } while (this.pending.has(id))

    return new Promise<BrokerToolResult>((resolve, reject) => {
      let abortListener: (() => void) | undefined
      const removeAbortListener = () => {
        if (abortListener) signal?.removeEventListener('abort', abortListener)
        abortListener = undefined
      }
      const settle = (fn: () => void) => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        pending.removeAbortListener()
        fn()
      }
      const onAbort = () => settle(() => {
        try {
            void Promise.resolve(this.write({ type: 'tool_cancel', id })).catch(() => undefined)
        } catch {
          // Cancellation still settles locally if the peer has already gone away.
        }
        reject(fixedToolError('tool_canceled'))
      })
      this.pending.set(id, { resolve, reject, removeAbortListener })
      try {
        void Promise.resolve(this.write({ kind: 'tool_request', id, sessionId, cwd, tool, input })).catch(() => {
            settle(() => reject(fixedToolError('tool_broker_unavailable')))
        })
        if (!this.pending.has(id)) return
        abortListener = onAbort
        signal?.addEventListener('abort', abortListener, { once: true })
        if (signal?.aborted) onAbort()
      } catch {
        settle(() => reject(fixedToolError('tool_broker_unavailable')))
      }
    })
  }

  handleResult(value: unknown): 'settled' | 'unknown' | 'malformed' {
    const record = asRecord(value)
    const id = typeof record?.id === 'string' ? record.id : ''
    const pending = id ? this.pending.get(id) : undefined
    // 失败帧也允许 output：Agent 会返回失败前的部分输出与退出状态。
    const expectedKeys = record?.ok === true
      ? ['type', 'id', 'ok', ...(record?.output === undefined ? [] : ['output']), ...(record?.note === undefined ? [] : ['note'])]
      : ['type', 'id', 'ok', ...(record?.error === undefined ? [] : ['error']), ...(record?.output === undefined ? [] : ['output']), ...(record?.note === undefined ? [] : ['note'])]
    if (!record || !hasExactKeys(record, expectedKeys)) {
      if (pending) this.rejectMalformed(id, pending)
      return 'malformed'
    }
    const validID = /^pitr_[A-Za-z0-9_-]+$/.test(id) && Buffer.byteLength(id, 'utf8') <= 128
    const validOutput = record.output === undefined || (typeof record.output === 'string' && !record.output.includes('\x00') && Buffer.byteLength(record.output, 'utf8') <= MAX_TOOL_OUTPUT_BYTES)
    const validNote = record.note === undefined || (typeof record.note === 'string' && !record.note.includes('\x00') && Buffer.byteLength(record.note, 'utf8') <= MAX_TOOL_NOTE_BYTES)
    const validError = record.error === undefined || (typeof record.error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(record.error))
    const validShape = record.type === 'tool_result'
      && validID
      && typeof record.ok === 'boolean'
      && validOutput
      && validNote
      && validError
      && (record.ok ? record.error === undefined : true)
    if (!validShape) {
      if (pending) this.rejectMalformed(id, pending)
      return 'malformed'
    }
    if (!pending) return 'unknown'
    this.pending.delete(id)
    pending.removeAbortListener()
    const note = typeof record.note === 'string' ? record.note : ''
    if (record.ok) pending.resolve({ output: (record.output as string | undefined) ?? '', note })
    else {
        const code = typeof record.error === 'string' && SAFE_BROKER_RESULT_ERROR_CODES.has(record.error) ? record.error as FixedToolErrorCode : 'tool_failed'
        const output = typeof record.output === 'string' ? record.output : ''
        pending.reject(fixedToolError(code, [output, note].filter(Boolean).join('\n\n')))
    }
    return 'settled'
  }

  shutdown(): void {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) {
      pending.removeAbortListener()
      pending.reject(fixedToolError('tool_broker_shutdown'))
    }
    this.pending.clear()
  }

  private rejectMalformed(id: string, pending: PendingToolRequest): void {
    this.pending.delete(id)
    pending.removeAbortListener()
    pending.reject(fixedToolError('tool_failed'))
  }
}

export function isReadOnlyToolName(name: string): name is typeof READ_ONLY_TOOL_NAMES[number] {
  return (READ_ONLY_TOOL_NAMES as readonly string[]).includes(name)
}

export function createConfinedReadOnlyTools(sdk: SdkModule, cwd: string): unknown[] {
  const root = realpathSync(cwd)
  const grep = sdk.createGrepTool(root, { operations: {
    isDirectory: (path: string) => statSync(pinWorkspaceToolPath(root, path)).isDirectory(),
    readFile: (path: string) => readBoundedToolFile(root, path),
  } })
  const ls = sdk.createLsTool(root, { operations: {
    exists: (path: string) => {
      try {
        lstatSync(workspaceLexicalPath(root, path))
        return true
      } catch {
        return false
      }
    },
    stat: (path: string) => lstatSync(workspaceLexicalPath(root, path)),
    readdir: (path: string) => readdirSync(pinWorkspaceToolPath(root, path)),
  } })
  const tools = [sdk.createReadTool(root), grep, sdk.createFindTool(root), ls]
  const snippets: Record<string, string> = {
    read: 'Read file contents inside the current workspace',
    grep: 'Search file contents inside the current workspace',
    find: 'Find files inside the current workspace',
    ls: 'List directories inside the current workspace',
  }
  return tools.map((tool) => {
    if (!isReadOnlyToolName(tool.name)) throw new Error('unexpected read-only tool')
    const toolName = tool.name
    const execute = tool.execute.bind(tool)
    return {
      ...tool,
      promptSnippet: snippets[toolName],
      promptGuidelines: toolName === 'read' ? ['Use read to examine files. All tools are limited to the current workspace.'] : ['All tool paths are limited to the current workspace.'],
      async execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
        assertWorkspaceRootStable(cwd, root)
        const safeParams = validateExecutionToolInput(toolName, params)
        const path = pinWorkspaceToolPath(root, safeParams.path)
        const stat = statSync(path)
        if ((!stat.isFile() && !stat.isDirectory()) || (toolName === 'read' && (!stat.isFile() || stat.size > MAX_TOOL_FILE_BYTES))) {
          throw new Error('tool path type or size is not allowed')
        }
        const result = await execute(toolCallId, { ...safeParams, path }, signal)
        assertWorkspaceRootStable(cwd, root)
        return result
      },
    }
  })
}

export function createBrokerBackedTools(sdk: SdkModule, cwd: string, broker: ToolBroker, runtime: ToolRuntimeRef): unknown[] {
  const tools = [sdk.createReadTool(cwd), sdk.createWriteTool(cwd), sdk.createEditTool(cwd), sdk.createBashTool(cwd)]
  const prompt: Record<BrokerToolName, { snippet: string; guidelines: string[] }> = {
    read: { snippet: 'Read file contents', guidelines: ['Use read to examine files instead of shell commands.'] },
    write: { snippet: 'Create or overwrite files', guidelines: ['Use write only for new files or complete rewrites.'] },
    edit: { snippet: 'Make precise file edits with exact text replacement', guidelines: ['Use edit for precise changes and combine disjoint edits to one file in one call.'] },
    bash: { snippet: 'Execute shell commands', guidelines: ['Shell commands require approval and run in the current workspace.', 'The timeout parameter is a positive integer in seconds and defaults to 120 seconds when omitted.'] },
  }
  return tools.map((tool) => {
    if (!isBrokerToolName(tool.name)) throw new Error('unexpected broker tool')
    const toolName = tool.name
    return {
      ...tool,
      promptSnippet: prompt[toolName].snippet,
      promptGuidelines: prompt[toolName].guidelines,
      async execute(_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
        const result = await broker.request(toolName, params, runtime, cwd, signal)
        const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: result.output }]
        if (result.note) content.push({ type: 'text', text: `User note on this approval:\n${result.note}` })
        return { content, details: undefined }
      },
    }
  })
}

export function createChatTools(sdk: SdkModule, cwd: string, broker: ToolBroker, runtime: ToolRuntimeRef): unknown[] {
  const local = createConfinedReadOnlyTools(sdk, cwd) as ReadOnlyToolLike[]
  const brokered = createBrokerBackedTools(sdk, cwd, broker, runtime) as ReadOnlyToolLike[]
  const byName = new Map([...local, ...brokered].map((tool) => [tool.name, tool]))
  return CHAT_TOOL_NAMES.map((name) => {
    const tool = byName.get(name)
    if (!tool) throw new Error(`missing chat tool: ${name}`)
    return tool
  })
}

export function isBrokerToolName(name: string): name is BrokerToolName {
  return (BROKER_TOOL_NAMES as readonly string[]).includes(name)
}

export function validateBrokerToolInput(tool: BrokerToolName, value: Record<string, unknown>): BrokerToolInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fixedToolError('invalid_tool_input')
  const path = value.path
  const validPath = typeof path === 'string' && path.length > 0 && !path.includes('\x00') && Buffer.byteLength(path, 'utf8') <= 4096
  if (tool !== 'bash' && !validPath) throw fixedToolError('invalid_tool_input')

  if (tool === 'read') {
    if (!hasOnlyKeys(value, ['path', 'offset', 'limit'])) throw fixedToolError('invalid_tool_input')
    const input: BrokerToolInput = { path }
    for (const key of ['offset', 'limit'] as const) {
      const field = value[key]
      if (field === undefined) continue
      const maximum = key === 'offset' ? 1_000_000 : 10_000
      if (!Number.isSafeInteger(field) || (field as number) < 0 || (field as number) > maximum) throw fixedToolError('invalid_tool_input')
      input[key] = field
    }
    return input
  }
  if (tool === 'write') {
    if (!hasExactKeys(value, ['path', 'content']) || typeof value.content !== 'string' || value.content.includes('\x00') || Buffer.byteLength(value.content, 'utf8') > MAX_TOOL_CONTENT_BYTES) {
      throw fixedToolError('invalid_tool_input')
    }
    return { path, content: value.content }
  }
  if (tool === 'edit') {
    if (!hasExactKeys(value, ['path', 'edits']) || !Array.isArray(value.edits) || value.edits.length === 0 || value.edits.length > 128) {
      throw fixedToolError('invalid_tool_input')
    }
    let bytes = 0
    const edits: Array<{ oldText: string; newText: string }> = []
    for (const edit of value.edits) {
      const record = asRecord(edit)
      if (!record || !hasExactKeys(record, ['oldText', 'newText']) || typeof record.oldText !== 'string' || !record.oldText || record.oldText.includes('\x00') || typeof record.newText !== 'string' || record.newText.includes('\x00')) {
        throw fixedToolError('invalid_tool_input')
      }
      bytes += Buffer.byteLength(record.oldText, 'utf8') + Buffer.byteLength(record.newText, 'utf8')
      if (bytes > MAX_TOOL_CONTENT_BYTES) throw fixedToolError('invalid_tool_input')
      edits.push({ oldText: record.oldText, newText: record.newText })
    }
    return { path, edits }
  }
  if (!hasOnlyKeys(value, ['command', 'timeout']) || typeof value.command !== 'string' || value.command.length === 0 || value.command.includes('\x00') || Buffer.byteLength(value.command, 'utf8') > 8192) {
    throw fixedToolError('invalid_tool_input')
  }
  const input: BrokerToolInput = { command: value.command, timeout: DEFAULT_BASH_TIMEOUT_SECONDS * MILLISECONDS_PER_SECOND }
  if (value.timeout !== undefined) {
    if (!Number.isSafeInteger(value.timeout) || (value.timeout as number) < MIN_BASH_TIMEOUT_SECONDS) throw fixedToolError('invalid_tool_input')
    // The Pi SDK exposes seconds; the v9 reverse tool frame uses milliseconds.
    const timeoutMilliseconds = (value.timeout as number) * MILLISECONDS_PER_SECOND
    if (!Number.isSafeInteger(timeoutMilliseconds)) throw fixedToolError('invalid_tool_input')
    input.timeout = timeoutMilliseconds
  }
  return input
}

export function readBoundedToolFile(root: string, value: string): string {
  const path = pinWorkspaceToolPath(root, value)
  const stat = statSync(path)
  if (!stat.isFile() || stat.size > MAX_TOOL_FILE_BYTES) throw new Error('tool path type or size is not allowed')
  return readFileSync(path, 'utf8')
}

export function workspaceLexicalPath(root: string, value: string): string {
  const path = resolve(root, value)
  if (!pathContained(root, path)) throw new Error('tool path is unavailable or outside workspace')
  return path
}

export function pinWorkspaceToolPath(root: string, value: unknown): string {
  if (value !== undefined && (typeof value !== 'string' || value.includes('\x00') || Buffer.byteLength(value, 'utf8') > 4096)) {
    throw new Error('invalid tool path')
  }
  let target: string
  try {
    const requested = typeof value === 'string' && value ? value : '.'
    const lexical = resolve(root, requested)
    if (!pathContained(root, lexical)) throw new Error('outside')
    target = realpathSync(lexical)
  } catch {
    throw new Error('tool path is unavailable or outside workspace')
  }
  if (!pathContained(root, target)) throw new Error('tool path is unavailable or outside workspace')
  return target
}

export function assertWorkspaceRootStable(cwd: string, root: string): void {
  try {
    if (realpathSync(cwd) === root && realpathSync(root) === root) return
  } catch {
    // Fall through to the public error below.
  }
  throw new Error('workspace changed while executing tool')
}

export function validateExecutionToolInput(name: typeof READ_ONLY_TOOL_NAMES[number], params: Record<string, unknown>): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('invalid tool input')
  const allowed = new Set(name === 'grep'
    ? ['pattern', 'path', 'glob', 'ignoreCase', 'literal', 'context', 'limit']
    : name === 'find' ? ['pattern', 'path', 'limit'] : name === 'read' ? ['path', 'offset', 'limit'] : ['path', 'limit'])
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (!allowed.has(key)) throw new Error('invalid tool input field')
    if (key === 'ignoreCase' || key === 'literal') {
      if (typeof value !== 'boolean') throw new Error('invalid tool boolean input')
    } else if (key === 'offset' || key === 'context' || key === 'limit') {
      const max = key === 'offset' ? 1_000_000 : key === 'context' ? 1000 : 10_000
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) throw new Error('invalid tool numeric input')
    } else if (typeof value !== 'string' || !value || value.includes('\x00') || Buffer.byteLength(value, 'utf8') > 4096) {
      throw new Error('invalid tool string input')
    }
    result[key] = value
  }
  if (name === 'read' && typeof result.path !== 'string') throw new Error('read tool path missing')
  if ((name === 'grep' || name === 'find') && typeof result.pattern !== 'string') throw new Error('search tool pattern missing')
  return result
}

export function pathContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export function discoverUserExtensionPaths(agentDir: string): string[] {
  const extensionDir = join(agentDir, 'extensions')
  let entries: Array<import('node:fs').Dirent>
  try {
    entries = readdirSync(extensionDir, { withFileTypes: true })
  } catch {
    return []
  }

  const isFile = (path: string): boolean => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  const packageDeclaresExtensions = (path: string): boolean => {
    try {
      const manifest = JSON.parse(readFileSync(path, 'utf8')) as { pi?: { extensions?: unknown[] } }
      return Array.isArray(manifest.pi?.extensions) && manifest.pi.extensions.length > 0
    } catch {
      return false
    }
  }

  return entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') return []
      const path = join(extensionDir, entry.name)
      let file = entry.isFile()
      let directory = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        try {
          const target = statSync(path)
          file = target.isFile()
          directory = target.isDirectory()
        } catch {
          return []
        }
      }
      if (file && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) return [path]
      if (directory && (
        isFile(join(path, 'index.ts')) ||
        isFile(join(path, 'index.js')) ||
        packageDeclaresExtensions(join(path, 'package.json'))
      )) return [path]
      return []
    })
}
