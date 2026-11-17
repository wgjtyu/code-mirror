import { StateStorage } from "zustand/middleware";
import { sanitizePersistedState } from "./deviceStatePurge";

const DB_NAME = "code-mirror-web-state";
const STORE_NAME = "kv";
const SESSION_MESSAGES_STORE_NAME = "sessionMessages";
const PROMPT_ATTACHMENT_DRAFTS_STORE_NAME = "promptAttachmentDrafts";
const DELETED_DEVICES_STORE_NAME = "deletedDevices";
const DELETED_SESSIONS_STORE_NAME = "deletedSessions";
const DELETED_PROJECTS_STORE_NAME = "deletedProjects";
const DELETED_GLOBAL_STORE_NAME = "deletedGlobal";
const ATTACHMENT_PURGE_BARRIERS_STORE_NAME = "attachmentPurgeBarriers";
export const SESSION_MESSAGES_UPDATED_AT_INDEX = "updatedAt";
export const PROMPT_ATTACHMENT_DRAFTS_UPDATED_AT_INDEX = "updatedAt";
const DB_VERSION = 10;
let pendingStateWrites: Promise<void> = Promise.resolve();
// 持久化状态可能达到数百 KB。写 IndexedDB 跟不上 store 更新时，只保留
// 最新一份，避免整条 Promise 链把每一版状态字符串都留在内存里。
let pendingStateWrite: { name: string; value: string } | undefined;
let pendingStateWriteScheduled = false;
let lastWrittenState: { name: string; value: string } | undefined;
const deviceStateGenerations = new Map<string, number>();
const sessionStateGenerations = new Map<string, number>();
const DEVICE_PURGE_CHANNEL = "code-mirror-device-state-purge";
let purgeChannel: BroadcastChannel | undefined;

export type IndexedDbPurgeSignal =
  | { scope: "device"; deviceId: string; ownerUserId?: string; purgeAt?: number }
  | { scope: "session"; deviceId: string; sessionId: string; projectPath?: string; ownerUserId?: string; purgeAt?: number }
  | { scope: "project"; deviceId: string; projectPath: string; ownerUserId?: string; purgeAt?: number }
  | { scope: "global"; purgeAt?: number }
  | { scope: "message-cache-clear"; purgeAt?: number }
  | { scope: "attachment-cache-clear"; purgeAt?: number }
  | {
      scope: "attachment-exact-delete";
      deviceId: string;
      sessionId: string;
      ownerUserId: string;
      token: string;
      purgeAt?: number;
    };
type IndexedDbPurgeSubscriber = (signal: IndexedDbPurgeSignal) => void;
const purgeSubscribers = new Set<IndexedDbPurgeSubscriber>();

type DeviceTombstone = { createdAt: number };

export function createIndexedDbStorage(): StateStorage {
  return {
    getItem: async (name) => {
      if (!hasIndexedDB()) return localStorage.getItem(name);
      const generations = snapshotDeviceStateGenerations();
      const sessionGenerations = snapshotSessionStateGenerations();
      const hasChanged = () =>
        hasDeviceStateGenerationChanged(generations) ||
        hasSessionStateGenerationChanged(sessionGenerations);
      try {
        const storedValue = await idbGet(name);
        if (hasChanged()) return null;
        if (storedValue !== null) return hasChanged() ? null : storedValue;
        const legacyValue = localStorage.getItem(name);
        if (legacyValue !== null) {
          const sanitizedValue = sanitizePersistedState(
            legacyValue,
            purgedDeviceIds(),
            purgedSessionKeys(),
          );
          await idbSet(name, sanitizedValue);
          if (hasChanged()) return null;
          localStorage.removeItem(name);
        }
        if (hasChanged()) return null;
        return legacyValue === null
          ? null
          : sanitizePersistedState(
              legacyValue,
              purgedDeviceIds(),
              purgedSessionKeys(),
            );
      } catch {
        if (hasChanged()) return null;
        const legacyValue = localStorage.getItem(name);
        return legacyValue === null
          ? null
          : sanitizePersistedState(
              legacyValue,
              purgedDeviceIds(),
              purgedSessionKeys(),
            );
      }
    },
    setItem: async (name, value) => {
      if (!hasIndexedDB()) return;
      try {
        await enqueueStateWrite(name, value);
      } catch {
        // Persist writes are best-effort; never fall back to synchronous localStorage.
      }
    },
    removeItem: async (name) => {
      localStorage.removeItem(name);
      if (!hasIndexedDB()) return;
      try {
        await idbDelete(name);
      } catch {
        // localStorage removal above is enough for fallback and legacy cleanup.
      }
    },
  };
}

export async function flushIndexedDbStateWrites(): Promise<void> {
  // zustand persist 把序列化推迟到合并窗口，所以这里先触发一次序列化，
  // 再等待 IndexedDB 写队列。
  if (persistedStateSerializer) await persistedStateSerializer().catch(() => undefined);
  // 写循环结束时可能刚收到新值并在 finally 里重新调度；持续等到队列为空。
  while (pendingStateWriteScheduled || pendingStateWrite) {
    await pendingStateWrites;
  }
}

let persistedStateSerializer: (() => Promise<void>) | undefined;

// 持久化层注册延迟序列化入口，避免 indexedDbStorage 依赖 store 形成循环引用。
export function registerPersistedStateSerializer(
  flush: () => Promise<void>,
): void {
  persistedStateSerializer = flush;
}

export async function purgeIndexedDbDeviceState(
  deviceId: string,
  tombstoneCreatedAt: number,
): Promise<void> {
  if (!deviceId || !isTimestamp(tombstoneCreatedAt)) return;
  markDeviceStatePurged(deviceId);
  const legacyValue = localStorage.getItem("code-mirror-web-state-v1");
  if (legacyValue !== null) localStorage.setItem("code-mirror-web-state-v1", sanitizePersistedState(legacyValue, [deviceId]));
  if (!hasIndexedDB()) return;
  await enqueueDestructiveStateWrite(async () => {
    const db = await openMirrorStateDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(
        [STORE_NAME, DELETED_DEVICES_STORE_NAME],
        "readwrite",
      );
      const kv = transaction.objectStore(STORE_NAME);
      const tombStore = transaction.objectStore(DELETED_DEVICES_STORE_NAME);
      // Capture the IDBRequest and read .result in its onsuccess callback.
      // IDBObjectStore has no .result property; reading tombStore.result
      // directly yields undefined and silently disables the "preserve newer
      // marker" check below, so any queued purge would clobber a newer
      // durable tombstone.
      const tombReq = tombStore.get(deviceId);
      tombReq.onsuccess = () => {
        const existing = tombReq.result as DeviceTombstone | undefined;
        if (!existing || (existing.createdAt || 0) < tombstoneCreatedAt) {
          tombStore.put({ createdAt: tombstoneCreatedAt }, deviceId);
        }
      };
      tombReq.onerror = () =>
        reject(tombReq.error || new Error("IndexedDB device tombstone read failed"));
      const request = kv.get("code-mirror-web-state-v1");
      request.onsuccess = () => {
        if (typeof request.result === "string")
          kv.put(
            sanitizePersistedState(request.result, [deviceId]),
            "code-mirror-web-state-v1",
          );
      };
      request.onerror = () =>
        reject(request.error || new Error("IndexedDB state read failed"));
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB state purge failed"));
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB state purge aborted"));
      };
    });
  });
}

// A session lost authorization. Writes a session tombstone and sanitizes the
// persisted whole-store state so an older pending write or stale persist can
// never resurrect the session, while leaving every other session untouched.
export async function purgeIndexedDbSessionState(
  deviceId: string,
  sessionId: string,
  tombstoneCreatedAt: number,
): Promise<void> {
  const key = sessionStateKey(deviceId, sessionId);
  if (!key || !isTimestamp(tombstoneCreatedAt)) return;
  markSessionStatePurged(deviceId, sessionId);
  // Sanitize the legacy whole-store snapshot synchronously so the purge also
  // holds when IndexedDB is unavailable or fails, exactly like device purge:
  // remove this session's messages/drafts/todos/models/indexes while preserving
  // every unrelated session so a later hydration cannot resurrect it.
  const legacyValue = localStorage.getItem("code-mirror-web-state-v1");
  if (legacyValue !== null)
    localStorage.setItem(
      "code-mirror-web-state-v1",
      sanitizePersistedState(legacyValue, [], [key]),
    );
  if (!hasIndexedDB()) return;
  await enqueueDestructiveStateWrite(async () => {
    const db = await openMirrorStateDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(
        [STORE_NAME, DELETED_SESSIONS_STORE_NAME],
        "readwrite",
      );
      const kv = transaction.objectStore(STORE_NAME);
      const tombStore = transaction.objectStore(DELETED_SESSIONS_STORE_NAME);
      // Capture the IDBRequest and read .result in its onsuccess callback.
      // IDBObjectStore has no .result property; reading tombStore.result
      // directly yields undefined and silently disables the "preserve newer
      // marker" check below, so any queued session purge would clobber a
      // newer durable tombstone.
      const tombReq = tombStore.get(key);
      tombReq.onsuccess = () => {
        const existing = tombReq.result as DeviceTombstone | undefined;
        if (!existing || (existing.createdAt || 0) < tombstoneCreatedAt) {
          tombStore.put({ createdAt: tombstoneCreatedAt }, key);
        }
      };
      tombReq.onerror = () =>
        reject(tombReq.error || new Error("IndexedDB session tombstone read failed"));
      const request = kv.get("code-mirror-web-state-v1");
      request.onsuccess = () => {
        if (typeof request.result === "string")
          kv.put(
            sanitizePersistedState(request.result, [], [key]),
            "code-mirror-web-state-v1",
          );
      };
      request.onerror = () =>
        reject(request.error || new Error("IndexedDB state read failed"));
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB state purge failed"));
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB state purge aborted"));
      };
    });
  });
}

// A session returned by an authoritative resource list is accessible again.
// Removing its tombstone permits its message cache writer to resume. Returns
// whether the authoritative response that started at T is allowed to remove
// the tombstone: false means a newer tombstone must keep the session filtered.
export async function restoreIndexedDbSessionState(
  deviceId: string,
  sessionId: string,
  authoritativeListStartedAt: number,
): Promise<boolean> {
  const key = sessionStateKey(deviceId, sessionId);
  if (!key || !isTimestamp(authoritativeListStartedAt)) return true;
  if (!hasIndexedDB()) return true;
  return enqueueDestructiveStateWrite(async () => {
    const db = await openMirrorStateDB();
    return new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction(
        DELETED_SESSIONS_STORE_NAME,
        "readwrite",
      );
      const store = transaction.objectStore(DELETED_SESSIONS_STORE_NAME);
      const tombstone = store.get(key);
      let eligible = true;
      tombstone.onsuccess = () => {
        if (tombstone.result === undefined) {
          // No tombstone: nothing to remove, the response may show the session.
          eligible = true;
        } else if (isDeviceTombstone(tombstone.result)) {
          eligible =
            authoritativeListStartedAt > tombstone.result.createdAt;
          if (eligible) store.delete(key);
        } else {
          // Legacy and malformed tombstones fail closed: not liftable.
          eligible = false;
        }
      };
      tombstone.onerror = () =>
        reject(tombstone.error || new Error("IndexedDB tombstone read failed"));
      transaction.oncomplete = () => {
        db.close();
        resolve(eligible);
      };
      transaction.onerror = () => {
        db.close();
        reject(
          transaction.error || new Error("IndexedDB state restore failed"),
        );
      };
      transaction.onabort = () => {
        db.close();
        reject(
          transaction.error || new Error("IndexedDB state restore aborted"),
        );
      };
    });
  });
}

export function getIndexedDbSessionTombstoneKeys(): Promise<string[]> {
  if (!hasIndexedDB()) return Promise.resolve([]);
  return withCodeMirrorStore<string[]>(
    DELETED_SESSIONS_STORE_NAME,
    "readonly",
    (store) => store.getAllKeys() as unknown as IDBRequest<string[]>,
  ).then((keys) => (Array.isArray(keys) ? keys.map(String) : []));
}

export function subscribeToIndexedDbPurgeSignals(
  subscriber: IndexedDbPurgeSubscriber,
): () => void {
  purgeSubscribers.add(subscriber);
  ensurePurgeListener();
  return () => purgeSubscribers.delete(subscriber);
}

export function publishIndexedDbPurgeSignal(signal: IndexedDbPurgeSignal): void {
  notifyPurgeSubscribers(signal);
  try {
    if (typeof BroadcastChannel !== "undefined") {
      purgeChannel ??= new BroadcastChannel(DEVICE_PURGE_CHANNEL);
      purgeChannel.postMessage(signal);
    }
  } catch {
    // Durable cleanup remains authoritative when signaling is unavailable.
  }
}

function markDeviceStatePurged(deviceId: string): void {
  deviceStateGenerations.set(
    deviceId,
    (deviceStateGenerations.get(deviceId) || 0) + 1,
  );
}

function markSessionStatePurged(deviceId: string, sessionId: string): void {
  const key = sessionStateKey(deviceId, sessionId);
  if (!key) return;
  sessionStateGenerations.set(
    key,
    (sessionStateGenerations.get(key) || 0) + 1,
  );
}

function ensurePurgeListener(): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    purgeChannel ??= new BroadcastChannel(DEVICE_PURGE_CHANNEL);
    purgeChannel.onmessage = (event) => {
      const signal = event.data as Partial<IndexedDbPurgeSignal> | undefined;
      if (!signal || typeof signal.scope !== "string") return;
      if (signal.scope === "global" || signal.scope === "message-cache-clear" || signal.scope === "attachment-cache-clear") {
        if (!isValidPurgeAt(signal.purgeAt)) return;
        notifyPurgeSubscribers({ scope: signal.scope, purgeAt: signal.purgeAt });
        return;
      }
      if (
        signal.scope === "device" &&
        typeof signal.deviceId === "string" &&
        signal.deviceId
      ) {
        if (!isValidPurgeAt(signal.purgeAt)) return;
        const deviceId = signal.deviceId;
        deviceStateGenerations.set(
          deviceId,
          (deviceStateGenerations.get(deviceId) || 0) + 1,
        );
        notifyPurgeSubscribers({
          scope: "device",
          deviceId,
          ...(typeof signal.ownerUserId === "string" && signal.ownerUserId ? { ownerUserId: signal.ownerUserId } : {}),
          purgeAt: signal.purgeAt,
        });
        return;
      }
      if (
        signal.scope === "session" &&
        typeof signal.deviceId === "string" &&
        signal.deviceId &&
        typeof signal.sessionId === "string" &&
        signal.sessionId
      ) {
        if (!isValidPurgeAt(signal.purgeAt)) return;
        const key = sessionStateKey(signal.deviceId, signal.sessionId);
        if (key) {
          sessionStateGenerations.set(
            key,
            (sessionStateGenerations.get(key) || 0) + 1,
          );
        }
        notifyPurgeSubscribers({
          scope: "session",
          deviceId: signal.deviceId,
          sessionId: signal.sessionId,
          ...(signal.projectPath ? { projectPath: signal.projectPath } : {}),
          ...(typeof signal.ownerUserId === "string" && signal.ownerUserId ? { ownerUserId: signal.ownerUserId } : {}),
          purgeAt: signal.purgeAt,
        });
        return;
      }
      if (
        signal.scope === "project" &&
        typeof signal.deviceId === "string" &&
        signal.deviceId &&
        typeof signal.projectPath === "string" &&
        signal.projectPath
      ) {
        if (!isValidPurgeAt(signal.purgeAt)) return;
        notifyPurgeSubscribers({
          scope: "project",
          deviceId: signal.deviceId,
          projectPath: signal.projectPath,
          ...(typeof signal.ownerUserId === "string" && signal.ownerUserId ? { ownerUserId: signal.ownerUserId } : {}),
          purgeAt: signal.purgeAt,
        });
        return;
      }
      if (
        signal.scope === "attachment-exact-delete" &&
        typeof signal.deviceId === "string" &&
        signal.deviceId &&
        typeof signal.sessionId === "string" &&
        signal.sessionId &&
        typeof signal.ownerUserId === "string" &&
        signal.ownerUserId &&
        typeof signal.token === "string" &&
        signal.token
      ) {
        if (signal.purgeAt !== undefined && !isValidPurgeAt(signal.purgeAt)) return;
        notifyPurgeSubscribers({
          scope: "attachment-exact-delete",
          deviceId: signal.deviceId,
          sessionId: signal.sessionId,
          ownerUserId: signal.ownerUserId,
          token: signal.token,
          ...(typeof signal.purgeAt === "number" ? { purgeAt: signal.purgeAt } : {}),
        });
      }
    };
  } catch {
    // Some test environments expose an incomplete BroadcastChannel.
  }
}

function notifyPurgeSubscribers(signal: IndexedDbPurgeSignal): void {
  for (const subscriber of purgeSubscribers) subscriber(signal);
}

function snapshotDeviceStateGenerations(): Map<string, number> {
  ensurePurgeListener();
  return new Map(deviceStateGenerations);
}

function hasDeviceStateGenerationChanged(snapshot: Map<string, number>): boolean {
  for (const [deviceId, generation] of deviceStateGenerations) {
    if (generation !== snapshot.get(deviceId)) return true;
  }
  return false;
}

function snapshotSessionStateGenerations(): Map<string, number> {
  ensurePurgeListener();
  return new Map(sessionStateGenerations);
}

function hasSessionStateGenerationChanged(
  snapshot: Map<string, number>,
): boolean {
  for (const [sessionKey, generation] of sessionStateGenerations) {
    if (generation !== snapshot.get(sessionKey)) return true;
  }
  return false;
}

function purgedDeviceIds(): string[] {
  return [...deviceStateGenerations.keys()];
}

function purgedSessionKeys(): string[] {
  return [...sessionStateGenerations.keys()];
}

function sessionStateKey(deviceId: string, sessionId: string): string {
  if (!deviceId || !sessionId) return "";
  return `${deviceId}:${sessionId}`;
}

// A device returned by an authoritative list is accessible again. Removing the
// shared tombstone also permits its message cache writer to resume. Returns
// whether the authoritative response that started at T is allowed to remove
// the tombstone: false means a newer tombstone must keep the device filtered.
export async function restoreIndexedDbDeviceState(
  deviceId: string,
  authoritativeListStartedAt: number,
): Promise<boolean> {
  if (!deviceId || !isTimestamp(authoritativeListStartedAt)) return true;
  if (!hasIndexedDB()) return true;
  return enqueueDestructiveStateWrite(async () => {
    const db = await openMirrorStateDB();
    return new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction(
        DELETED_DEVICES_STORE_NAME,
        "readwrite",
      );
      const store = transaction.objectStore(DELETED_DEVICES_STORE_NAME);
      const tombstone = store.get(deviceId);
      let eligible = true;
      tombstone.onsuccess = () => {
        if (tombstone.result === undefined) {
          // No tombstone: nothing to remove, the response may show the device.
          eligible = true;
        } else if (isDeviceTombstone(tombstone.result)) {
          eligible =
            authoritativeListStartedAt > tombstone.result.createdAt;
          if (eligible) store.delete(deviceId);
        } else {
          // Legacy and malformed tombstones fail closed: not liftable.
          eligible = false;
        }
      };
      tombstone.onerror = () =>
        reject(tombstone.error || new Error("IndexedDB tombstone read failed"));
      transaction.oncomplete = () => {
        db.close();
        resolve(eligible);
      };
      transaction.onerror = () => {
        db.close();
        reject(
          transaction.error || new Error("IndexedDB state restore failed"),
        );
      };
      transaction.onabort = () => {
        db.close();
        reject(
          transaction.error || new Error("IndexedDB state restore aborted"),
        );
      };
    });
  });
}

function enqueueStateWrite(name: string, value: string): Promise<void> {
  // 与上次成功写入完全相同的内容无需再写。
  if (!pendingStateWrite && lastWrittenState?.name === name && lastWrittenState.value === value) {
    return pendingStateWrites;
  }
  pendingStateWrite = { name, value };
  if (pendingStateWriteScheduled) return pendingStateWrites;
  pendingStateWriteScheduled = true;
  const run = pendingStateWrites.then(async () => {
    while (pendingStateWrite) {
      const next = pendingStateWrite;
      pendingStateWrite = undefined;
      try {
        await idbSet(next.name, next.value);
        localStorage.removeItem(next.name);
        lastWrittenState = next;
      } catch {
        // 持久化是尽力而为；保留旧值，等下一次状态更新重试。
      }
    }
  });
  pendingStateWrites = run.finally(() => {
    pendingStateWriteScheduled = false;
    // 循环退出后又收到的新值需要重新调度。
    if (pendingStateWrite) void enqueueStateWrite(pendingStateWrite.name, pendingStateWrite.value);
  });
  return pendingStateWrites;
}

function enqueueDestructiveStateWrite<T>(write: () => Promise<T>): Promise<T> {
  // 清理操作前丢弃尚未写入的旧状态，避免清理完成后又把它写回去。
  pendingStateWrite = undefined;
  lastWrittenState = undefined;
  const result = pendingStateWrites.then(write);
  pendingStateWrites = result.then(() => undefined).catch(() => undefined);
  return result;
}

function hasIndexedDB() {
  return typeof indexedDB !== "undefined";
}

export function canUseIndexedDB() {
  return hasIndexedDB();
}

export function openMirrorStateDB() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      const oldVersion = (event as IDBVersionChangeEvent).oldVersion;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(SESSION_MESSAGES_STORE_NAME)) {
        const sessionStore = db.createObjectStore(SESSION_MESSAGES_STORE_NAME, {
          keyPath: "key",
        });
        sessionStore.createIndex(
          SESSION_MESSAGES_UPDATED_AT_INDEX,
          "updatedAt",
        );
      } else {
        const upgradeTransaction = (event.target as IDBOpenDBRequest)
          .transaction;
        const existingStore = upgradeTransaction?.objectStore(
          SESSION_MESSAGES_STORE_NAME,
        );
        if (
          existingStore &&
          !existingStore.indexNames.contains(SESSION_MESSAGES_UPDATED_AT_INDEX)
        ) {
          existingStore.createIndex(
            SESSION_MESSAGES_UPDATED_AT_INDEX,
            "updatedAt",
          );
        }
      }
      if (!db.objectStoreNames.contains(DELETED_DEVICES_STORE_NAME)) {
        db.createObjectStore(DELETED_DEVICES_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(DELETED_SESSIONS_STORE_NAME)) {
        db.createObjectStore(DELETED_SESSIONS_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(DELETED_PROJECTS_STORE_NAME)) {
        db.createObjectStore(DELETED_PROJECTS_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(DELETED_GLOBAL_STORE_NAME)) {
        db.createObjectStore(DELETED_GLOBAL_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(ATTACHMENT_PURGE_BARRIERS_STORE_NAME)) {
        db.createObjectStore(ATTACHMENT_PURGE_BARRIERS_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(PROMPT_ATTACHMENT_DRAFTS_STORE_NAME)) {
        const draftStore = db.createObjectStore(PROMPT_ATTACHMENT_DRAFTS_STORE_NAME, {
          keyPath: "key",
        });
        draftStore.createIndex(
          PROMPT_ATTACHMENT_DRAFTS_UPDATED_AT_INDEX,
          "updatedAt",
        );
      } else {
        const upgradeTransaction = (event.target as IDBOpenDBRequest)
          .transaction;
        const existingDraftStore = upgradeTransaction?.objectStore(
          PROMPT_ATTACHMENT_DRAFTS_STORE_NAME,
        );
        if (
          existingDraftStore &&
          !existingDraftStore.indexNames.contains(PROMPT_ATTACHMENT_DRAFTS_UPDATED_AT_INDEX)
        ) {
          existingDraftStore.createIndex(
            PROMPT_ATTACHMENT_DRAFTS_UPDATED_AT_INDEX,
            "updatedAt",
          );
        }
      }
      if (oldVersion > 0 && oldVersion < 4) {
        (event.target as IDBOpenDBRequest).transaction
          ?.objectStore(SESSION_MESSAGES_STORE_NAME)
          .clear();
      } else if (oldVersion > 0 && oldVersion < 10) {
        // 旧版后台 Pi 增量事件会把会话缓存截断为最后一帧。升级时清除 Pi
        // 会话缓存，让下次打开会话重新拉取完整窗口。
        const cursorRequest = (event.target as IDBOpenDBRequest).transaction
          ?.objectStore(SESSION_MESSAGES_STORE_NAME)
          .openCursor();
        if (cursorRequest) {
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const key = String(cursor.key);
            const separator = key.indexOf(":");
            if (separator >= 0 && key.slice(separator + 1).startsWith("pis_")) {
              cursor.delete();
            }
            cursor.continue();
          };
        }
      }
    };
    let settled = false;
    const settleResolve = (db: IDBDatabase) => {
      if (settled) return;
      settled = true;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    const settleReject = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    request.onsuccess = () => {
      const db = request.result;
      // If onblocked already fired (e.g. another tab held the previous
      // version), the promise has been rejected. Close this newly-opened
      // connection immediately so it does not leak as a dangling handle or
      // accidentally trigger versionchange chaos. Otherwise, hand it to
      // the caller.
      if (settled) {
        try {
          db.close();
        } catch {
          // Best-effort close: the handle is abandoned in any case.
        }
        return;
      }
      settleResolve(db);
    };
    request.onerror = () => settleReject(request.error ?? new Error("IndexedDB open failed"));
    // A blocked upgrade means another tab holds an older DB open
    // while we try to migrate. Resolve with an error so callers (attachment
    // hydration in particular) can surface a visible "close other tabs"
    // message instead of pending forever; we deliberately do not force-close
    // the other tab. If onsuccess arrives later (the other tab closed), we
    // close the handle above.
    request.onblocked = () =>
      settleReject(
        new Error(
          "IndexedDB upgrade blocked by another open tab; close other code-mirror tabs and reload",
        ),
      );
  });
}

export const PROMPT_ATTACHMENT_DRAFTS_STORE = PROMPT_ATTACHMENT_DRAFTS_STORE_NAME;
export const DELETED_PROJECTS_STORE = DELETED_PROJECTS_STORE_NAME;
export const DELETED_GLOBAL_STORE = DELETED_GLOBAL_STORE_NAME;
export const ATTACHMENT_PURGE_BARRIERS_STORE = ATTACHMENT_PURGE_BARRIERS_STORE_NAME;

// Tombstone value shape persisted for cross-tab durability: a small object
// carrying the wall-clock timestamp at which the purge was issued. A writer
// captures its `startedAt` (in epoch ms) and refuses to commit if the
// durable tombstone is strictly newer than that captured time.
export type ScopeTombstone = { createdAt: number };

export const GLOBAL_SCOPE_KEY = "current";

let _highResFallbackLast = 0;

export function highResNow(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function" &&
    typeof performance.timeOrigin === "number" &&
    Number.isFinite(performance.timeOrigin)
  ) {
    return performance.timeOrigin + performance.now();
  }
  const now = Date.now();
  _highResFallbackLast = now > _highResFallbackLast ? now : _highResFallbackLast + 0.001;
  return _highResFallbackLast;
}

export async function withCodeMirrorStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openMirrorStateDB();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    let savedResult: T | undefined;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(savedResult as T);
    };
    try {
      const request = action(store);
      // Defer resolve to transaction.oncomplete so callers (e.g. the message cache writer
      // chain) see a fully committed store before the next operation runs.
      request.onsuccess = () => {
        savedResult = request.result;
      };
      request.onerror = () =>
        settle(request.error || new Error("IndexedDB request failed"));
      transaction.oncomplete = () => settle();
      transaction.onerror = () =>
        settle(transaction.error || new Error("IndexedDB transaction error"));
      transaction.onabort = () =>
        settle(transaction.error || new Error("IndexedDB transaction aborted"));
    } catch (err) {
      settle(err as Error);
    }
  });
}

async function idbGet(name: string) {
  const db = await openMirrorStateDB();
  return new Promise<string | null>((resolve, reject) => {
    const transaction = db.transaction(
      [STORE_NAME, DELETED_DEVICES_STORE_NAME, DELETED_SESSIONS_STORE_NAME],
      "readonly",
    );
    const request = transaction.objectStore(STORE_NAME).get(name);
    const deleted = transaction
      .objectStore(DELETED_DEVICES_STORE_NAME)
      .getAllKeys();
    const deletedSessions = transaction
      .objectStore(DELETED_SESSIONS_STORE_NAME)
      .getAllKeys();
    request.onerror = () =>
      reject(request.error || new Error("IndexedDB state read failed"));
    transaction.oncomplete = () => {
      db.close();
      resolve(
        typeof request.result === "string"
          ? sanitizePersistedState(
              request.result,
              deleted.result.map(String),
              deletedSessions.result.map(String),
            )
          : null,
      );
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB state read failed"));
    };
  });
}

async function idbSet(name: string, value: string) {
  const db = await openMirrorStateDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [STORE_NAME, DELETED_DEVICES_STORE_NAME, DELETED_SESSIONS_STORE_NAME],
      "readwrite",
    );
    const deleted = transaction
      .objectStore(DELETED_DEVICES_STORE_NAME)
      .getAllKeys();
    const deletedSessions = transaction
      .objectStore(DELETED_SESSIONS_STORE_NAME)
      .getAllKeys();
    deleted.onerror = () =>
      reject(deleted.error || new Error("IndexedDB tombstone read failed"));
    deletedSessions.onerror = () =>
      reject(
        deletedSessions.error || new Error("IndexedDB session tombstone read failed"),
      );
    const writeSanitized = () =>
      transaction
        .objectStore(STORE_NAME)
        .put(
          sanitizePersistedState(
            value,
            deleted.result.map(String),
            deletedSessions.result.map(String),
          ),
          name,
        );
    if (deleted.readyState === "done" && deletedSessions.readyState === "done") {
      writeSanitized();
    } else {
      deleted.onsuccess = () => {
        if (deletedSessions.readyState === "done") writeSanitized();
      };
      deletedSessions.onsuccess = () => {
        if (deleted.readyState === "done") writeSanitized();
      };
    }
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB state write failed"));
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB state write aborted"));
    };
  });
}

function idbDelete(name: string) {
  return withCodeMirrorStore<undefined>(STORE_NAME, "readwrite", (store) =>
    store.delete(name),
  );
}

export const SESSION_MESSAGES_STORE = SESSION_MESSAGES_STORE_NAME;
export const DELETED_DEVICES_STORE = DELETED_DEVICES_STORE_NAME;
export const DELETED_SESSIONS_STORE = DELETED_SESSIONS_STORE_NAME;

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isValidPurgeAt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isDeviceTombstone(value: unknown): value is DeviceTombstone {
  return (
    typeof value === "object" &&
    value !== null &&
    isTimestamp((value as DeviceTombstone).createdAt)
  );
}
