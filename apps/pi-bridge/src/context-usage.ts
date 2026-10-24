import { MAX_CONTEXT_TOKENS, MAX_CONTEXT_WINDOW_TOKENS } from './constants.js'
import type { AgentSessionRuntimeLike, PiContextUsageSnapshot } from './types.js'

// normalizeContextUsage turns an SDK ContextUsage value into the public shape.
// Out-of-range values become null (unknown) instead of failing relay validation.
export function normalizeContextUsage(value: { tokens: number | null; contextWindow: number; percent: number | null } | undefined): PiContextUsageSnapshot | null {
    if (!value) return null
    const contextWindow = value.contextWindow
    if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0 || contextWindow > MAX_CONTEXT_WINDOW_TOKENS) return null
    const tokens = value.tokens
    if (tokens === null || tokens === undefined) return { tokens: null, contextWindow }
    if (!Number.isSafeInteger(tokens) || tokens < 0 || tokens > MAX_CONTEXT_TOKENS) return null
    return { tokens, contextWindow }
}

// readContextUsage reads usage from a live runtime; an SDK failure means unknown.
export function readContextUsage(session: AgentSessionRuntimeLike['session'] | undefined): PiContextUsageSnapshot | null {
    if (!session) return null
    try {
        return normalizeContextUsage(session.getContextUsage?.())
    } catch {
        return null
    }
}
