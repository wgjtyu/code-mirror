// OperationResult 是 bridge.handle 的统一返回形状。
export interface OperationResult {
    status: number
    body: unknown
    ok: boolean
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    return value as Record<string, unknown>
}

export function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
    const keys = Object.keys(value).sort()
    const wanted = [...expected].sort()
    return keys.length === wanted.length && keys.every((key, index) => key === wanted[index])
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
    return Object.keys(value).every((key) => allowed.includes(key))
}

export function truncateUtf8(text: string, maxBytes: number): string {
    let size = 0
    let end = 0
    for (const char of text) {
        const bytes = Buffer.byteLength(char, 'utf8')
        if (size + bytes > maxBytes) break
        size += bytes
        end += char.length
    }
    return end === text.length ? text : text.slice(0, end)
}

export function nowIso(): string {
    return new Date().toISOString()
}

export function latestIso(current: string, candidate: string): string {
    const currentTime = Date.parse(current)
    const candidateTime = Date.parse(candidate)
    if (!Number.isFinite(candidateTime)) return current
    if (!Number.isFinite(currentTime) || candidateTime > currentTime) return candidate
    return current
}

export function activeKey(cwd: string, nativeId: string): string {
    return cwd + '\x00' + nativeId
}

// stringParam 把缺失或非字符串的操作参数统一成空字符串，供后续必填检查使用。
export function stringParam(params: Record<string, unknown>, key: string): string {
    const value = params[key]
    return typeof value === 'string' ? value : ''
}

export function optionalStringParam(params: Record<string, unknown>, key: string): string | undefined {
    const value = params[key]
    return typeof value === 'string' ? value : undefined
}

export function badRequest(error: string): OperationResult {
    return { status: 400, ok: false, body: { error } }
}

export function notAvailable(error: string): OperationResult {
    return { status: 501, ok: false, body: { error } }
}
