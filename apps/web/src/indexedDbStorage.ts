import { StateStorage } from "zustand/middleware";

const DB_NAME = "code-mirror-web-state";
const STORE_NAME = "kv";
const SESSION_MESSAGES_STORE_NAME = "sessionMessages";
export const SESSION_MESSAGES_UPDATED_AT_INDEX = "updatedAt";
const DB_VERSION = 4;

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
        await idbSet(name, value);
        localStorage.removeItem(name);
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
        const sessionStore = db.createObjectStore(SESSION_MESSAGES_STORE_NAME, { keyPath: "key" });
        sessionStore.createIndex(SESSION_MESSAGES_UPDATED_AT_INDEX, "updatedAt");
      } else {
        const upgradeTransaction = (event.target as IDBOpenDBRequest).transaction;
        const existingStore = upgradeTransaction?.objectStore(SESSION_MESSAGES_STORE_NAME);
        if (existingStore && !existingStore.indexNames.contains(SESSION_MESSAGES_UPDATED_AT_INDEX)) {
          existingStore.createIndex(SESSION_MESSAGES_UPDATED_AT_INDEX, "updatedAt");
        }
      }
      if (oldVersion > 0 && oldVersion < 4) {
        (event.target as IDBOpenDBRequest).transaction?.objectStore(SESSION_MESSAGES_STORE_NAME).clear();
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function withCodeMirrorStore<T>(storeName: string, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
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
      request.onsuccess = () => { savedResult = request.result; };
      request.onerror = () => settle(request.error || new Error("IndexedDB request failed"));
      transaction.oncomplete = () => settle();
      transaction.onerror = () => settle(transaction.error || new Error("IndexedDB transaction error"));
      transaction.onabort = () => settle(transaction.error || new Error("IndexedDB transaction aborted"));
    } catch (err) {
      settle(err as Error);
    }
  });
}

async function idbGet(name: string) {
  const value = await withCodeMirrorStore<string | undefined>(STORE_NAME, "readonly", (store) => store.get(name));
  return value ?? null;
}

function idbSet(name: string, value: string) {
  return withCodeMirrorStore<IDBValidKey>(STORE_NAME, "readwrite", (store) => store.put(value, name));
}

function idbDelete(name: string) {
  return withCodeMirrorStore<undefined>(STORE_NAME, "readwrite", (store) => store.delete(name));
}

export const SESSION_MESSAGES_STORE = SESSION_MESSAGES_STORE_NAME;
