import { StateStorage } from "zustand/middleware";

const DB_NAME = "code-mirror-web-state";
const STORE_NAME = "kv";
const DB_VERSION = 1;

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

function openDB() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const store = transaction.objectStore(STORE_NAME);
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
  const value = await withStore<string | undefined>("readonly", (store) => store.get(name));
  return value ?? null;
}

function idbSet(name: string, value: string) {
  return withStore<IDBValidKey>("readwrite", (store) => store.put(value, name));
}

function idbDelete(name: string) {
  return withStore<undefined>("readwrite", (store) => store.delete(name));
}
