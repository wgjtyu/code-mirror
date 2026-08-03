import { MessageBundle } from "./api";
import {
  canUseIndexedDB,
  DELETED_DEVICES_STORE,
  DELETED_SESSIONS_STORE,
  openCodeMirrorDB,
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
export const SESSION_MESSAGE_CACHE_LIMIT = 200;
export const SESSION_MESSAGE_PERSIST_DEBOUNCE_MS = 500;
export const SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS = 60_000;

export const SESSION_MESSAGES_STORE_NAME = SESSION_MESSAGES_STORE;
export const SESSION_MESSAGES_UPDATED_AT_INDEX_NAME =
  SESSION_MESSAGES_UPDATED_AT_INDEX;

type SessionMessagesRecord = {
  key: string;
  messages: MessageBundle[];
  updatedAt: number;
};

type PendingResolver = () => void;

const pendingSnapshots = new Map<string, MessageBundle[]>();
const readableSnapshots = new Map<string, MessageBundle[]>();
const pendingResolvers = new Map<string, PendingResolver[]>();
const invalidationGeneration = new Map<string, number>();
const acceptedWriteGeneration = new Map<string, number>();
const deviceInvalidationGeneration = new Map<string, number>();
const pendingDestructiveKeys = new Set<string>();
const pendingDestructiveDevices = new Set<string>();
let globalInvalidationGeneration = 0;
let globalDestructivePending = false;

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
  if (readable) return isolatedMessages(readable);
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
    const record = await withCodeMirrorStore<SessionMessagesRecord | undefined>(
      SESSION_MESSAGES_STORE,
      "readonly",
      (store) => store.get(key),
    );
    if ((invalidationGeneration.get(key) || 0) !== generation
      || globalInvalidationGeneration !== globalGeneration
      || (deviceInvalidationGeneration.get(deviceId) || 0) !== deviceGeneration) return [];
    return isolatedMessages(normalizeMessages(record?.messages));
  } catch {
    return [];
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
  const promise = new Promise<void>((resolve) => {
    let resolvers = pendingResolvers.get(key);
    if (!resolvers) {
      resolvers = [];
      pendingResolvers.set(key, resolvers);
    }
    resolvers.push(() => resolve());
    pendingSnapshots.set(key, snapshot);
    readableSnapshots.set(key, snapshot);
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
  tombstoneCreatedAt = Date.now(),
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
  readableSnapshots.delete(key);
  // Authorization revocation broadcasts (deviceId, sessionId) so other tabs
  // immediately invalidate their pending/readable/in-flight message caches and
  // strip the session from their Zustand and hook-visible resource state. The
  // store subscriber reacts idempotently, so this cannot loop back into another
  // purge. The signal is published even when IndexedDB is unavailable so
  // mounted same-tab and other-tab subscribers still remove the session.
  if (deviceId && sessionId) {
    publishIndexedDbPurgeSignal({ scope: "session", deviceId, sessionId });
  }
  try {
    if (canUseIndexedDB()) {
      await runDestructiveWriterChain(() =>
        deleteSessionRecord(key, deviceId, tombstoneCreatedAt),
      );
    }
  } finally {
    pendingDestructiveKeys.delete(key);
    for (const resolve of pending) resolve();
  }
}

export async function deleteCachedDeviceSessionMessages(
  deviceId: string,
  tombstone = true,
  tombstoneCreatedAt = Date.now(),
): Promise<string[]> {
  if (!deviceId || !canUseIndexedDB()) return [];
  pendingDestructiveDevices.add(deviceId);
  deviceInvalidationGeneration.set(deviceId, (deviceInvalidationGeneration.get(deviceId) || 0) + 1);
  // A device purge broadcasts (deviceId) so other tabs immediately invalidate
  // their caches and strip the device from their Zustand and resource state,
  // synchronously before the durable device tombstone transaction commits. The
  // subscribers react idempotently, so this cannot loop back into another purge.
  if (tombstone) {
    publishIndexedDbPurgeSignal({ scope: "device", deviceId });
  }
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
  for (const key of Array.from(readableSnapshots.keys())) {
    if (key.startsWith(prefix)) readableSnapshots.delete(key);
  }
  try {
    const durableSessionIds = await runDestructiveWriterChain(() =>
      deleteDeviceRecords(prefix, tombstone, tombstoneCreatedAt),
    );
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
  globalDestructivePending = true;
  publishIndexedDbPurgeSignal({ scope: "global" });
  readableSnapshots.clear();
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  try { await runOnWriterChain(() =>
    withCodeMirrorStore<undefined>(
      SESSION_MESSAGES_STORE,
      "readwrite",
      (store) => store.clear(),
    ),
  ); } finally {
    globalDestructivePending = false;
  }
}

function handlePurgeSignal(signal: IndexedDbPurgeSignal): void {
  if (signal.scope === "global") {
    globalInvalidationGeneration++;
    for (const key of readableSnapshots.keys()) invalidateKey(key);
    settlePendingWrites();
    pendingSnapshots.clear();
    readableSnapshots.clear();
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
    readableSnapshots.delete(key);
    return;
  }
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
  for (const key of readableSnapshots.keys())
    if (key.startsWith(prefix)) readableSnapshots.delete(key);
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
  const batchGlobalGeneration = globalInvalidationGeneration;
  const batchKeyGenerations = new Map(
    batch.map(([key]) => [key, invalidationGeneration.get(key) || 0]),
  );
  const batchDeviceGenerations = new Map(
    batch.map(([key]) => [key, deviceInvalidationGeneration.get(key.split(":", 1)[0] || "") || 0]),
  );
  pendingSnapshots.clear();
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
        const record: SessionMessagesRecord = {
          key,
          messages,
          updatedAt: Date.now(),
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
        if (readableSnapshots.get(key) === messages) readableSnapshots.delete(key);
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
  const db = await openCodeMirrorDB();
  return new Promise<string[]>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_DEVICES_STORE, DELETED_SESSIONS_STORE],
      "readwrite",
    );
    const store = transaction.objectStore(SESSION_MESSAGES_STORE);
    if (tombstone)
      transaction
        .objectStore(DELETED_DEVICES_STORE)
        .put({ createdAt: tombstoneCreatedAt }, prefix.slice(0, -1));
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
    // A device purge subsumes its per-session tombstones: the device tombstone
    // already blocks every write for that device.
    const tombstoneRequest = transaction
      .objectStore(DELETED_SESSIONS_STORE)
      .openCursor();
    tombstoneRequest.onsuccess = () => {
      const cursor = tombstoneRequest.result;
      if (!cursor) return;
      const key = String(cursor.key);
      if (key.startsWith(prefix)) cursor.delete();
      cursor.continue();
    };
    tombstoneRequest.onerror = () =>
      settle(
        tombstoneRequest.error || new Error("IndexedDB tombstone cursor failed"),
      );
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
  const db = await openCodeMirrorDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_SESSIONS_STORE],
      "readwrite",
    );
    transaction.objectStore(SESSION_MESSAGES_STORE).delete(key);
    if (deviceId) {
      transaction
        .objectStore(DELETED_SESSIONS_STORE)
        .put({ createdAt: tombstoneCreatedAt }, key);
    }
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(
        transaction.error || new Error("IndexedDB session cache delete failed"),
      );
    };
    transaction.onabort = () => {
      db.close();
      reject(
        transaction.error || new Error("IndexedDB session cache delete aborted"),
      );
    };
  });
}

async function putSessionMessagesIfActive(
  record: SessionMessagesRecord,
): Promise<boolean> {
  const deviceId = record.key.split(":", 1)[0];
  if (!deviceId) return false;
  const db = await openCodeMirrorDB();
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_DEVICES_STORE, DELETED_SESSIONS_STORE],
      "readwrite",
    );
    const deleted = transaction
      .objectStore(DELETED_DEVICES_STORE)
      .get(deviceId);
    const deletedSession = transaction
      .objectStore(DELETED_SESSIONS_STORE)
      .get(record.key);
    let wrote = false;
    let deviceChecked = false;
    let sessionChecked = false;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(wrote);
    };
    const write = () => {
      if (!deviceChecked || !sessionChecked) return;
      // Any tombstone value, including malformed legacy values, blocks writes:
      // a revoked device or revoked session must never be resurrected by an
      // older pending write.
      if (deleted.result === undefined && deletedSession.result === undefined) {
        transaction.objectStore(SESSION_MESSAGES_STORE).put(record);
        wrote = true;
      }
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
    const db = await openCodeMirrorDB();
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
