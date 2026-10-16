import { isValidPiSessionId, supportsPi, type PiChatMessage, type PiContextUsage } from "./api";
import { subscribeToIndexedDbPurgeSignals } from "./indexedDbStorage";
import { piChatMessagesToBundles } from "./piEvent";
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
};
declare const requestBrand: unique symbol;
type PiChatRequest = { readonly [requestBrand]: true };
const scopes = new Map<string, Scope>();
const requests = new WeakMap<PiChatRequest, { scope: Scope; generation: number; revision: number; eventRevision: number; order: number }>();
let requestOrder = 0;

function authorized(userId: string, deviceId: string, sessionId: string): boolean {
    const store = useWebStore.getState();
    return Boolean(userId) && store.currentUserId === userId && isValidPiSessionId(sessionId)
        && store.devices.some((device) => device.id === deviceId && !device.revoked && supportsPi(device.backendKind));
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

export function commitPiChatSnapshot(
    userId: string,
    deviceId: string,
    sessionId: string,
    snapshot: { epoch: string; sequence: number; status: "busy" | "idle"; messages: PiChatMessage[]; contextUsage?: PiContextUsage | null },
    options: { request?: ReturnType<typeof capturePiChatRequest>; select?: boolean } = {},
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
        select();
        return false;
    }
    const messages = piChatMessagesToBundles(snapshot.messages);
    if (previous?.epoch !== snapshot.epoch) scope.revision++;
    // Same-cursor HTTP reads can repair resyncs or observe unsubscribed changes.
    // Order those reads by request start, but never across a newer SSE write.
    if (captured) scope.requestOrder = Math.max(scope.requestOrder, captured.order);
    else scope.eventRevision++;
    const nextCursor = { epoch: snapshot.epoch, sequence: snapshot.sequence, status: snapshot.status };
    scope.cursor = nextCursor;
    // Publish the cursor before Zustand notifies cache subscribers, in the same synchronous commit.
    // null 或缺失都表示用量未知，删除旧值，避免展示过期数字。
    useWebStore.getState().setSessionMessageCache(key, messages, snapshot.contextUsage ?? null);
    if (!authorized(userId, deviceId, sessionId) || scopes.get(key) !== scope) return false;
    if (scope.cursor !== nextCursor) {
        select();
        return false;
    }
    const store = useWebStore.getState();
    if (options.select && store.selectedDeviceId === deviceId && store.selectedSessionId === sessionId) store.setMessages(messages);
    return true;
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
