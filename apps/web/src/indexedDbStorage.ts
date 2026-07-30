import { StateStorage } from "zustand/middleware";
import { sanitizePersistedState } from "./deviceStatePurge";

const DB_NAME = "code-mirror-web-state";
const STORE_NAME = "kv";
const SESSION_MESSAGES_STORE_NAME = "sessionMessages";
const DELETED_DEVICES_STORE_NAME = "deletedDevices";
export const SESSION_MESSAGES_UPDATED_AT_INDEX = "updatedAt";
const DB_VERSION = 5;
let pendingStateWrites: Promise<void> = Promise.resolve();

type DeviceTombstone = { createdAt: number };

export function createIndexedDbStorage(): StateStorage {
  return {
    getItem: async (name) => {
      if (!hasIndexedDB()) return localStorage.getItem(name);
      try {
        const storedValue = await idbGet(name);
        if (storedValue !== null) return storedValue;
        const legacyValue = localStorage.getItem(name);
        if (legacyValue !== null) {
          await idbSet(name, legacyValue);
          localStorage.removeItem(name);
        }
        return legacyValue;
      } catch {
        return localStorage.getItem(name);
      }
    },
    setItem: async (name, value) => {
      if (!hasIndexedDB()) return;
      try {
        await enqueueStateWrite(async () => {
          await idbSet(name, value);
          localStorage.removeItem(name);
        });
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
  await pendingStateWrites;
}

export async function purgeIndexedDbDeviceState(
  deviceId: string,
  tombstoneCreatedAt: number,
): Promise<void> {
  if (!deviceId || !isTimestamp(tombstoneCreatedAt) || !hasIndexedDB()) return;
  await enqueueDestructiveStateWrite(async () => {
    const db = await openCodeMirrorDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(
        [STORE_NAME, DELETED_DEVICES_STORE_NAME],
        "readwrite",
      );
      const kv = transaction.objectStore(STORE_NAME);
      transaction
        .objectStore(DELETED_DEVICES_STORE_NAME)
        .put({ createdAt: tombstoneCreatedAt }, deviceId);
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

// A device returned by an authoritative list is accessible again. Removing the
// shared tombstone also permits its message cache writer to resume.
export async function restoreIndexedDbDeviceState(
  deviceId: string,
  authoritativeListStartedAt: number,
): Promise<void> {
  if (!deviceId || !isTimestamp(authoritativeListStartedAt) || !hasIndexedDB())
    return;
  await enqueueDestructiveStateWrite(async () => {
    const db = await openCodeMirrorDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(
        DELETED_DEVICES_STORE_NAME,
        "readwrite",
      );
      const store = transaction.objectStore(DELETED_DEVICES_STORE_NAME);
      const tombstone = store.get(deviceId);
      tombstone.onsuccess = () => {
        // Legacy and malformed tombstones fail closed.
        if (
          isDeviceTombstone(tombstone.result) &&
          authoritativeListStartedAt > tombstone.result.createdAt
        )
          store.delete(deviceId);
      };
      tombstone.onerror = () =>
        reject(tombstone.error || new Error("IndexedDB tombstone read failed"));
      transaction.oncomplete = () => {
        db.close();
        resolve();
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

function enqueueStateWrite(write: () => Promise<void>): Promise<void> {
  const next = pendingStateWrites.then(write).catch(() => undefined);
  pendingStateWrites = next;
  return next;
}

function enqueueDestructiveStateWrite(
  write: () => Promise<void>,
): Promise<void> {
  const result = pendingStateWrites.then(write);
  pendingStateWrites = result.catch(() => undefined);
  return result;
}

function hasIndexedDB() {
  return typeof indexedDB !== "undefined";
}

export function canUseIndexedDB() {
  return hasIndexedDB();
}

export function openCodeMirrorDB() {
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
      if (oldVersion > 0 && oldVersion < 4) {
        (event.target as IDBOpenDBRequest).transaction
          ?.objectStore(SESSION_MESSAGES_STORE_NAME)
          .clear();
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function withCodeMirrorStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openCodeMirrorDB();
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
  const db = await openCodeMirrorDB();
  return new Promise<string | null>((resolve, reject) => {
    const transaction = db.transaction(
      [STORE_NAME, DELETED_DEVICES_STORE_NAME],
      "readonly",
    );
    const request = transaction.objectStore(STORE_NAME).get(name);
    const deleted = transaction
      .objectStore(DELETED_DEVICES_STORE_NAME)
      .getAllKeys();
    request.onerror = () =>
      reject(request.error || new Error("IndexedDB state read failed"));
    transaction.oncomplete = () => {
      db.close();
      resolve(
        typeof request.result === "string"
          ? sanitizePersistedState(request.result, deleted.result.map(String))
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
  const db = await openCodeMirrorDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [STORE_NAME, DELETED_DEVICES_STORE_NAME],
      "readwrite",
    );
    const deleted = transaction
      .objectStore(DELETED_DEVICES_STORE_NAME)
      .getAllKeys();
    deleted.onsuccess = () =>
      transaction
        .objectStore(STORE_NAME)
        .put(sanitizePersistedState(value, deleted.result.map(String)), name);
    deleted.onerror = () =>
      reject(deleted.error || new Error("IndexedDB tombstone read failed"));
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

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isDeviceTombstone(value: unknown): value is DeviceTombstone {
  return (
    typeof value === "object" &&
    value !== null &&
    isTimestamp((value as DeviceTombstone).createdAt)
  );
}
