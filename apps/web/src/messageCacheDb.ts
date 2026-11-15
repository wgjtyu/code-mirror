import { MessageBundle } from "./api";
import {
  canUseIndexedDB,
  DELETED_DEVICES_STORE,
  DELETED_GLOBAL_STORE,
  DELETED_SESSIONS_STORE,
  GLOBAL_SCOPE_KEY,
  highResNow,
  openMirrorStateDB,
  restoreIndexedDbDeviceState,
  restoreIndexedDbSessionState,
  SESSION_MESSAGES_STORE,
  SESSION_MESSAGES_UPDATED_AT_INDEX,
  IndexedDbPurgeSignal,
  publishIndexedDbPurgeSignal,
  subscribeToIndexedDbPurgeSignals,
  withCodeMirrorStore,
} from "./indexedDbStorage";
import { canonicalMessageOrder } from "./messageReducers";
import { createdTimeValue } from "./messageUtils";

export const PERSISTED_SESSION_MESSAGE_LIMIT = 500;
// 内存里保留的会话数必须同时受 store 和 readableSnapshots 限制。后者只在
// 显式删除或 purge 时释放，长期浏览大量会话会保留它们的历史负载。
export const SESSION_MESSAGE_CACHE_LIMIT = 40;
export const READABLE_SESSION_MESSAGE_CACHE_LIMIT = 12;
export const SESSION_MESSAGE_PERSIST_DEBOUNCE_MS = 500;
export const SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS = 60_000;

export const SESSION_MESSAGES_STORE_NAME = SESSION_MESSAGES_STORE;
export const SESSION_MESSAGES_UPDATED_AT_INDEX_NAME =
  SESSION_MESSAGES_UPDATED_AT_INDEX;

type SessionMessagesRecord = {
  key: string;
  messages: MessageBundle[];
  updatedAt: number;
  opCreatedAt?: number;
};

type PendingResolver = () => void;

const pendingSnapshots = new Map<string, MessageBundle[]>();
const readableSnapshots = new Map<string, MessageBundle[]>();
const readableOpTimestamps = new Map<string, number>();
const pendingOpTimestamps = new Map<string, number>();
const pendingResolvers = new Map<string, PendingResolver[]>();
const invalidationGeneration = new Map<string, number>();
const acceptedWriteGeneration = new Map<string, number>();
const deviceInvalidationGeneration = new Map<string, number>();
const pendingDestructiveKeys = new Set<string>();
const pendingDestructiveDevices = new Set<string>();
let globalInvalidationGeneration = 0;
let globalDestructivePending = false;
let lastKnownGlobalMarker: number | undefined;

subscribeToIndexedDbPurgeSignals(handlePurgeSignal);

let writerChain: Promise<unknown> = Promise.resolve();
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let lastPruneCompletedAt = 0;
let autoPruneScheduled = false;
let autoPruneTimer: ReturnType<typeof setTimeout> | undefined;

export async function getCachedSessionMessages(
  key: string,
): Promise<MessageBundle[]> {
  if (!key || !canUseIndexedDB()) return [];
  const deviceId = key.split(":", 1)[0] || "";
  if (globalDestructivePending || pendingDestructiveKeys.has(key) || pendingDestructiveDevices.has(deviceId)) return [];
  const readable = readableSnapshots.get(key);
  if (readable) {
    const readableOp = readableOpTimestamps.get(key);
    const known = lastKnownGlobalMarker;
    if (known !== undefined && known > 0 && readableOp !== undefined && readableOp <= known) {
      return [];
    }
    try {
      const globalMarker = await getGlobalMarker();
      if (globalMarker !== undefined) {
        lastKnownGlobalMarker = Math.max(lastKnownGlobalMarker ?? 0, globalMarker);
        if (readableOp !== undefined && readableOp <= globalMarker) return [];
      }
      return isolatedMessages(readable);
    } catch {
      return [];
    }
  }
  const generation = invalidationGeneration.get(key) || 0;
  const globalGeneration = globalInvalidationGeneration;
  const deviceGeneration = deviceInvalidationGeneration.get(deviceId) || 0;
  if (
    globalGeneration > 0 ||
    deviceGeneration > 0
  ) {
    const accepted = acceptedWriteGeneration.get(key);
    if (accepted !== undefined && accepted !== globalGeneration + deviceGeneration)
      return [];
  }
  try {
    const record = await readSessionMessagesRecord(key);
    if ((invalidationGeneration.get(key) || 0) !== generation
      || globalInvalidationGeneration !== globalGeneration
      || (deviceInvalidationGeneration.get(deviceId) || 0) !== deviceGeneration) return [];
    if (record === undefined) return isolatedMessages([]);
    const globalMarker = await getGlobalMarker();
    if (globalMarker !== undefined) {
      lastKnownGlobalMarker = Math.max(lastKnownGlobalMarker ?? 0, globalMarker);
      const opTime = record.opCreatedAt;
      if (opTime === undefined) return [];
      if (opTime <= globalMarker) return [];
    }
    // No durable marker observed on this read: leave the cache undefined
    // so the readable path rechecks next time. Caching 0 would let a
    // future durable global marker inserted without a signal be missed.
    return isolatedMessages(normalizeMessages(record.messages));
  } catch {
    return [];
  }
}

// 按最近写入时间淘汰 readableSnapshots。被淘汰的会话仍可从 IndexedDB 异步读取。
function pruneReadableSnapshots(limit: number): void {
  if (readableSnapshots.size <= limit) return;
  const keys = Array.from(readableSnapshots.keys()).sort(
    (left, right) => (readableOpTimestamps.get(left) ?? 0) - (readableOpTimestamps.get(right) ?? 0),
  );
  for (const key of keys.slice(0, readableSnapshots.size - limit)) {
    readableSnapshots.delete(key);
    readableOpTimestamps.delete(key);
  }
}

export function setCachedSessionMessages(
  key: string,
  messages: MessageBundle[],
): Promise<void> {
  if (!key || !canUseIndexedDB()) return Promise.resolve();
  const deviceId = key.split(":", 1)[0] || "";
  if (globalDestructivePending || pendingDestructiveKeys.has(key) || pendingDestructiveDevices.has(deviceId)) return Promise.resolve();
  const snapshot = normalizeMessages(messages).slice(
    -PERSISTED_SESSION_MESSAGE_LIMIT,
  );
  const opCreatedAt = highResNow();
  const promise = new Promise<void>((resolve) => {
    let resolvers = pendingResolvers.get(key);
    if (!resolvers) {
      resolvers = [];
      pendingResolvers.set(key, resolvers);
    }
    resolvers.push(() => resolve());
    pendingSnapshots.set(key, snapshot);
    readableSnapshots.set(key, snapshot);
    readableOpTimestamps.set(key, opCreatedAt);
    pruneReadableSnapshots(READABLE_SESSION_MESSAGE_CACHE_LIMIT);
    pendingOpTimestamps.set(key, opCreatedAt);
    acceptedWriteGeneration.set(
      key,
      globalInvalidationGeneration +
        (deviceInvalidationGeneration.get(deviceId) || 0),
    );
    scheduleFlush();
  });
  return promise;
}

export async function deleteCachedSessionMessages(
  key: string,
  tombstoneCreatedAt = highResNow(),
): Promise<void> {
  if (!key) return;
  const deviceId = key.split(":", 1)[0] || "";
  const sessionId =
    key.length > deviceId.length + 1 ? key.slice(deviceId.length + 1) : "";
  pendingDestructiveKeys.add(key);
  invalidateKey(key);
  const pending = pendingResolvers.get(key) || [];
  pendingResolvers.delete(key);
  pendingSnapshots.delete(key);
  pendingOpTimestamps.delete(key);
  readableSnapshots.delete(key);
  readableOpTimestamps.delete(key);
  // Authorization revocation broadcasts (deviceId, sessionId) so other tabs
  // immediately invalidate their pending/readable/in-flight message caches and
  // strip the session from their Zustand and hook-visible resource state. The
  // store subscriber reacts idempotently, so this cannot loop back into another
  // purge. The signal is published only AFTER the durable tombstone transaction
  // commits, so a failed transaction does not falsely announce success. The
  // signal carries the same purgeAt the tombstone recorded so subscribers can
  // compare it against their mounted revision (see usePromptAttachmentDraft).
  try {
    if (canUseIndexedDB()) {
      await runDestructiveWriterChain(() =>
        deleteSessionRecord(key, deviceId, tombstoneCreatedAt),
      );
    }
    if (deviceId && sessionId) {
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId,
        sessionId,
        purgeAt: tombstoneCreatedAt,
      });
    }
  } finally {
    pendingDestructiveKeys.delete(key);
    for (const resolve of pending) resolve();
  }
}

export async function deleteCachedDeviceSessionMessages(
  deviceId: string,
  tombstone = true,
  tombstoneCreatedAt = highResNow(),
): Promise<string[]> {
  if (!deviceId || !canUseIndexedDB()) return [];
  pendingDestructiveDevices.add(deviceId);
  deviceInvalidationGeneration.set(deviceId, (deviceInvalidationGeneration.get(deviceId) || 0) + 1);
  // A device purge broadcasts (deviceId) so other tabs immediately invalidate
  // their caches and strip the device from their Zustand and resource state,
  // synchronously before the durable device tombstone transaction commits. The
  // subscribers react idempotently, so this cannot loop back into another purge.
  // The signal is published only AFTER the durable tombstone transaction
  // commits so a failed transaction does not falsely announce success, and it
  // carries the same purgeAt the tombstone recorded so subscribers can compare
  // it against their mounted revision (see usePromptAttachmentDraft).
  const prefix = `${deviceId}:`;
  const pending = Array.from(pendingResolvers.entries())
    .filter(([key]) => key.startsWith(prefix))
    .flatMap(([, resolvers]) => resolvers);
  const pendingSessionIds = Array.from(pendingSnapshots.keys())
    .filter((key) => key.startsWith(prefix) && key.length > prefix.length)
    .map((key) => key.slice(prefix.length));
  for (const key of Array.from(pendingResolvers.keys())) {
    if (key.startsWith(prefix)) {
      invalidateKey(key);
      pendingResolvers.delete(key);
    }
  }
  for (const key of Array.from(pendingSnapshots.keys())) {
    if (key.startsWith(prefix)) pendingSnapshots.delete(key);
  }
  for (const key of Array.from(pendingOpTimestamps.keys())) {
    if (key.startsWith(prefix)) pendingOpTimestamps.delete(key);
  }
  for (const key of Array.from(readableSnapshots.keys())) {
    if (key.startsWith(prefix)) readableSnapshots.delete(key);
  }
  for (const key of Array.from(readableOpTimestamps.keys())) {
    if (key.startsWith(prefix)) readableOpTimestamps.delete(key);
  }
  try {
    const durableSessionIds = await runDestructiveWriterChain(() =>
      deleteDeviceRecords(prefix, tombstone, tombstoneCreatedAt),
    );
    if (tombstone) {
      publishIndexedDbPurgeSignal({
        scope: "device",
        deviceId,
        purgeAt: tombstoneCreatedAt,
      });
    }
    return Array.from(
      new Set([...pendingSessionIds, ...(durableSessionIds || [])]),
    );
  } finally {
    pendingDestructiveDevices.delete(deviceId);
    // A failed destructive transaction must not strand callers waiting on a
    // snapshot that was intentionally canceled before the transaction began.
    for (const resolve of pending) resolve();
  }
}

export async function restoreCachedDeviceSessionMessages(
  deviceId: string,
  authoritativeListStartedAt: number,
): Promise<boolean> {
  const eligible = await restoreIndexedDbDeviceState(
    deviceId,
    authoritativeListStartedAt,
  );
  pendingDestructiveDevices.delete(deviceId);
  deviceInvalidationGeneration.set(
    deviceId,
    (deviceInvalidationGeneration.get(deviceId) || 0) + 1,
  );
  return eligible;
}

// A session returned by an authoritative resource list is authorized again.
// Removing its tombstone lets its message cache writer resume. Returns whether
// the authoritative response that started at T is allowed to remove the
// tombstone: false means a newer tombstone must keep the session filtered.
export async function restoreCachedSessionMessages(
  deviceId: string,
  sessionId: string,
  authoritativeListStartedAt: number,
): Promise<boolean> {
  if (!deviceId || !sessionId) return true;
  const eligible = await restoreIndexedDbSessionState(
    deviceId,
    sessionId,
    authoritativeListStartedAt,
  );
  const key = `${deviceId}:${sessionId}`;
  pendingDestructiveKeys.delete(key);
  invalidateKey(key);
  return eligible;
}

export async function clearCachedSessionMessages(): Promise<void> {
  if (!canUseIndexedDB()) return;
  const tombstoneCreatedAt = highResNow();
  globalDestructivePending = true;
  try {
    await runDestructiveWriterChain(() =>
      clearSessionMessageCache(tombstoneCreatedAt),
    );
    publishIndexedDbPurgeSignal({ scope: "message-cache-clear", purgeAt: tombstoneCreatedAt });
  } finally {
    globalDestructivePending = false;
  }
}

function handlePurgeSignal(signal: IndexedDbPurgeSignal): void {
  if (signal.scope === "global" || signal.scope === "message-cache-clear") {
    globalInvalidationGeneration++;
    if (typeof signal.purgeAt === "number" && Number.isFinite(signal.purgeAt) && signal.purgeAt > 0) {
      lastKnownGlobalMarker = Math.max(lastKnownGlobalMarker ?? 0, signal.purgeAt);
    }
    for (const key of readableSnapshots.keys()) invalidateKey(key);
    settlePendingWrites();
    pendingSnapshots.clear();
    pendingOpTimestamps.clear();
    readableSnapshots.clear();
    readableOpTimestamps.clear();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    return;
  }
  if (signal.scope === "session") {
    const key = `${signal.deviceId}:${signal.sessionId}`;
    invalidateKey(key);
    settleKey(key);
    pendingSnapshots.delete(key);
    pendingOpTimestamps.delete(key);
    readableSnapshots.delete(key);
    readableOpTimestamps.delete(key);
    return;
  }
  if (signal.scope === "device") {
    const prefix = `${signal.deviceId}:`;
    deviceInvalidationGeneration.set(
      signal.deviceId,
      (deviceInvalidationGeneration.get(signal.deviceId) || 0) + 1,
    );
    for (const key of readableSnapshots.keys())
      if (key.startsWith(prefix)) invalidateKey(key);
    settlePendingWrites(signal.deviceId);
    for (const key of pendingSnapshots.keys())
      if (key.startsWith(prefix)) pendingSnapshots.delete(key);
    for (const key of pendingOpTimestamps.keys())
      if (key.startsWith(prefix)) pendingOpTimestamps.delete(key);
    for (const key of readableSnapshots.keys())
      if (key.startsWith(prefix)) readableSnapshots.delete(key);
    for (const key of readableOpTimestamps.keys())
      if (key.startsWith(prefix)) readableOpTimestamps.delete(key);
    return;
  }
  // project and other attachment-only scopes are ignored here: project
  // session messages are already invalidated by per-session purge signals
  // emitted alongside the project deletion.
}

function settleKey(key: string): void {
  const resolvers = pendingResolvers.get(key);
  if (!resolvers) return;
  pendingResolvers.delete(key);
  for (const resolve of resolvers) resolve();
}

function settlePendingWrites(deviceId?: string): void {
  for (const [key, resolvers] of pendingResolvers) {
    if (deviceId && !key.startsWith(`${deviceId}:`)) continue;
    pendingResolvers.delete(key);
    for (const resolve of resolvers) resolve();
  }
}

function invalidateKey(key: string): void {
  invalidationGeneration.set(key, (invalidationGeneration.get(key) || 0) + 1);
}

export type CachedSessionMessageStats = {
  available: boolean;
  messageCount: number;
  sizeBytes: number;
};

// getCachedSessionMessageStats 返回一个会话在 Web IndexedDB 缓存中的消息条数和
// 序列化后的近似字节数。大小按缓存恢复出的 JSON 计，不含 IndexedDB 自身开销。
export async function getCachedSessionMessageStats(
  key: string,
): Promise<CachedSessionMessageStats> {
  if (!key || !canUseIndexedDB()) {
    return { available: false, messageCount: 0, sizeBytes: 0 };
  }
  try {
    const messages = await getCachedSessionMessages(key);
    return {
      available: true,
      messageCount: messages.length,
      sizeBytes: new TextEncoder().encode(JSON.stringify(messages)).byteLength,
    };
  } catch {
    return { available: false, messageCount: 0, sizeBytes: 0 };
  }
}

export type CachedSessionMessageSummary = {
  key: string;
  deviceId: string;
  sessionId: string;
  messageCount: number;
  sizeBytes: number;
  updatedAt: number;
};

// listCachedSessionMessageSummaries 列出每个会话的缓存条数与近似字节数。
// 明细视图只需要轻量摘要，不返回完整消息内容。
export async function listCachedSessionMessageSummaries(): Promise<{
  available: boolean;
  items: CachedSessionMessageSummary[];
}> {
  if (!canUseIndexedDB()) return { available: false, items: [] };
  try {
    const records = await withCodeMirrorStore<SessionMessagesRecord[]>(
      SESSION_MESSAGES_STORE,
      "readonly",
      (store) => store.getAll(),
    );
    const items = records.map((record) => {
      const messages = normalizeMessages(record.messages);
      const separator = record.key.indexOf(":");
      return {
        key: record.key,
        deviceId: separator >= 0 ? record.key.slice(0, separator) : "",
        sessionId: separator >= 0 ? record.key.slice(separator + 1) : record.key,
        messageCount: messages.length,
        sizeBytes: new TextEncoder().encode(JSON.stringify(messages)).byteLength,
        updatedAt: Number(record.updatedAt) || 0,
      };
    });
    return { available: true, items };
  } catch {
    return { available: false, items: [] };
  }
}

export async function getSessionMessageCacheStats() {
  if (!canUseIndexedDB())
    return { available: false, sessionCount: 0, messageCount: 0, updatedAt: 0 };
  try {
    const records = await withCodeMirrorStore<SessionMessagesRecord[]>(
      SESSION_MESSAGES_STORE,
      "readonly",
      (store) => store.getAll(),
    );
    return records.reduce(
      (stats, record) => ({
        available: true,
        sessionCount: stats.sessionCount + 1,
        messageCount:
          stats.messageCount + normalizeMessages(record.messages).length,
        updatedAt: Math.max(stats.updatedAt, record.updatedAt || 0),
      }),
      { available: true, sessionCount: 0, messageCount: 0, updatedAt: 0 },
    );
  } catch {
    return { available: false, sessionCount: 0, messageCount: 0, updatedAt: 0 };
  }
}

export async function pruneCachedSessionMessages(
  limit: number = SESSION_MESSAGE_CACHE_LIMIT,
): Promise<void> {
  if (!canUseIndexedDB()) return;
  await runOnWriterChain(() => runPrune(limit));
}

export async function flushPendingMessageCacheWrites(): Promise<void> {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  flushPendingWrites();
  await writerChain;
}

export function cancelPendingMessageCacheAutoPrune(): void {
  if (autoPruneTimer) {
    // Prune timer hasn't fired yet: clear it so the IDB transaction never starts.
    clearTimeout(autoPruneTimer);
    autoPruneTimer = undefined;
    autoPruneScheduled = false;
    return;
  }
  // Prune already running. We can't abort an IndexedDB transaction from here;
  // let it finish and release the flag itself.
}

function scheduleFlush(): void {
  // Fixed coalescing window. The first write in a quiet period arms the timer;
  // subsequent writes within the window just replace per-key snapshots without
  // resetting it. This bounds the staleness of any single key to the window
  // length even under a continuous burst — no silent write starvation.
  if (debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    flushPendingWrites();
  }, SESSION_MESSAGE_PERSIST_DEBOUNCE_MS);
}

function flushPendingWrites(): void {
  if (pendingSnapshots.size === 0) return;
  const batch = Array.from(pendingSnapshots.entries());
  const batchOpTimestamps = new Map(
    batch.map(([key]) => [key, pendingOpTimestamps.get(key) || Date.now()]),
  );
  const batchGlobalGeneration = globalInvalidationGeneration;
  const batchKeyGenerations = new Map(
    batch.map(([key]) => [key, invalidationGeneration.get(key) || 0]),
  );
  const batchDeviceGenerations = new Map(
    batch.map(([key]) => [key, deviceInvalidationGeneration.get(key.split(":", 1)[0] || "") || 0]),
  );
  pendingSnapshots.clear();
  pendingOpTimestamps.clear();
  const resolverBuckets = new Map<string, PendingResolver[]>();
  for (const [key] of batch) {
    const list = pendingResolvers.get(key);
    pendingResolvers.delete(key);
    if (list && list.length > 0) resolverBuckets.set(key, list);
  }
  writerChain = writerChain
    .then(async () => {
      let wrote = false;
      for (const [key, messages] of batch) {
        const opCreatedAt = batchOpTimestamps.get(key) || 0;
        const record: SessionMessagesRecord = {
          key,
          messages,
          updatedAt: Date.now(),
          opCreatedAt,
        };
        try {
          const deviceId = key.split(":", 1)[0] || "";
          if (
            batchGlobalGeneration === globalInvalidationGeneration &&
            batchDeviceGenerations.get(key) ===
              (deviceInvalidationGeneration.get(deviceId) || 0) &&
            batchKeyGenerations.get(key) === (invalidationGeneration.get(key) || 0)
          ) {
            if (await putSessionMessagesIfActive(record)) wrote = true;
          }
        } catch {
          // Best-effort persistence: the live store already holds the latest snapshot.
          // We swallow IDB errors so fire-and-forget callers never see unhandled rejections
          // and the writer queue stays alive for subsequent writes.
        }
        if (readableSnapshots.get(key) === messages) {
          readableSnapshots.delete(key);
          readableOpTimestamps.delete(key);
        }
        const list = resolverBuckets.get(key);
        if (list) {
          for (const resolve of list) resolve();
          resolverBuckets.delete(key);
        }
      }
      if (wrote) scheduleAutoPrune();
    })
    .catch(() => undefined);
}

function runOnWriterChain<T>(task: () => Promise<T>): Promise<T | undefined> {
  const next = writerChain.then(task).catch(() => undefined);
  writerChain = next;
  return next;
}

// Cleanup must fail visibly, but a failed cleanup must not poison later ordinary writes.
function runDestructiveWriterChain<T>(task: () => Promise<T>): Promise<T> {
  const result = writerChain.then(task);
  writerChain = result.catch(() => undefined);
  return result;
}

async function deleteDeviceRecords(
  prefix: string,
  tombstone: boolean,
  tombstoneCreatedAt: number,
): Promise<string[]> {
  const db = await openMirrorStateDB();
  return new Promise<string[]>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_DEVICES_STORE],
      "readwrite",
    );
    const store = transaction.objectStore(SESSION_MESSAGES_STORE);
    if (tombstone) {
      const deviceTombStore = transaction.objectStore(DELETED_DEVICES_STORE);
      const deviceTombReq = deviceTombStore.get(prefix.slice(0, -1));
      deviceTombReq.onsuccess = () => {
        const existing = deviceTombReq.result as { createdAt?: number } | undefined;
        if (!existing || (existing.createdAt || 0) < tombstoneCreatedAt) {
          deviceTombStore.put({ createdAt: tombstoneCreatedAt }, prefix.slice(0, -1));
        }
      };
      deviceTombReq.onerror = () =>
        settle(deviceTombReq.error || new Error("IndexedDB device tombstone read failed"));
    }
    const sessionIds: string[] = [];
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(sessionIds);
    };
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const key = String(cursor.key);
      if (key.startsWith(prefix)) {
        sessionIds.push(key.slice(prefix.length));
        cursor.delete();
      }
      cursor.continue();
    };
    request.onerror = () =>
      settle(request.error || new Error("IndexedDB cursor failed"));
    // Per-session tombstones for this device MUST be preserved across a device
    // purge: an older queued device purge can otherwise erase a newer
    // concurrent session tombstone and let a stale session write resurrect
    // after the device wipe. The device tombstone above already covers
    // device-wide cleanup while it is present; restoring that session (via
    // restoreCachedSessionMessages against an authoritative list) will lift
    // the session tombstone if and only if the list started after it.
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB transaction aborted"));
  });
}

async function deleteSessionRecord(
  key: string,
  deviceId: string,
  tombstoneCreatedAt: number,
): Promise<void> {
  const db = await openMirrorStateDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_SESSIONS_STORE],
      "readwrite",
    );
    transaction.objectStore(SESSION_MESSAGES_STORE).delete(key);
    let settled = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve();
    };
    if (deviceId) {
      const tombStore = transaction.objectStore(DELETED_SESSIONS_STORE);
      const tombReq = tombStore.get(key);
      tombReq.onsuccess = () => {
        const existing = tombReq.result as { createdAt?: number } | undefined;
        if (!existing || (existing.createdAt || 0) < tombstoneCreatedAt) {
          tombStore.put({ createdAt: tombstoneCreatedAt }, key);
        }
      };
      tombReq.onerror = () =>
        settle(tombReq.error || new Error("IndexedDB session tombstone read failed"));
    }
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB session cache delete failed"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB session cache delete aborted"));
  });
}

async function putSessionMessagesIfActive(
  record: SessionMessagesRecord,
): Promise<boolean> {
  const deviceId = record.key.split(":", 1)[0];
  if (!deviceId) return false;
  const db = await openMirrorStateDB();
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_DEVICES_STORE, DELETED_SESSIONS_STORE, DELETED_GLOBAL_STORE],
      "readwrite",
    );
    const deleted = transaction
      .objectStore(DELETED_DEVICES_STORE)
      .get(deviceId);
    const deletedSession = transaction
      .objectStore(DELETED_SESSIONS_STORE)
      .get(record.key);
    const deletedGlobal = transaction
      .objectStore(DELETED_GLOBAL_STORE)
      .get(GLOBAL_SCOPE_KEY);
    let wrote = false;
    let deviceChecked = false;
    let sessionChecked = false;
    let globalChecked = false;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(wrote);
    };
    const write = () => {
      if (!deviceChecked || !sessionChecked || !globalChecked) return;
      if (deleted.result !== undefined) return;
      if (deletedSession.result !== undefined) return;
      const globalTomb = deletedGlobal.result as { createdAt?: number } | undefined;
      const opTime = record.opCreatedAt ?? record.updatedAt;
      if (globalTomb && typeof globalTomb.createdAt === "number" && globalTomb.createdAt >= opTime) {
        return;
      }
      transaction.objectStore(SESSION_MESSAGES_STORE).put(record);
      wrote = true;
    };
    deleted.onsuccess = () => {
      deviceChecked = true;
      write();
    };
    deleted.onerror = () =>
      settle(deleted.error || new Error("IndexedDB tombstone lookup failed"));
    deletedSession.onsuccess = () => {
      sessionChecked = true;
      write();
    };
    deletedSession.onerror = () =>
      settle(
        deletedSession.error || new Error("IndexedDB session tombstone lookup failed"),
      );
    deletedGlobal.onsuccess = () => {
      globalChecked = true;
      write();
    };
    deletedGlobal.onerror = () =>
      settle(
        deletedGlobal.error || new Error("IndexedDB global tombstone lookup failed"),
      );
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB transaction aborted"));
  });
}

async function runPrune(limit: number): Promise<void> {
  const safeLimit = Math.max(0, limit);
  if (!canUseIndexedDB()) return;
  try {
    const db = await openMirrorStateDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(SESSION_MESSAGES_STORE, "readwrite");
      const store = transaction.objectStore(SESSION_MESSAGES_STORE);
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        db.close();
        if (error) reject(error);
        else resolve();
      };
      const countRequest = store.count();
      countRequest.onsuccess = () => {
        if (settled) return;
        const excess = (countRequest.result || 0) - safeLimit;
        if (excess <= 0) return;
        const cursorRequest = store
          .index(SESSION_MESSAGES_UPDATED_AT_INDEX)
          .openCursor();
        let removed = 0;
        cursorRequest.onsuccess = () => {
          if (settled) return;
          const cursor = cursorRequest.result;
          if (!cursor || removed >= excess) return;
          cursor.delete();
          removed += 1;
          cursor.continue();
        };
      };
      transaction.oncomplete = () => settle();
      transaction.onerror = () =>
        settle(
          transaction.error || new Error("IndexedDB prune transaction failed"),
        );
      transaction.onabort = () =>
        settle(
          transaction.error || new Error("IndexedDB prune transaction aborted"),
        );
    });
    lastPruneCompletedAt = Date.now();
  } catch {
    // Pruning is best-effort; stale entries can be removed on a later write.
  }
}

function scheduleAutoPrune(): void {
  if (autoPruneScheduled) return;
  autoPruneScheduled = true;
  const elapsed = Date.now() - lastPruneCompletedAt;
  const delay =
    elapsed >= SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS
      ? 0
      : SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS - elapsed;
  autoPruneTimer = setTimeout(() => {
    autoPruneTimer = undefined;
    pruneCachedSessionMessages(SESSION_MESSAGE_CACHE_LIMIT)
      .catch(() => undefined)
      .finally(() => {
        autoPruneScheduled = false;
      });
  }, delay);
}

function normalizeMessages(value: unknown): MessageBundle[] {
  if (!Array.isArray(value)) return [];
  return canonicalMessageOrder(
    value.flatMap((message) => {
      if (
        !isObject(message) ||
        !isObject(message.info) ||
        typeof message.info.id !== "string" ||
        !message.info.id
      )
        return [];
      const createdTime =
        createdTimeValue(message.info.createdTime) ??
        createdTimeValue(message.info.time);
      if (createdTime === undefined) return [];
      return [
        {
          info: { ...message.info, id: message.info.id, createdTime },
          parts: Array.isArray(message.parts)
            ? message.parts.filter(isObject)
            : [],
        } as MessageBundle,
      ];
    }),
  ).slice(-PERSISTED_SESSION_MESSAGE_LIMIT);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isolatedMessages(messages: MessageBundle[]): MessageBundle[] {
  if (typeof structuredClone === "function") return structuredClone(messages);
  return JSON.parse(JSON.stringify(messages)) as MessageBundle[];
}

async function readSessionMessagesRecord(key: string): Promise<SessionMessagesRecord | undefined> {
  const db = await openMirrorStateDB();
  return new Promise<SessionMessagesRecord | undefined>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_GLOBAL_STORE],
      "readonly",
    );
    const recordReq = transaction.objectStore(SESSION_MESSAGES_STORE).get(key);
    let record: SessionMessagesRecord | undefined;
    let settled = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(record);
    };
    recordReq.onsuccess = () => {
      record = recordReq.result as SessionMessagesRecord | undefined;
    };
    recordReq.onerror = () =>
      settle(recordReq.error || new Error("IndexedDB session message read failed"));
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB session message read transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB session message read transaction aborted"));
  });
}

async function getGlobalMarker(): Promise<number | undefined> {
  const result = await withCodeMirrorStore<{ createdAt?: number } | undefined>(
    DELETED_GLOBAL_STORE,
    "readonly",
    (store) => store.get(GLOBAL_SCOPE_KEY),
  );
  if (result && typeof result.createdAt === "number" && Number.isFinite(result.createdAt)) {
    return result.createdAt;
  }
  return undefined;
}

async function clearSessionMessageCache(barrierCreatedAt: number): Promise<void> {
  const db = await openMirrorStateDB();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_GLOBAL_STORE],
      "readwrite",
    );
    transaction.objectStore(SESSION_MESSAGES_STORE).clear();
    const globalStore = transaction.objectStore(DELETED_GLOBAL_STORE);
    globalStore.get(GLOBAL_SCOPE_KEY).onsuccess = (event) => {
      const existing = (event.target as IDBRequest<{ createdAt?: number } | undefined>).result;
      if (!existing || (existing.createdAt || 0) < barrierCreatedAt) {
        globalStore.put({ createdAt: barrierCreatedAt }, GLOBAL_SCOPE_KEY);
      }
    };
    let settled = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve();
    };
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB clear transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB clear transaction aborted"));
  });
}
