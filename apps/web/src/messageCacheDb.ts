import { MessageBundle } from "./api";
import {
  canUseIndexedDB,
  DELETED_DEVICES_STORE,
  openCodeMirrorDB,
  restoreIndexedDbDeviceState,
  SESSION_MESSAGES_STORE,
  SESSION_MESSAGES_UPDATED_AT_INDEX,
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
const pendingResolvers = new Map<string, PendingResolver[]>();

let writerChain: Promise<unknown> = Promise.resolve();
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let lastPruneCompletedAt = 0;
let autoPruneScheduled = false;
let autoPruneTimer: ReturnType<typeof setTimeout> | undefined;

export async function getCachedSessionMessages(
  key: string,
): Promise<MessageBundle[]> {
  if (!key || !canUseIndexedDB()) return [];
  try {
    const record = await withCodeMirrorStore<SessionMessagesRecord | undefined>(
      SESSION_MESSAGES_STORE,
      "readonly",
      (store) => store.get(key),
    );
    return normalizeMessages(record?.messages);
  } catch {
    return [];
  }
}

export function setCachedSessionMessages(
  key: string,
  messages: MessageBundle[],
): Promise<void> {
  if (!key || !canUseIndexedDB()) return Promise.resolve();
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
    scheduleFlush();
  });
  return promise;
}

export async function deleteCachedSessionMessages(key: string): Promise<void> {
  if (!key || !canUseIndexedDB()) return;
  const pending = pendingResolvers.get(key) || [];
  pendingResolvers.delete(key);
  pendingSnapshots.delete(key);
  await runOnWriterChain(() =>
    withCodeMirrorStore<undefined>(
      SESSION_MESSAGES_STORE,
      "readwrite",
      (store) => store.delete(key),
    ),
  );
  for (const resolve of pending) resolve();
}

export async function deleteCachedDeviceSessionMessages(
  deviceId: string,
  tombstone = true,
  tombstoneCreatedAt = Date.now(),
): Promise<string[]> {
  if (!deviceId || !canUseIndexedDB()) return [];
  const prefix = `${deviceId}:`;
  const pending = Array.from(pendingResolvers.entries())
    .filter(([key]) => key.startsWith(prefix))
    .flatMap(([, resolvers]) => resolvers);
  const pendingSessionIds = Array.from(pendingSnapshots.keys())
    .filter((key) => key.startsWith(prefix) && key.length > prefix.length)
    .map((key) => key.slice(prefix.length));
  for (const key of Array.from(pendingResolvers.keys())) {
    if (key.startsWith(prefix)) pendingResolvers.delete(key);
  }
  for (const key of Array.from(pendingSnapshots.keys())) {
    if (key.startsWith(prefix)) pendingSnapshots.delete(key);
  }
  try {
    const durableSessionIds = await runDestructiveWriterChain(() =>
      deleteDeviceRecords(prefix, tombstone, tombstoneCreatedAt),
    );
    return Array.from(
      new Set([...pendingSessionIds, ...(durableSessionIds || [])]),
    );
  } finally {
    // A failed destructive transaction must not strand callers waiting on a
    // snapshot that was intentionally canceled before the transaction began.
    for (const resolve of pending) resolve();
  }
}

export async function restoreCachedDeviceSessionMessages(
  deviceId: string,
  authoritativeListStartedAt: number,
): Promise<void> {
  await restoreIndexedDbDeviceState(deviceId, authoritativeListStartedAt);
}

export async function clearCachedSessionMessages(): Promise<void> {
  if (!canUseIndexedDB()) return;
  const allPending = Array.from(pendingResolvers.values()).flat();
  pendingResolvers.clear();
  pendingSnapshots.clear();
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  await runOnWriterChain(() =>
    withCodeMirrorStore<undefined>(
      SESSION_MESSAGES_STORE,
      "readwrite",
      (store) => store.clear(),
    ),
  );
  for (const resolve of allPending) resolve();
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
          if (await putSessionMessagesIfDeviceActive(record)) wrote = true;
        } catch {
          // Best-effort persistence: the live store already holds the latest snapshot.
          // We swallow IDB errors so fire-and-forget callers never see unhandled rejections
          // and the writer queue stays alive for subsequent writes.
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
  const db = await openCodeMirrorDB();
  return new Promise<string[]>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_DEVICES_STORE],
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
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB transaction aborted"));
  });
}

async function putSessionMessagesIfDeviceActive(
  record: SessionMessagesRecord,
): Promise<boolean> {
  const deviceId = record.key.split(":", 1)[0];
  if (!deviceId) return false;
  const db = await openCodeMirrorDB();
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(
      [SESSION_MESSAGES_STORE, DELETED_DEVICES_STORE],
      "readwrite",
    );
    const deleted = transaction
      .objectStore(DELETED_DEVICES_STORE)
      .get(deviceId);
    let wrote = false;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(wrote);
    };
    deleted.onsuccess = () => {
      // Any tombstone value, including malformed legacy values, blocks writes.
      if (deleted.result !== undefined) return;
      transaction.objectStore(SESSION_MESSAGES_STORE).put(record);
      wrote = true;
    };
    deleted.onerror = () =>
      settle(deleted.error || new Error("IndexedDB tombstone lookup failed"));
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
