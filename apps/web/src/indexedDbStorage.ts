import { StateStorage } from "zustand/middleware";

const DB_NAME = "code-mirror-web-state";
const STORE_NAME = "kv";
const SESSION_MESSAGES_STORE_NAME = "sessionMessages";
const DB_VERSION = 2;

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
      if (!hasIndexedDB()) {
        localStorage.setItem(name, value);
        return;
      }
      try {
        await idbSet(name, value);
        localStorage.removeItem(name);
      } catch {
        localStorage.setItem(name, value);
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
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      if (!db.objectStoreNames.contains(SESSION_MESSAGES_STORE_NAME)) db.createObjectStore(SESSION_MESSAGES_STORE_NAME, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function withCodeMirrorStore<T>(storeName: string, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openCodeMirrorDB();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    const request = action(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => db.close();
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error);
    };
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
