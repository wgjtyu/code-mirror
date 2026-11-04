import { asRecord } from './util.js'

export class ModelOperationError extends Error {
  constructor(readonly code: 'session_busy' | 'model_unavailable') {
    super(code)
  }
}

// PromptAttachmentError 只公开固定错误码。附件内容不进入错误文本。
export class PromptAttachmentError extends Error {
  constructor(readonly code: 'invalid_chat_attachment' | 'chat_attachment_too_large' | 'chat_attachment_not_text' | 'invalid_chat_image' | 'invalid_chat_prompt', message?: string, readonly status = 400) {
    super(message ?? code)
  }
}

// ChatCompactError 只公开固定错误码，避免把 provider 或 SDK 的原始错误带给 Cloud。
export class ChatCompactError extends Error {
  constructor(readonly code: 'session_busy' | 'nothing_to_compact' | 'compaction_canceled' | 'compact_unsupported' | 'compact_failed', readonly status: number) {
    super(code)
  }
}

export class ApprovalReviewResponseError extends Error {
  readonly code = 'reviewer_invalid_response'
}

export type ApprovalReviewFailureCode =
  | 'reviewer_runtime_unavailable'
  | 'reviewer_model_unavailable'
  | 'reviewer_model_conflict'
  | 'reviewer_auth_failed'
  | 'reviewer_rate_limited'
  | 'reviewer_provider_unavailable'
  | 'reviewer_provider_timed_out'
  | 'reviewer_network_failed'
  | 'reviewer_extension_failed'
  | 'reviewer_provider_failed'

export class ApprovalReviewInvocationError extends Error {
  constructor(readonly code: ApprovalReviewFailureCode) {
    super(code)
  }
}

export function classifyApprovalReviewProviderError(error: unknown): ApprovalReviewFailureCode {
  const record = asRecord(error)
  const statusCandidate = record?.status ?? record?.statusCode
  const status = typeof statusCandidate === 'number' ? statusCandidate : Number(statusCandidate)
  const code = typeof record?.code === 'string' ? record.code.toLowerCase() : ''
  const name = error instanceof Error ? error.name.toLowerCase() : ''
  const message = error instanceof Error ? error.message.toLowerCase() : ''
  const text = `${code} ${name} ${message}`
  if (status === 401 || status === 403 || /\b(unauthorized|forbidden|authentication|invalid api key)\b/.test(text)) return 'reviewer_auth_failed'
  if (status === 429 || /\b(rate.?limit|too many requests|quota)\b/.test(text)) return 'reviewer_rate_limited'
  if (status >= 500 && status <= 599) return 'reviewer_provider_unavailable'
  if (/\b(timeout|timed out|etimedout)\b/.test(text)) return 'reviewer_provider_timed_out'
  if (/\b(econn|enotfound|eai_again|network|fetch failed|socket|connection)\b/.test(text)) return 'reviewer_network_failed'
  return 'reviewer_provider_failed'
}

// SessionBranchError 只公开固定错误码，避免把 SDK 的原始错误带给 Cloud。
// fork 与 clone 共用这些错误，Cloud 再映射为稳定的公开错误。
export type SessionBranchErrorCode =
  | 'session_busy'
  | 'session_not_persisted'
  | 'session_empty'
  | 'fork_message_not_found'
  | 'branch_failed'

export class SessionBranchError extends Error {
  constructor(readonly code: SessionBranchErrorCode, readonly status: number) {
    super(code)
  }
}
