import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBDatabase, IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  createIndexedDbStorage,
  flushIndexedDbStateWrites,
  purgeIndexedDbDeviceState,
  purgeIndexedDbSessionState,
  restoreIndexedDbSessionState,
  openMirrorStateDB,
  SESSION_MESSAGES_STORE,
  SESSION_MESSAGES_UPDATED_AT_INDEX,
  withCodeMirrorStore,
} from "./indexedDbStorage";

const originalIndexedDB = globalThis.indexedDB;
const DB_NAME = "code-mirror-web-state";

describe("state write coalescing", () => {
  it("keeps only the latest value across rapid writes", async () => {
    const storage = createIndexedDbStorage();
    await Promise.all(
      Array.from({ length: 100 }, (_, index) => storage.setItem("state", `value-${index}`)),
    );
    await flushIndexedDbStateWrites();
    expect(await storage.getItem("state")).toBe("value-99");
  });
});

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
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: undefined,
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    await createIndexedDbStorage().setItem("state", "large-value");

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem("state")).toBeNull();
  });

  it("does not fall back to localStorage when IndexedDB writes fail", async () => {
    const indexedDB = {
      open: vi.fn(() => {
        const request = {
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          error: new Error("open failed"),
        } as unknown as IDBOpenDBRequest;
        setTimeout(() => request.onerror?.(new Event("error")), 0);
        return request;
      }),
    };
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: indexedDB,
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    await createIndexedDbStorage().setItem("state", "large-value");

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem("state")).toBeNull();
  });

  it("sanitizes stale Zustand writes before and after a hard deletion", async () => {
    const firstTab = createIndexedDbStorage();
    const secondTab = createIndexedDbStorage();
    const stale = JSON.stringify({
      state: {
        selectedDeviceId: "dev_deleted",
        devices: [{ id: "dev_deleted" }, { id: "dev_kept" }],
        sessionsByProjectKey: { "dev_deleted:/tmp": [{ id: "ses_deleted" }] },
        promptDraftBySessionId: { ses_deleted: "secret", ses_kept: "keep" },
      },
      version: 5,
    });

    await firstTab.setItem("code-mirror-web-state-v1", stale);
    await purgeIndexedDbDeviceState("dev_deleted", 1);
    await secondTab.setItem("code-mirror-web-state-v1", stale);

    const stored = JSON.parse(
      (await firstTab.getItem("code-mirror-web-state-v1")) || "{}",
    );
    expect(stored.state.devices).toEqual([{ id: "dev_kept" }]);
    expect(stored.state.selectedDeviceId).toBe("");
    expect(stored.state.sessionsByProjectKey).toEqual({});
    expect(stored.state.promptDraftBySessionId).toEqual({ ses_kept: "keep" });
  });

  it("still reads legacy localStorage when IndexedDB is unavailable", async () => {
    localStorage.setItem("state", "legacy-value");
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: undefined,
    });

    await expect(createIndexedDbStorage().getItem("state")).resolves.toBe(
      "legacy-value",
    );
  });

  it("still removes legacy localStorage values", async () => {
    localStorage.setItem("state", "legacy-value");
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: undefined,
    });

    await createIndexedDbStorage().removeItem("state");

    expect(localStorage.getItem("state")).toBeNull();
  });

  it("rejects a hydration read that began before a device purge", async () => {
    const storage = createIndexedDbStorage();
    const stale = JSON.stringify({
      state: {
        selectedDeviceId: "dev_deleted",
        devices: [{ id: "dev_deleted" }, { id: "dev_kept" }],
      },
      version: 5,
    });
    await storage.setItem("code-mirror-web-state-v1", stale);

    const read = storage.getItem("code-mirror-web-state-v1");
    await purgeIndexedDbDeviceState("dev_deleted", Date.now() + 1);

    expect(await read).toBeNull();
  });

  it("sanitizes stale Zustand writes against session tombstones while preserving other sessions", async () => {
    const firstTab = createIndexedDbStorage();
    const secondTab = createIndexedDbStorage();
    const stale = JSON.stringify({
      state: {
        selectedDeviceId: "dev_1",
        sessionsByProjectKey: {
          "dev_1:/app": [{ id: "ses_revoked" }, { id: "ses_kept" }],
        },
        messagesBySessionKey: {
          "dev_1:ses_revoked": [{ info: { id: "gone" }, parts: [] }],
          "dev_1:ses_kept": [{ info: { id: "kept" }, parts: [] }],
        },
        promptDraftBySessionId: { ses_revoked: "gone draft", ses_kept: "kept draft" },
        sessionProjectIndex: {
          ses_revoked: { deviceId: "dev_1", projectPath: "/app" },
          ses_kept: { deviceId: "dev_1", projectPath: "/app" },
        },
      },
      version: 5,
    });

    await firstTab.setItem("code-mirror-web-state-v1", stale);
    await purgeIndexedDbSessionState("dev_1", "ses_revoked", 1);
    await secondTab.setItem("code-mirror-web-state-v1", stale);

    const stored = JSON.parse(
      (await firstTab.getItem("code-mirror-web-state-v1")) || "{}",
    );
    expect(stored.state.sessionsByProjectKey).toEqual({
      "dev_1:/app": [{ id: "ses_kept" }],
    });
    expect(stored.state.messagesBySessionKey).toEqual({
      "dev_1:ses_kept": [{ info: { id: "kept" }, parts: [] }],
    });
    expect(stored.state.promptDraftBySessionId).toEqual({
      ses_kept: "kept draft",
    });
    expect(stored.state.sessionProjectIndex).toEqual({
      ses_kept: { deviceId: "dev_1", projectPath: "/app" },
    });
  });

  it("sanitizes legacy localStorage on a session purge when IndexedDB is unavailable, and hydration cannot restore it", async () => {
    const stale = JSON.stringify({
      state: {
        selectedDeviceId: "dev_1",
        messagesBySessionKey: {
          "dev_1:ses_revoked": [{ info: { id: "gone" }, parts: [] }],
          "dev_1:ses_kept": [{ info: { id: "kept" }, parts: [] }],
        },
        todosBySessionKey: {
          "dev_1:ses_revoked": [{ id: "gone-todo" }],
          "dev_1:ses_kept": [{ id: "kept-todo" }],
        },
        promptDraftBySessionId: {
          ses_revoked: "gone draft",
          ses_kept: "kept draft",
        },
        selectedModelBySessionId: {
          ses_revoked: { providerID: "p", modelID: "gone" },
          ses_kept: { providerID: "p", modelID: "kept" },
        },
        sessionProjectIndex: {
          ses_revoked: { deviceId: "dev_1", projectPath: "/app" },
          ses_kept: { deviceId: "dev_1", projectPath: "/app" },
        },
      },
      version: 5,
    });
    localStorage.setItem("code-mirror-web-state-v1", stale);
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: undefined,
    });

    await purgeIndexedDbSessionState("dev_1", "ses_revoked", 1000);

    // The legacy snapshot is sanitized in place, exactly like device purge:
    // this session's messages/drafts/todos/models/indexes are removed while
    // every unrelated session is preserved.
    const stored = JSON.parse(
      localStorage.getItem("code-mirror-web-state-v1") || "{}",
    );
    expect(stored.state.messagesBySessionKey).toEqual({
      "dev_1:ses_kept": [{ info: { id: "kept" }, parts: [] }],
    });
    expect(stored.state.todosBySessionKey).toEqual({
      "dev_1:ses_kept": [{ id: "kept-todo" }],
    });
    expect(stored.state.promptDraftBySessionId).toEqual({
      ses_kept: "kept draft",
    });
    expect(stored.state.selectedModelBySessionId).toEqual({
      ses_kept: { providerID: "p", modelID: "kept" },
    });
    expect(stored.state.sessionProjectIndex).toEqual({
      ses_kept: { deviceId: "dev_1", projectPath: "/app" },
    });

    // A reload/hydration reads the sanitized snapshot, so the revoked session
    // cannot resurface through the fallback read path.
    const rehydrated = JSON.parse(
      (await createIndexedDbStorage().getItem("code-mirror-web-state-v1")) ||
        "{}",
    );
    expect(rehydrated.state.messagesBySessionKey).toEqual({
      "dev_1:ses_kept": [{ info: { id: "kept" }, parts: [] }],
    });
    expect(rehydrated.state.promptDraftBySessionId).toEqual({
      ses_kept: "kept draft",
    });
    expect(rehydrated.state.selectedModelBySessionId).toEqual({
      ses_kept: { providerID: "p", modelID: "kept" },
    });
    expect(rehydrated.state.sessionProjectIndex).toEqual({
      ses_kept: { deviceId: "dev_1", projectPath: "/app" },
    });
  });

  it("rejects a hydration read that began before a session purge", async () => {
    const storage = createIndexedDbStorage();
    const stale = JSON.stringify({
      state: {
        promptDraftBySessionId: { ses_revoked: "gone", ses_kept: "keep" },
      },
      version: 5,
    });
    await storage.setItem("code-mirror-web-state-v1", stale);

    const read = storage.getItem("code-mirror-web-state-v1");
    await purgeIndexedDbSessionState("dev_1", "ses_revoked", Date.now() + 1);

    expect(await read).toBeNull();
  });

  it("restores a session tombstone only when an authoritative list started after it", async () => {
    const firstTab = createIndexedDbStorage();
    const secondTab = createIndexedDbStorage();
    const stale = JSON.stringify({
      state: {
        promptDraftBySessionId: { ses_revoked: "gone", ses_kept: "keep" },
      },
      version: 5,
    });
    await firstTab.setItem("code-mirror-web-state-v1", stale);
    await purgeIndexedDbSessionState("dev_1", "ses_revoked", 1000);
    await secondTab.setItem("code-mirror-web-state-v1", stale);

    await restoreIndexedDbSessionState("dev_1", "ses_revoked", 500);
    await secondTab.setItem("code-mirror-web-state-v1", stale);
    let stored = JSON.parse(
      (await firstTab.getItem("code-mirror-web-state-v1")) || "{}",
    );
    expect(stored.state.promptDraftBySessionId).toEqual({ ses_kept: "keep" });

    await restoreIndexedDbSessionState("dev_1", "ses_revoked", 2000);
    await secondTab.setItem("code-mirror-web-state-v1", stale);
    stored = JSON.parse(
      (await firstTab.getItem("code-mirror-web-state-v1")) || "{}",
    );
    expect(stored.state.promptDraftBySessionId).toEqual({
      ses_revoked: "gone",
      ses_kept: "keep",
    });
  });
});

describe("withCodeMirrorStore", () => {
  it("persists and reads a value through the kv store", async () => {
    await withCodeMirrorStore("kv", "readwrite", (store) =>
      store.put("hello", "greeting"),
    );
    expect(
      await withCodeMirrorStore("kv", "readonly", (store) =>
        store.get("greeting"),
      ),
    ).toBe("hello");
  });

  it("persists a value visible to the next read (end-to-end durability)", async () => {
    // End-to-end check: a write followed by a separate read must observe the new
    // value. The fix routes resolve through transaction.oncomplete so this reads
    // a fully committed store.
    await withCodeMirrorStore("kv", "readwrite", (store) =>
      store.put("after-commit", "probe"),
    );
    expect(
      await withCodeMirrorStore("kv", "readonly", (store) =>
        store.get("probe"),
      ),
    ).toBe("after-commit");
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
      store.transaction.addEventListener("complete", () =>
        order.push("transaction-complete"),
      );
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
    await expect(
      withCodeMirrorStore("kv", "readonly", (() => {
        throw new Error("boom");
      }) as never),
    ).rejects.toThrow("boom");
  });

  it("rejects when the transaction aborts", async () => {
    await expect(
      withCodeMirrorStore("kv", "readwrite", (store) => {
        store.put("never", "x");
        // Direct store-level abort rolls the transaction back.
        store.transaction.abort();
        return store.put("never", "x");
      }),
    ).rejects.toThrow();
  });

  it("does not double-settle when both request.onerror and transaction.onerror fire", async () => {
    // Force a request error by writing to an invalid key, then ensure we only get a
    // single rejection and the underlying database connection is closed exactly once.
    let closeCount = 0;
    const originalClose = IDBDatabase.prototype.close;
    const closeSpy = vi
      .spyOn(IDBDatabase.prototype, "close")
      .mockImplementation(function (this: IDBDatabase) {
        closeCount += 1;
        return originalClose.call(this);
      });

    try {
      await expect(
        withCodeMirrorStore("kv", "readwrite", (store) => {
          // Two consecutive puts where the second one will be aborted by IDB semantics
          // when the queue overflows the transaction — fake-indexeddb rejects the
          // request and triggers transaction.onerror before oncomplete fires.
          const first = store.put("first", "a");
          first.onerror = () => {
            /* swallow so request error also fires */
          };
          store.transaction.abort();
          const second = store.put("second", "b");
          second.onerror = () => {};
          return first;
        }),
      ).rejects.toThrow();

      expect(closeCount).toBe(1);
    } finally {
      closeSpy.mockRestore();
    }
  });
});

describe("IndexedDB schema v4", () => {
  it("clears v3 session messages while preserving kv data", async () => {
    await createV3Database();

    const db = await openMirrorStateDB();
    db.close();

    expect(
      await withCodeMirrorStore("kv", "readonly", (store) =>
        store.get("state"),
      ),
    ).toBe("persisted-selection");
    expect(
      await withCodeMirrorStore(SESSION_MESSAGES_STORE, "readonly", (store) =>
        store.getAll(),
      ),
    ).toEqual([]);
  });

  it("clears Pi message caches when upgrading a v9 database", async () => {
    await createV9Database();

    const db = await openMirrorStateDB();
    db.close();

    expect(
      await withCodeMirrorStore(SESSION_MESSAGES_STORE, "readonly", (store) =>
        store.getAllKeys(),
      ),
    ).toEqual(["dev_1:ses_1"]);
  });

  it("creates the stores and updatedAt index for a fresh v4 database", async () => {
    const db = await openMirrorStateDB();
    expect(Array.from(db.objectStoreNames)).toEqual(
      expect.arrayContaining(["kv", SESSION_MESSAGES_STORE]),
    );
    const transaction = db.transaction(SESSION_MESSAGES_STORE, "readonly");
    expect(
      transaction
        .objectStore(SESSION_MESSAGES_STORE)
        .indexNames.contains(SESSION_MESSAGES_UPDATED_AT_INDEX),
    ).toBe(true);
    db.close();
  });
});

async function createV9Database() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 9);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("kv");
      const messages = database.createObjectStore(SESSION_MESSAGES_STORE, {
        keyPath: "key",
      });
      messages.createIndex(SESSION_MESSAGES_UPDATED_AT_INDEX, "updatedAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(SESSION_MESSAGES_STORE, "readwrite");
    const store = transaction.objectStore(SESSION_MESSAGES_STORE);
    store.put({ key: "dev_1:pis_1", messages: [], updatedAt: 1 });
    store.put({ key: "dev_1:ses_1", messages: [], updatedAt: 1 });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
}

async function createV3Database() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 3);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("kv");
      const messages = database.createObjectStore(SESSION_MESSAGES_STORE, {
        keyPath: "key",
      });
      messages.createIndex(SESSION_MESSAGES_UPDATED_AT_INDEX, "updatedAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      ["kv", SESSION_MESSAGES_STORE],
      "readwrite",
    );
    transaction.objectStore("kv").put("persisted-selection", "state");
    transaction.objectStore(SESSION_MESSAGES_STORE).put({
      key: "dev_1:ses_1",
      messages: [{ info: { id: "legacy" }, parts: [] }],
      updatedAt: 1,
    });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
}

function deleteDatabase(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}
