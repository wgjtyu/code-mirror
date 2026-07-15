import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBDatabase, IDBKeyRange, indexedDB } from "fake-indexeddb";
import { createIndexedDbStorage, withCodeMirrorStore } from "./indexedDbStorage";

const originalIndexedDB = globalThis.indexedDB;
const DB_NAME = "code-mirror-web-state";

beforeEach(async () => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  await deleteDatabase(DB_NAME);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await deleteDatabase(DB_NAME);
  localStorage.clear();
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: originalIndexedDB,
  });
  vi.unstubAllGlobals();
});

describe("createIndexedDbStorage", () => {
  it("does not write localStorage when IndexedDB is unavailable", async () => {
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: undefined });
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    await createIndexedDbStorage().setItem("state", "large-value");

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem("state")).toBeNull();
  });

  it("does not fall back to localStorage when IndexedDB writes fail", async () => {
    const indexedDB = {
      open: vi.fn(() => {
        const request = { onupgradeneeded: null, onsuccess: null, onerror: null, error: new Error("open failed") } as unknown as IDBOpenDBRequest;
        setTimeout(() => request.onerror?.(new Event("error")), 0);
        return request;
      }),
    };
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: indexedDB });
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    await createIndexedDbStorage().setItem("state", "large-value");

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem("state")).toBeNull();
  });

  it("still reads legacy localStorage when IndexedDB is unavailable", async () => {
    localStorage.setItem("state", "legacy-value");
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: undefined });

    await expect(createIndexedDbStorage().getItem("state")).resolves.toBe("legacy-value");
  });

  it("still removes legacy localStorage values", async () => {
    localStorage.setItem("state", "legacy-value");
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: undefined });

    await createIndexedDbStorage().removeItem("state");

    expect(localStorage.getItem("state")).toBeNull();
  });
});

describe("withCodeMirrorStore", () => {
  it("persists and reads a value through the kv store", async () => {
    await withCodeMirrorStore("kv", "readwrite", (store) => store.put("hello", "greeting"));
    expect(await withCodeMirrorStore("kv", "readonly", (store) => store.get("greeting"))).toBe("hello");
  });

  it("persists a value visible to the next read (end-to-end durability)", async () => {
    // End-to-end check: a write followed by a separate read must observe the new
    // value. The fix routes resolve through transaction.oncomplete so this reads
    // a fully committed store.
    await withCodeMirrorStore("kv", "readwrite", (store) => store.put("after-commit", "probe"));
    expect(await withCodeMirrorStore("kv", "readonly", (store) => store.get("probe"))).toBe("after-commit");
  });

  it("resolves the wrapper promise only after transaction.complete fires", async () => {
    // Verify the precise event ordering: action returns -> request success ->
    // transaction complete -> caller promise resolves. The old implementation
    // resolved on request.onsuccess, which may race ahead of transaction commit
    // and let subsequent calls observe a stale store.
    const order: string[] = [];

    await withCodeMirrorStore("kv", "readwrite", (store) => {
      order.push("action");
      const req = store.put("v", "k");
      req.addEventListener("success", () => order.push("request-success"));
      store.transaction.addEventListener("complete", () => order.push("transaction-complete"));
      return req;
    });
    order.push("resolved");

    expect(order).toEqual([
      "action",
      "request-success",
      "transaction-complete",
      "resolved",
    ]);
  });

  it("rejects when the action throws synchronously", async () => {
    await expect(withCodeMirrorStore("kv", "readonly", (() => { throw new Error("boom"); }) as never))
      .rejects.toThrow("boom");
  });

  it("rejects when the transaction aborts", async () => {
    await expect(withCodeMirrorStore("kv", "readwrite", (store) => {
      store.put("never", "x");
      // Direct store-level abort rolls the transaction back.
      store.transaction.abort();
      return store.put("never", "x");
    })).rejects.toThrow();
  });

  it("does not double-settle when both request.onerror and transaction.onerror fire", async () => {
    // Force a request error by writing to an invalid key, then ensure we only get a
    // single rejection and the underlying database connection is closed exactly once.
    let closeCount = 0;
    const originalClose = IDBDatabase.prototype.close;
    const closeSpy = vi.spyOn(IDBDatabase.prototype, "close").mockImplementation(function (this: IDBDatabase) {
      closeCount += 1;
      return originalClose.call(this);
    });

    try {
      await expect(withCodeMirrorStore("kv", "readwrite", (store) => {
        // Two consecutive puts where the second one will be aborted by IDB semantics
        // when the queue overflows the transaction — fake-indexeddb rejects the
        // request and triggers transaction.onerror before oncomplete fires.
        const first = store.put("first", "a");
        first.onerror = () => { /* swallow so request error also fires */ };
        store.transaction.abort();
        const second = store.put("second", "b");
        second.onerror = () => {};
        return first;
      })).rejects.toThrow();

      expect(closeCount).toBe(1);
    } finally {
      closeSpy.mockRestore();
    }
  });
});

function deleteDatabase(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}
