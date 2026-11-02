import { statSync } from 'node:fs'
import { ApprovalReviewResponseError } from './errors.js'
import { asRecord, hasExactKeys, truncateUtf8 } from './util.js'
import type { SessionFileSnapshot, SessionInfo } from './types.js'

export const MAX_DISPLAY_TITLE_LENGTH = 120

export const MAX_DISPLAY_TITLE_BYTES = 256

export function normalizeDisplayTitle(value: string | undefined): string {
  const normalized = (value || '').replace(/\s+/g, ' ').trim()
  let title = ''
  let bytes = 0
  let characters = 0
  for (const character of normalized) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (characters >= MAX_DISPLAY_TITLE_LENGTH || bytes + characterBytes > MAX_DISPLAY_TITLE_BYTES) break
    title += character
    bytes += characterBytes
    characters++
  }
  return title
}

export function sessionDisplayTitle(info: Pick<SessionInfo, 'name'>): string {
  return normalizeDisplayTitle(info.name) || 'Pi session'
}

// needsGeneratedSessionTitle 判断会话是否仍缺少真正的显示名。新建会话的
// titleFromSdk 为 false；只有 SDK 持久化过标题（用户命名、自动命名或分支
// 继承）才设为 true。空标题即使标记为 true 也仍需生成。
export function needsGeneratedSessionTitle(title: string, titleFromSdk: boolean): boolean {
  return !titleFromSdk || !normalizeDisplayTitle(title)
}

// textParts 只取出响应中可见的 text 片段，忽略图片、思考和其他结构。
export function textParts(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  return content
    .filter((part): part is { type: 'text'; text: string } => Boolean(part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string'))
    .map((part) => part.text)
}

export function normalizeGeneratedSessionName(response: unknown): string {
  if (!response || typeof response !== 'object') return ''
  const content = (response as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  const text = textParts(content)
    .join(' ')
    .replace(/^[\s`*_#"“”'‘’]+|[\s`*_#"“”'‘’。.!！?？:：;；]+$/g, '')
  return normalizeDisplayTitle(text)
}

export function parseApprovalReviewResponse(response: unknown): { decision: 'allow' | 'escalate'; reason: string } {
  if (!response || typeof response !== 'object') throw new ApprovalReviewResponseError('reviewer returned no response')
  const content = (response as { content?: unknown }).content
  if (!Array.isArray(content)) throw new ApprovalReviewResponseError('reviewer returned no content')
  const text = textParts(content).join('').trim()
  if (!text || Buffer.byteLength(text, 'utf8') > 2048) throw new ApprovalReviewResponseError('reviewer returned invalid content')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ApprovalReviewResponseError('reviewer returned invalid JSON')
  }
  const record = asRecord(parsed)
  if (!record || !hasExactKeys(record, ['decision', 'reason']) || (record.decision !== 'allow' && record.decision !== 'escalate') || typeof record.reason !== 'string') {
    throw new ApprovalReviewResponseError('reviewer returned invalid decision')
  }
  const reason = truncateUtf8(record.reason.replace(/\s+/g, ' ').trim(), 1024)
  if (!reason || reason.includes('\x00')) throw new ApprovalReviewResponseError('reviewer returned invalid reason')
  return { decision: record.decision, reason }
}

export const METADATA_DISCOVERY_TIMEOUT = 2_000

// SESSION_INFOS_TTL_MS 限定项目会话目录扫描结果的存活时间。SDK 的 list 会
// 逐个解析会话文件，大目录需要数百毫秒；短 TTL 让同一时刻的请求共用一次扫描，
// 写入操作会主动失效缓存。
export const SESSION_INFOS_TTL_MS = 1_000

export function sessionFileSnapshot(path: string): SessionFileSnapshot | null {
  try {
    const stats = statSync(path, { bigint: true })
    if (!stats.isFile()) return null
    return {
      version: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    }
  } catch {
    return null
  }
}

// sessionFileSize 返回 Pi 会话文件的字节数。文件不存在或不可读时返回 0，
// 这样新建但还未落盘的会话也能返回稳定结果。
export function sessionFileSize(path: string | undefined): number {
  if (!path) return 0
  try {
    const stats = statSync(path)
    if (!stats.isFile() || !Number.isSafeInteger(stats.size) || stats.size < 0) return 0
    return stats.size
  } catch {
    return 0
  }
}
