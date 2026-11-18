import { MAX_MODEL_ID_BYTES, MAX_MODEL_NAME_BYTES, MAX_MODELS, MAX_MODEL_TOKEN_LIMIT, MAX_PROVIDER_ID_BYTES } from './constants.js'
import type { PiModelRef, PiModelResult, PiThinkingLevel } from './types.js'

export function validThinkingLevel(value: unknown): value is PiThinkingLevel {
  return value === 'off' || value === 'minimal' || value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max'
}

export function modelRef(value: unknown): PiModelRef | null {
  if (!value || typeof value !== 'object') return null
  const model = value as { provider?: unknown; id?: unknown }
  if (typeof model.provider !== 'string' || typeof model.id !== 'string') return null
  return { providerId: model.provider, modelId: model.id }
}

export function validProviderId(value: string): boolean {
  return Buffer.byteLength(value, 'utf8') >= 1
    && Buffer.byteLength(value, 'utf8') <= MAX_PROVIDER_ID_BYTES
    && !/[\s/\\\p{Cc}]/u.test(value)
}

export function validModelId(value: string): boolean {
  return Buffer.byteLength(value, 'utf8') >= 1
    && Buffer.byteLength(value, 'utf8') <= MAX_MODEL_ID_BYTES
    && value.trim() === value
    && !/[\p{Cc}]/u.test(value)
}

export function containsSensitiveLocator(value: string): boolean {
  return /(?:https?|file):\/\/|(?:^|[^A-Za-z0-9])(?:~[/\\]|\.\.?[/\\]|\/(?![/\s])|[A-Za-z]:[/\\]|\\\\)/iu.test(value)
}

export function optionalDisplayName(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_MODEL_NAME_BYTES || /[\p{Cc}]/u.test(value)) {
    throw new Error('invalid model catalog')
  }
  if (containsSensitiveLocator(value)) return undefined
  return value
}

export function optionalTokenLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > MAX_MODEL_TOKEN_LIMIT) {
    throw new Error('invalid model catalog')
  }
  return value as number
}

function sanitizeModel(raw: unknown): PiModelResult | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const model = raw as { provider?: unknown; providerName?: unknown; id?: unknown; name?: unknown; contextWindow?: unknown; maxTokens?: unknown; reasoning?: unknown }
    if (typeof model.provider !== 'string' || typeof model.id !== 'string'
        || !validProviderId(model.provider) || !validModelId(model.id)
        || typeof model.reasoning !== 'boolean' || containsSensitiveLocator(model.id)) return null

    const providerName = optionalDisplayName(model.providerName)
    const name = optionalDisplayName(model.name)
    const contextWindow = optionalTokenLimit(model.contextWindow)
    const maxOutputTokens = optionalTokenLimit(model.maxTokens)
    return {
        providerId: model.provider,
        ...(providerName ? { providerName } : {}),
        modelId: model.id,
        ...(name ? { name } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        reasoning: model.reasoning,
    }
}

export function sanitizeModels(snapshot: readonly unknown[]): PiModelResult[] {
    if (snapshot.length > MAX_MODELS) throw new Error('invalid model catalog')
    const models: PiModelResult[] = []
    const seen = new Set<string>()
    for (const raw of snapshot) {
        let model: PiModelResult | null
        try {
            // 单条供应商元数据不完整时仅隔离该记录，不猜测模型能力，也不泄露原始配置。
            model = sanitizeModel(raw)
        } catch {
            continue
        }
        if (!model) continue
        const key = `${model.providerId}\x00${model.modelId}`
        // 有效身份重复会使 SDK 对象选择产生歧义，仍按目录级错误拒绝。
        if (seen.has(key)) throw new Error('invalid model catalog')
        seen.add(key)
        models.push(model)
    }
    return models
}
