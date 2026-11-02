import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { CHAT_TOOL_NAMES, MAX_CHAT_HISTORY_MESSAGES, MAX_CHAT_HISTORY_SOURCE_RECORDS, MAX_CHAT_TEXT_BYTES, MAX_CHAT_THINKING_BYTES, MAX_CONTEXT_TOKENS, MAX_MESSAGE_CONTENT_PARTS, MAX_MESSAGE_ERROR_BYTES, MAX_TOOL_CALLS_PER_MESSAGE, MAX_TOOL_COMMAND_BYTES, MAX_TOOL_INPUT_BYTES, MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_TRANSCRIPT_BYTES, sepAlt } from './constants.js'
import { asRecord, truncateUtf8 } from './util.js'
import type { PiChatMessage, PiChatMessageError, PiToolCallResult, SessionEntryLike, SessionManagerInstance } from './types.js'

// outputTokensOf 从 SDK 消息的 usage.output 中取出安全的正整数输出 token 数。
export function outputTokensOf(message: Record<string, unknown>): number {
  const usage = asRecord(message.usage)
  const output = usage?.output
  return typeof output === 'number' && Number.isFinite(output) && output > 0 ? Math.floor(output) : 0
}

// tokenSpeed 计算 tok/s，保留一位小数；数据不足或结果非正时返回 undefined。
export function tokenSpeed(outputTokens: number, elapsedMs: number): number | undefined {
  if (outputTokens <= 0 || elapsedMs <= 0) return undefined
  const speed = Math.round((outputTokens / (elapsedMs / 1000)) * 10) / 10
  return Number.isFinite(speed) && speed > 0 ? speed : undefined
}

// normalizeMessageError 只公开失败与截断两类终态；用户主动取消（aborted）
// 不当作错误展示。说明文本限长、去掉 NUL 并擦除 cwd，与工具输出同一策略。
export function normalizeMessageError(stopReason: unknown, rawMessage: unknown, cwd: string): PiChatMessageError | undefined {
  if (stopReason !== 'error' && stopReason !== 'length') return undefined
  const raw = typeof rawMessage === 'string' ? rawMessage : ''
  const cleaned = truncateUtf8(raw.replaceAll('\x00', '').trim(), MAX_MESSAGE_ERROR_BYTES)
  const message = cwd ? cleaned.replaceAll(cwd, '.').replaceAll(cwd.replaceAll('\\', '/'), '.') : cleaned
  return { reason: stopReason, ...(message ? { message } : {}) }
}

// normalizeTextMessages exposes bounded text, thinking, and redacted tool
// records. Raw SDK messages, native call ids, mutation contents, encrypted
// thinking signatures, and images stay local. Bash commands are retained as
// bounded metadata so the web view matches the OpenCode tool-card title instead
// of collapsing every invocation to a generic label.
export function normalizeTextMessages(messages: unknown[], cwd = '', partial?: unknown): PiChatMessage[] {
    const { sourceOffset, visibleMessages } = visibleHistoryWindow(messages, partial)
  const toolResults = new Map<string, { output?: string; isError: boolean }>()
  let remainingToolOutputBytes = MAX_TOOL_TRANSCRIPT_BYTES
  for (const message of visibleMessages) {
    if (!message || typeof message !== 'object') continue
    const value = message as { role?: unknown; toolCallId?: unknown; content?: unknown; isError?: unknown }
    if (value.role !== 'toolResult' || typeof value.toolCallId !== 'string') continue
    const output = remainingToolOutputBytes > 0 ? truncateUtf8(toolResultText(value.content, cwd), remainingToolOutputBytes) : ''
    remainingToolOutputBytes -= Buffer.byteLength(output, 'utf8')
    toolResults.set(value.toolCallId, { ...(output ? { output } : {}), isError: value.isError === true })
  }
  const normalized: PiChatMessage[] = []
  for (const [recentIndex, message] of visibleMessages.entries()) {
    const sourceIndex = sourceOffset + recentIndex
    if (!message || typeof message !== 'object') continue
    const value = message as { role?: unknown; content?: unknown; summary?: unknown; tokensBefore?: unknown; timestamp?: unknown; stopReason?: unknown; errorMessage?: unknown }
    // Pi 压缩摘要不是普通发言，保留为独立的 compaction 消息，Web 才能展示摘要。
    if (value.role === 'compactionSummary') {
      const summary = boundedSummaryText(value.summary)
      if (!summary.trim()) continue
      if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) continue
      const time = new Date(value.timestamp)
      if (Number.isNaN(time.valueOf())) continue
      const tokensBefore = validTokensBefore(value.tokensBefore)
      const id = syntheticID('pim', `${sourceIndex}\x00compaction\x00${time.toISOString()}\x00${summary}\x00${tokensBefore ?? ''}`)
      normalized.push({ id, role: 'compaction', text: summary, ...(tokensBefore !== undefined ? { tokensBefore } : {}), createdAt: time.toISOString() })
      continue
    }
    if (value.role !== 'user' && value.role !== 'assistant') continue
    const text = boundedMessageText(value.content)
    const thinking = value.role === 'assistant' ? boundedThinkingText(value.content) : ''
    const tools = value.role === 'assistant' && Array.isArray(value.content)
      ? normalizeToolCalls(value.content, toolResults, cwd, sourceIndex)
      : []
    const error = value.role === 'assistant' ? normalizeMessageError(value.stopReason, value.errorMessage, cwd) : undefined
    if (!text && !thinking && tools.length === 0 && !error) continue
    if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) continue
    const time = new Date(value.timestamp)
    if (Number.isNaN(time.valueOf())) continue
    // Pi records do not expose a protocol-safe message ID. Derive one from the
    // transcript position only; it identifies replacements, not content. Content
    // must stay out of the ID: streaming updates and late tool results change the
    // visible content, and a content-derived ID would invalidate every delta
    // baseline that still points at this message.
    const id = publicMessageID(sourceIndex, value.role, time.getTime())
    normalized.push({ id, role: value.role, ...(text ? { text } : {}), ...(thinking ? { thinking } : {}), ...(tools.length > 0 ? { tools } : {}), createdAt: time.toISOString(), ...(error ? { error } : {}) })
  }
  return normalized
}

export function visibleHistoryWindow(messages: unknown[], partial?: unknown): { sourceOffset: number; visibleMessages: unknown[] } {
    let visibleCount = 0
    const length = messages.length + (partial ? 1 : 0)
    const minimumOffset = Math.max(0, length - MAX_CHAT_HISTORY_SOURCE_RECORDS)
    let sourceOffset = length
    for (let index = length - 1; index >= minimumOffset; index -= 1) {
        const message = index === messages.length ? partial : messages[index]
        if (message && typeof message === 'object') {
            const role = (message as { role?: unknown }).role
            if (role === 'user' || role === 'assistant' || role === 'compactionSummary') {
                visibleCount += 1
                if (visibleCount > MAX_CHAT_HISTORY_MESSAGES) break
            }
        }
        sourceOffset = index
    }
    const visibleMessages = messages.slice(sourceOffset)
    if (partial) visibleMessages.push(partial)
    return { sourceOffset, visibleMessages }
}

export function normalizeToolCalls(content: unknown[], results: Map<string, { output?: string; isError: boolean }>, cwd: string, sourceIndex: number): PiToolCallResult[] {
  const tools: PiToolCallResult[] = []
  for (const part of content.slice(0, MAX_MESSAGE_CONTENT_PARTS)) {
    if (tools.length >= MAX_TOOL_CALLS_PER_MESSAGE || !part || typeof part !== 'object') break
    const call = part as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }
    if (call.type !== 'toolCall' || typeof call.id !== 'string' || typeof call.name !== 'string' || !isChatToolName(call.name)) continue
    const input = sanitizeToolInput(call.name, call.arguments, cwd)
    if ((call.name === 'grep' || call.name === 'find') && typeof input.pattern !== 'string') continue
    const result = results.get(call.id)
    const id = syntheticID('pit', `${sourceIndex}\x00${tools.length}\x00${call.name}\x00${call.id}`)
    tools.push({
      id,
      name: call.name,
      input,
      status: result ? (result.isError ? 'error' : 'completed') : 'running',
      ...(result?.output && call.name !== 'write' && call.name !== 'edit' ? { output: result.output } : {}),
    })
  }
  return tools
}

export function syntheticID(prefix: 'pim' | 'pit', value: string): string {
  return `${prefix}_${createHash('sha256').update(value).digest('base64url').slice(0, 32)}`
}

// publicMessageID 与聊天历史使用同一公式。fork 依赖它把公开消息 id 映射回
// SDK 的 entry id，因此公式必须只有一处定义。
export function publicMessageID(sourceIndex: number, role: string, timestamp: number): string {
  return syntheticID('pim', `${sourceIndex}\x00${role}\x00${new Date(timestamp).toISOString()}`)
}

// contextEntryMessageCount 镜像 Pi SDK 的 sessionEntryToContextMessages：
// 只有这些 entry 会向 LLM 上下文贡献一条消息，其他 entry 不占索引。
export function contextEntryMessageCount(entry: SessionEntryLike): number {
  switch (entry.type) {
    case 'message':
    case 'custom_message':
      return 1
    case 'branch_summary':
      return entry.summary ? 1 : 0
    case 'compaction':
      return 1
    default:
      return 0
  }
}

// forkEntryIDForMessage 按公开聊天消息 id 找到对应用户消息的 SDK entry id。
// 索引必须与 buildSessionContext 的消息顺序完全一致；不一致时 fail closed。
export function forkEntryIDForMessage(manager: SessionManagerInstance, messages: unknown[], messageId: string): string | undefined {
  const entries = manager.buildContextEntries?.()
  if (!entries) return undefined
  let index = 0
  for (const entry of entries) {
    const count = contextEntryMessageCount(entry)
    if (count === 0) continue
    if (entry.type === 'message' && entry.message?.role === 'user') {
      const timestamp = entry.message.timestamp
      if (typeof timestamp === 'number' && Number.isFinite(timestamp) && publicMessageID(index, 'user', timestamp) === messageId) {
        return entry.id
      }
    }
    index += count
  }
  // 空闲会话不应有流式 partial；长度不一致说明上下文已变化，拒绝猜测。
  if (index !== messages.length) return undefined
  return undefined
}

// userMessageText 提取用户消息的纯文本部分，供 fork 后预填输入框。
export function userMessageText(message: unknown): string {
  const record = asRecord(message)
  if (!record) return ''
  const content = record.content
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        const value = asRecord(part)
        return value?.type === 'text' && typeof value.text === 'string' ? value.text : ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return truncateUtf8(text.replaceAll('\x00', ''), MAX_CHAT_TEXT_BYTES)
}

export function validTokensBefore(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_CONTEXT_TOKENS ? value : undefined
}

export function boundedSummaryText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return truncateUtf8(value, MAX_CHAT_TEXT_BYTES).replaceAll('\x00', '')
}

// boundedThinkingText 只保留可见的 thinking 正文。redacted 内容把密文放在
// thinkingSignature 里，signature 永不出本地；空正文不产生消息内容。
export function boundedThinkingText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  let output = ''
  for (const part of content.slice(0, MAX_MESSAGE_CONTENT_PARTS)) {
    if (!part || typeof part !== 'object') continue
    const value = part as { type?: unknown; thinking?: unknown; redacted?: unknown }
    if (value.type !== 'thinking' || value.redacted === true || typeof value.thinking !== 'string') continue
    const remaining = MAX_CHAT_THINKING_BYTES - Buffer.byteLength(output, 'utf8')
    if (remaining <= 0) break
    output += truncateUtf8(value.thinking, remaining).replaceAll('\x00', '')
  }
  return output
}

export function boundedMessageText(content: unknown): string {
  if (typeof content === 'string') return boundedSummaryText(content)
  if (!Array.isArray(content)) return ''
  let output = ''
  for (const part of content.slice(0, MAX_MESSAGE_CONTENT_PARTS)) {
    if (!part || typeof part !== 'object' || (part as { type?: unknown }).type !== 'text' || typeof (part as { text?: unknown }).text !== 'string') continue
    const remaining = MAX_CHAT_TEXT_BYTES - Buffer.byteLength(output, 'utf8')
    if (remaining <= 0) break
    output += truncateUtf8((part as { text: string }).text, remaining).replaceAll('\x00', '')
  }
  return output
}

export function isChatToolName(name: string): name is typeof CHAT_TOOL_NAMES[number] {
  return (CHAT_TOOL_NAMES as readonly string[]).includes(name)
}

export function sanitizeToolInput(name: typeof CHAT_TOOL_NAMES[number], value: unknown, cwd: string): Record<string, unknown> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  if (name === 'bash') {
    const command = source.command
    if (typeof command !== 'string' || !command || command.includes('\x00')) return {}
    return { command: truncateUtf8(command, MAX_TOOL_COMMAND_BYTES) }
  }
  if (name === 'write' || name === 'edit') return publicMutationToolInput(source.path, cwd)
  const input: Record<string, unknown> = {}
  const stringField = (key: string, maxBytes: number) => {
    const field = source[key]
    if (typeof field === 'string' && field && !field.includes('\x00') && Buffer.byteLength(field, 'utf8') <= maxBytes) input[key] = field
  }
  const numberField = (key: string, max: number) => {
    const field = source[key]
    if (typeof field === 'number' && Number.isSafeInteger(field) && field >= 0 && field <= max) input[key] = field
  }
  const booleanField = (key: string) => {
    if (typeof source[key] === 'boolean') input[key] = source[key]
  }
  if (name === 'read') {
    input.path = publicToolPath(source.path, cwd)
    numberField('offset', 1_000_000)
    numberField('limit', 10_000)
  } else if (name === 'grep') {
    stringField('pattern', 4096)
    if (source.path !== undefined) input.path = publicToolPath(source.path, cwd)
    stringField('glob', 4096)
    booleanField('ignoreCase')
    booleanField('literal')
    numberField('context', 1000)
    numberField('limit', 10_000)
  } else if (name === 'find') {
    stringField('pattern', 4096)
    if (source.path !== undefined) input.path = publicToolPath(source.path, cwd)
    numberField('limit', 10_000)
  } else if (source.path !== undefined) {
    input.path = publicToolPath(source.path, cwd)
    numberField('limit', 10_000)
  } else {
    numberField('limit', 10_000)
  }
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > MAX_TOOL_INPUT_BYTES) return {}
  return input
}

export function publicMutationToolInput(value: unknown, cwd: string): Record<string, unknown> {
  if (typeof value !== 'string' || !value || value.includes('\x00') || Buffer.byteLength(value, 'utf8') > 4096 || portableAbsolutePath(value)) {
    return { external: true }
  }
  const root = resolve(cwd || '.')
  const rel = relative(root, resolve(root, value))
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(`..${sepAlt}`)) return { external: true }
  return { path: (rel || '.').replaceAll('\\', '/') }
}

export function portableAbsolutePath(value: string): boolean {
  return isAbsolute(value) || /^[A-Za-z]:/.test(value) || /^[/\\]/.test(value)
}

export function publicToolPath(value: unknown, cwd: string): string {
  if (typeof value !== 'string' || !value || value.includes('\x00') || Buffer.byteLength(value, 'utf8') > 4096) return '.'
  if (!portableAbsolutePath(value)) {
    const normalized = relative('.', resolve('.', value)).replaceAll('\\', '/')
    return normalized === '' ? '.' : normalized.startsWith('../') || normalized === '..' ? '[outside workspace]' : normalized
  }
  if (!isAbsolute(value)) return '[absolute path]'
  if (!cwd) return '[absolute path]'
  const rel = relative(cwd, value)
  if (rel === '') return '.'
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return '[outside workspace]'
  return rel.replaceAll('\\', '/')
}

export function toolResultText(value: unknown, cwd: string): string {
  if (!Array.isArray(value)) return ''
  let output = ''
  for (const part of value.slice(0, MAX_MESSAGE_CONTENT_PARTS)) {
    if (!part || typeof part !== 'object' || (part as { type?: unknown }).type !== 'text' || typeof (part as { text?: unknown }).text !== 'string') continue
    const remaining = MAX_TOOL_OUTPUT_BYTES - Buffer.byteLength(output, 'utf8')
    if (remaining <= 0) break
    const text = truncateUtf8((part as { text: string }).text, remaining).replaceAll('\x00', '')
    const redacted = cwd ? text.replaceAll(cwd, '.').replaceAll(cwd.replaceAll('\\', '/'), '.') : text
    output += redacted
  }
  return output
}
