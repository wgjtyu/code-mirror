import { isValidPiSessionId, listPiChatHistory, type MessageBundle, type PiChatHistory, type PiChatMessage, type PiContextUsage } from "./api";
import { subscribeToIndexedDbPurgeSignals } from "./indexedDbStorage";
import { piChatMessagesToBundles, type PiChatReplacement } from "./piEvent";
import { sessionKey } from "./sessionKeys";
import { useWebStore } from "./store";

export type PiChatCursor = Readonly<{ epoch: string; sequence: number; status: "busy" | "idle" }>;
type Scope = {
    userId: string;
    deviceId: string;
    sessionId: string;
    generation: number;
    revision: number;
    eventRevision: number;
    requestOrder: number;
    cursor?: PiChatCursor;
    // 增量读取锚点：本地最后一条稳定消息的 id。
    anchor?: string;
    // 已应用的最后一个事件编号；旧版 bridge 不提供时为 undefined。
    lastEventId?: number;
    patchMessages?: Map<string, PiChatMessage>;
};
declare const requestBrand: unique symbol;
type PiChatRequest = { readonly [requestBrand]: true };
const scopes = new Map<string, Scope>();
const requests = new WeakMap<PiChatRequest, { scope: Scope; generation: number; revision: number; eventRevision: number; order: number }>();
let requestOrder = 0;

function authorized(userId: string, deviceId: string, sessionId: string): boolean {
    const store = useWebStore.getState();
    return Boolean(userId) && store.currentUserId === userId && isValidPiSessionId(sessionId)
        && store.devices.some((device) => device.id === deviceId && !device.revoked);
}

function scopeFor(userId: string, deviceId: string, sessionId: string): Scope | undefined {
    if (!authorized(userId, deviceId, sessionId)) return;
    const key = sessionKey(deviceId, sessionId);
    let scope = scopes.get(key);
    if (!scope) {
        scope = { userId, deviceId, sessionId, generation: 0, revision: 0, eventRevision: 0, requestOrder: 0 };
        scopes.set(key, scope);
    }
    return scope;
}

export function capturePiChatRequest(userId: string, deviceId: string, sessionId: string): PiChatRequest {
    const request = {} as PiChatRequest;
    const scope = scopeFor(userId, deviceId, sessionId);
    if (scope) requests.set(request, { scope, generation: scope.generation, revision: scope.revision, eventRevision: scope.eventRevision, order: ++requestOrder });
    return request;
}

// Stream lifetimes use the scope identity, not the history request generation.
export function isPiChatScopeCurrent(request: PiChatRequest): boolean {
    const captured = requests.get(request);
    if (!captured) return false;
    const { scope } = captured;
    return authorized(scope.userId, scope.deviceId, scope.sessionId)
        && scopes.get(sessionKey(scope.deviceId, scope.sessionId)) === scope;
}

export function invalidatePiChatRequests(userId: string, deviceId: string, sessionId: string): void {
    const scope = scopes.get(sessionKey(deviceId, sessionId));
    if (scope?.userId === userId) scope.generation++;
}

export function getPiChatCursor(userId: string, deviceId: string, sessionId: string): PiChatCursor | undefined {
    if (!authorized(userId, deviceId, sessionId)) return;
    const cursor = scopes.get(sessionKey(deviceId, sessionId))?.cursor;
    return cursor && { ...cursor };
}

// 同步锚点是本地最后一条稳定消息的 id。会话 busy 时最后一条助手消息仍在流式
// 增长，退一条可以让 idle 后的权威校验重新读取最终正文；消息 id 与内容无关，
// 锚点不会因为流式更新而失效。
export function getPiChatAnchor(userId: string, deviceId: string, sessionId: string): string | undefined {
    if (!authorized(userId, deviceId, sessionId)) return;
    return scopes.get(sessionKey(deviceId, sessionId))?.anchor;
}

export function getPiChatLastEventId(userId: string, deviceId: string, sessionId: string): number | undefined {
    if (!authorized(userId, deviceId, sessionId)) return;
    return scopes.get(sessionKey(deviceId, sessionId))?.lastEventId;
}

export function getAgyChatCheckpoint(userId: string, deviceId: string, sessionId: string) {
    if (!authorized(userId, deviceId, sessionId)) return;
    const scope = scopes.get(sessionKey(deviceId, sessionId));
    if (!scope?.cursor || !scope.patchMessages || scope.lastEventId === undefined) return;
    return { ...scope.cursor, eventId: scope.lastEventId };
}

export function commitAgyChatPatch(userId: string, deviceId: string, sessionId: string, patch: PiChatReplacement, select = false): boolean {
    const checkpoint = getAgyChatCheckpoint(userId, deviceId, sessionId);
    const raw = scopes.get(sessionKey(deviceId, sessionId))?.patchMessages;
    if (!raw || !checkpoint || patch.epoch !== checkpoint.epoch || patch.prevEventId !== checkpoint.eventId
        || patch.sequence <= checkpoint.sequence) return false;
    const messages = patch.messages.map((part): PiChatMessage | null => {
        const old = raw.get(part.id);
        if (!old) return patch.appendText || patch.appendThinking ? null : part;
        if (old.role !== part.role || old.createdAt !== part.createdAt) return null;
        const next = { ...old, ...part };
        if (patch.appendText) next.text = (old.text || "") + part.text;
        if (patch.appendThinking) next.thinking = (old.thinking || "") + part.thinking;
        // 增量追加也必须保留完整消息的字段上限。
        if ((patch.appendText && new TextEncoder().encode(next.text).byteLength > (32 << 10))
            || (patch.appendThinking && new TextEncoder().encode(next.thinking).byteLength > (32 << 10))) return null;
        if (part.tools) {
            const tools = new Map(old.tools?.map((tool) => [tool.id, tool]));
            for (const tool of part.tools) tools.set(tool.id, tool);
            if (tools.size > 32) return null;
            next.tools = [...tools.values()];
        }
        return next;
    });
    if (messages.some((msg) => msg === null)) return false;
    return commitPiChatSnapshot(userId, deviceId, sessionId, { ...patch, messages: messages as PiChatMessage[], patchStream: true }, { select, append: true });
}

// 本地缓存是否仍持有某条消息；用于判断增量基线是否连续。
export function hasPiChatMessage(userId: string, deviceId: string, sessionId: string, messageId: string): boolean {
    if (!authorized(userId, deviceId, sessionId)) return false;
    return messageBundles(sessionKey(deviceId, sessionId)).some((message) => message.info.id === messageId);
}

function messageBundles(key: string): MessageBundle[] {
    return useWebStore.getState().messagesBySessionKey[key] ?? [];
}

// 按 id 合并增量：已存在的消息原位替换，新消息追加。排序由 store 的
// canonicalMessageOrder 统一收敛。
function mergeMessageBundles(base: MessageBundle[], delta: MessageBundle[], preserveParents = false): MessageBundle[] {
    if (delta.length === 0) return base;
    const positions = new Map<string, number>();
    base.forEach((bundle, index) => positions.set(bundle.info.id, index));
    const merged = base.slice();
    for (const bundle of delta) {
        const at = positions.get(bundle.info.id);
        if (at === undefined) {
            positions.set(bundle.info.id, merged.length);
            merged.push(bundle);
        } else {
            merged[at] = preserveParents && bundle.info.role === "assistant"
                ? { ...bundle, info: { ...bundle.info, parentID: base[at]?.info.parentID } } : bundle;
        }
    }
    return merged;
}

function syncAnchor(messages: MessageBundle[], status: "busy" | "idle"): string | undefined {
    if (messages.length === 0) return undefined;
    // busy 时退一条锚点，让 idle 后的校验覆盖最后一条流式消息的最终内容。
    const index = status === "busy" && messages.length >= 2 ? messages.length - 2 : messages.length - 1;
    return messages[index]?.info.id;
}

export function commitPiChatSnapshot(
    userId: string,
    deviceId: string,
    sessionId: string,
    snapshot: { epoch: string; sequence: number; status: "busy" | "idle"; messages: PiChatMessage[]; removals?: string[]; contextUsage?: PiContextUsage | null; eventId?: number; patchStream?: boolean },
    options: { request?: ReturnType<typeof capturePiChatRequest>; select?: boolean; append?: boolean } = {},
): boolean {
    const scope = scopeFor(userId, deviceId, sessionId);
    if (!scope) return false;
    const captured = options.request && requests.get(options.request);
    const previous = scope.cursor;
    const key = sessionKey(deviceId, sessionId);
    const select = () => {
        const store = useWebStore.getState();
        if (options.select && authorized(userId, deviceId, sessionId) && scopes.get(key) === scope && store.selectedDeviceId === deviceId && store.selectedSessionId === sessionId) {
            const messages = store.messagesBySessionKey[key];
            if (messages && scope.cursor) store.setMessages(messages);
        }
    };
    if (!snapshot || !/^[A-Za-z0-9_-]{16,128}$/.test(snapshot.epoch) || !Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 0
        || (snapshot.status !== "busy" && snapshot.status !== "idle") || !Array.isArray(snapshot.messages)
        || (options.request && (!captured || captured.scope !== scope || captured.generation !== scope.generation
            || (previous?.epoch !== snapshot.epoch && captured.revision !== scope.revision)))
        || (previous?.epoch === snapshot.epoch && (previous.sequence > snapshot.sequence
            || (previous.sequence === snapshot.sequence && (!captured || captured.eventRevision !== scope.eventRevision || captured.order <= scope.requestOrder))))) {
        // 同一内容修订号的新事件（例如 message_start 产生的空增量）不改变缓存，
        // 但事件编号已经前进。必须记录它，否则下一个事件会被误判为漏事件，触发
        // 一次永远追不上的权威历史修复。
        if (!captured && snapshot?.eventId !== undefined && previous?.epoch === snapshot.epoch && previous.sequence === snapshot.sequence) {
            scope.lastEventId = Math.max(scope.lastEventId ?? 0, snapshot.eventId);
        }
        select();
        return false;
    }
    // 增量先删除 removals，再按 id 合并；整窗替换忽略 removals。
    const retained = options.append && snapshot.removals?.length
        ? messageBundles(key).filter((message) => !snapshot.removals!.includes(message.info.id))
        : messageBundles(key);
    const messages = options.append
        ? mergeMessageBundles(retained, piChatMessagesToBundles(snapshot.messages, lastUserId(retained)), snapshot.patchStream)
        : piChatMessagesToBundles(snapshot.messages);
    if (previous?.epoch !== snapshot.epoch) scope.revision++;
    // Same-cursor HTTP reads can repair resyncs or observe unsubscribed changes.
    // Order those reads by request start, but never across a newer SSE write.
    if (captured) scope.requestOrder = Math.max(scope.requestOrder, captured.order);
    else scope.eventRevision++;
    const nextCursor = { epoch: snapshot.epoch, sequence: snapshot.sequence, status: snapshot.status };
    scope.cursor = nextCursor;
    // 事件编号在同一 epoch 内只增不减；bridge 重启会换 epoch 并从 1 重新计数。
    if (snapshot.eventId !== undefined) {
        scope.lastEventId = previous?.epoch === snapshot.epoch
            ? Math.max(scope.lastEventId ?? 0, snapshot.eventId)
            : snapshot.eventId;
    }
    if (snapshot.patchStream) {
        if (!options.append || previous?.epoch !== snapshot.epoch || !scope.patchMessages) scope.patchMessages = new Map();
        for (const id of snapshot.removals ?? []) scope.patchMessages.delete(id);
        for (const message of snapshot.messages) scope.patchMessages.set(message.id, message);
    } else if (captured || previous?.epoch !== snapshot.epoch) {
        scope.patchMessages = undefined;
    }
    // Publish the cursor before Zustand notifies cache subscribers, in the same synchronous commit.
    // null 或缺失都表示用量未知，删除旧值，避免展示过期数字。
    const currentUsage = useWebStore.getState().piContextUsageBySessionKey[key];
    const usageChanged = snapshot.patchStream && (currentUsage?.tokens !== snapshot.contextUsage?.tokens
        || currentUsage?.contextWindow !== snapshot.contextUsage?.contextWindow);
    if (options.append && snapshot.messages.length === 0 && !snapshot.removals?.length && !usageChanged) {
        // 没有新消息时只推进 cursor 与锚点，避免无意义的整段写入。
        scope.anchor = syncAnchor(messageBundles(key), snapshot.status);
        if (options.select) select();
        return true;
    }
    useWebStore.getState().setSessionMessageCache(key, messages, snapshot.contextUsage ?? null);
    if (!authorized(userId, deviceId, sessionId) || scopes.get(key) !== scope) return false;
    // 用已落库的规范化结果计算锚点，保证与界面顺序一致。
    scope.anchor = syncAnchor(messageBundles(key), snapshot.status);
    if (scope.cursor !== nextCursor) {
        select();
        return false;
    }
    const store = useWebStore.getState();
    if (options.select && store.selectedDeviceId === deviceId && store.selectedSessionId === sessionId) store.setMessages(messageBundles(key));
    return true;
}

function lastUserId(messages: MessageBundle[]): string | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.info.role === "user") return messages[index].info.id;
    }
    return undefined;
}

// 增量读取：先读本地锚点，再只请求锚点之后的消息。调用方负责在提交前做
// 自己的授权与代际检查。
export type PiChatHistoryLoad = {
    history: PiChatHistory;
    request: PiChatRequest;
    append: boolean;
};

export async function fetchPiChatHistoryDelta(
    userId: string,
    deviceId: string,
    sessionId: string,
    options: { signal?: AbortSignal; request?: PiChatRequest } = {},
): Promise<PiChatHistoryLoad | undefined> {
    // 保持与旧路径相同的请求时机：授权由提交阶段统一校验。
    const request = options.request ?? capturePiChatRequest(userId, deviceId, sessionId);
    // 只有本地仍持有锚点时才请求增量；否则必须整窗拉取。
    const candidate = getPiChatAnchor(userId, deviceId, sessionId);
    const anchor = candidate && messageBundles(sessionKey(deviceId, sessionId)).some((message) => message.info.id === candidate)
        ? candidate
        : undefined;
    const history = await listPiChatHistory(deviceId, sessionId, {
        signal: options.signal,
        ...(anchor ? { afterMessageId: anchor } : {}),
    });
    // 只有 bridge 确认锚点存在且未被截断时才追加；否则整窗替换。
    const append = Boolean(anchor) && history.anchorFound === true && history.truncated !== true;
    return { history, request, append };
}

export function commitPiChatHistoryResult(
    userId: string,
    deviceId: string,
    sessionId: string,
    loaded: PiChatHistoryLoad,
    options: { select?: boolean } = {},
): boolean {
    return commitPiChatSnapshot(userId, deviceId, sessionId, {
        epoch: loaded.history.cursor.epoch,
        sequence: loaded.history.cursor.sequence,
        status: loaded.history.status,
        messages: loaded.history.messages,
        contextUsage: loaded.history.contextUsage,
        eventId: loaded.history.eventId,
        patchStream: loaded.history.patchStream,
    }, { request: loaded.request, select: options.select, append: loaded.append });
}


// Invalidate opaque tokens as well as cursors. Call on resource scope loss before accepting new work.
export function clearPiChatCache(userId?: string, deviceId?: string, sessionId?: string): void {
    for (const [key, scope] of scopes) {
        if ((!userId || scope.userId === userId) && (!deviceId || scope.deviceId === deviceId) && (!sessionId || scope.sessionId === sessionId)) scopes.delete(key);
    }
}

export function prunePiChatScopes(userId: string, allows: (deviceId: string, sessionId: string) => boolean): void {
    for (const [key, scope] of scopes) {
        if (scope.userId === userId && !allows(scope.deviceId, scope.sessionId)) scopes.delete(key);
    }
}

useWebStore.subscribe((state, previous) => {
    if (state.currentUserId !== previous.currentUserId) {
        clearPiChatCache();
        // 用量是账号范围内的历史数据，换账号时必须丢弃。
        useWebStore.setState({ piContextUsageBySessionKey: {} });
    } else {
        for (const [key, scope] of scopes) {
            if (!authorized(scope.userId, scope.deviceId, scope.sessionId)) scopes.delete(key);
            else if (previous.messagesBySessionKey[key] && !state.messagesBySessionKey[key]) {
                // Capacity eviction is not revocation; mounted streams keep their identity.
                scope.cursor = undefined;
                scope.patchMessages = undefined;
                // 本地消息已不在，旧锚点失效；下一次必须整窗拉取。
                scope.anchor = undefined;
                scope.generation++;
            }
        }
    }
});

subscribeToIndexedDbPurgeSignals((signal) => {
    if ("ownerUserId" in signal && signal.ownerUserId) return;
    if (signal.scope === "global") clearPiChatCache();
    else if (signal.scope === "device") clearPiChatCache(undefined, signal.deviceId);
    else if (signal.scope === "session") clearPiChatCache(undefined, signal.deviceId, signal.sessionId);
});
