import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, IDBObjectStore, indexedDB } from "fake-indexeddb";
import {
  cancelPendingMessageCacheAutoPrune,
  clearCachedSessionMessages,
  deleteCachedSessionMessages,
  flushPendingMessageCacheWrites,
  getCachedSessionMessages,
  getSessionMessageCacheStats,
  pruneCachedSessionMessages,
  SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS,
  SESSION_MESSAGE_PERSIST_DEBOUNCE_MS,
  SESSION_MESSAGES_STORE_NAME,
  SESSION_MESSAGES_UPDATED_AT_INDEX_NAME,
  setCachedSessionMessages,
} from "./messageCacheDb";

const DB_NAME = "code-mirror-web-state";
const PERSIST_FLUSH_BUFFER_MS = 250;

beforeEach(async () => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  cancelPendingMessageCacheAutoPrune();
  await deleteDatabase(DB_NAME);
});

afterEach(async () => {
  cancelPendingMessageCacheAutoPrune();
  await deleteDatabase(DB_NAME);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("messageCacheDb", () => {
  it("stores and restores messages by session key", async () => {
    await persist(setCachedSessionMessages("dev_1:ses_1", [message("msg_1"), message("msg_2")]));

    expect((await getCachedSessionMessages("dev_1:ses_1")).map((item) => item.info.id)).toEqual(["msg_1", "msg_2"]);
  });

  it("keeps only the latest 500 messages per session", async () => {
    await persist(setCachedSessionMessages("dev_1:ses_1", Array.from({ length: 505 }, (_, index) => message(`msg_${index}`))));

    const messages = await getCachedSessionMessages("dev_1:ses_1");
    expect(messages).toHaveLength(500);
    expect(messages[0]?.info.id).toBe("msg_5");
    expect(messages.at(-1)?.info.id).toBe("msg_504");
  });

  it("coalesces burst writes to the same session key into one IndexedDB write", async () => {
    const putCount = await countSessionPuts(async () => {
      const writes = [
        setCachedSessionMessages("dev_1:ses_1", [message("msg_a")]),
        setCachedSessionMessages("dev_1:ses_1", [message("msg_b")]),
        setCachedSessionMessages("dev_1:ses_1", [message("msg_c")]),
      ];
      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
      await Promise.all(writes);
    });

    expect(putCount).toBe(1);
    expect((await getCachedSessionMessages("dev_1:ses_1")).map((item) => item.info.id)).toEqual(["msg_c"]);
  });

  it("serializes writes for distinct keys without interleaving", async () => {
    const putCount = await countSessionPuts(async () => {
      const writes = [
        setCachedSessionMessages("kA", [message("a1")]),
        setCachedSessionMessages("kB", [message("b1")]),
        setCachedSessionMessages("kA", [message("a2")]),
        setCachedSessionMessages("kB", [message("b2")]),
      ];
      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
      await Promise.all(writes);
    });

    expect(putCount).toBe(2);
    expect((await getCachedSessionMessages("kA")).map((item) => item.info.id)).toEqual(["a2"]);
    expect((await getCachedSessionMessages("kB")).map((item) => item.info.id)).toEqual(["b2"]);
  });

  it("prunes oldest sessions by updatedAt first", async () => {
    vi.setSystemTime(1_000_000_000);
    await persist(setCachedSessionMessages("dev:old", [message("msg_old")]));
    vi.setSystemTime(3_000_000_000);
    await persist(setCachedSessionMessages("dev:mid", [message("msg_mid")]));
    vi.setSystemTime(5_000_000_000);
    await persist(setCachedSessionMessages("dev:new", [message("msg_new")]));

    await pruneCachedSessionMessages(1);

    expect(await getSessionMessageCacheStats()).toMatchObject({ available: true, sessionCount: 1, messageCount: 1 });
    expect((await getCachedSessionMessages("dev:new")).map((item) => item.info.id)).toEqual(["msg_new"]);
    expect(await getCachedSessionMessages("dev:old")).toEqual([]);
    expect(await getCachedSessionMessages("dev:mid")).toEqual([]);
  });

  it("prunes without scanning full message payloads via getAll", async () => {
    await persist(setCachedSessionMessages("dev:fat", [bigMessage("fat_0")]));
    await persist(setCachedSessionMessages("dev:kept", [message("kept")]));

    const sessionGetAllCalls: number[] = [];
    const originalGetAll = IDBObjectStore.prototype.getAll;
    const getAllSpy = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      if (this.name === SESSION_MESSAGES_STORE_NAME) sessionGetAllCalls.push(Date.now());
      return originalGetAll.apply(this, args as Parameters<typeof originalGetAll>);
    });

    try {
      await pruneCachedSessionMessages(1);
      expect(sessionGetAllCalls).toEqual([]);
    } finally {
      getAllSpy.mockRestore();
    }

    expect(await getSessionMessageCacheStats()).toMatchObject({ available: true, sessionCount: 1, messageCount: 1 });
    expect((await getCachedSessionMessages("dev:kept")).map((item) => item.info.id)).toEqual(["kept"]);
  });

  it("flushes each coalescing window even when writes keep arriving (no starvation)", async () => {
    const putTimes: number[] = [];
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      if (this.name === SESSION_MESSAGES_STORE_NAME) putTimes.push(Date.now());
      return originalPut.apply(this, args as Parameters<typeof originalPut>);
    });

    try {
      const writes: Promise<void>[] = [];
      // 10 writes at 100ms cadence over 1s. With fixed-window coalescing the natural
      // timer fires at every 500ms boundary, so a sustained burst is persisted at a
      // bounded cadence instead of being deferred until the stream stops.
      for (let i = 0; i < 10; i += 1) {
        writes.push(setCachedSessionMessages("k1", [message(`m_${i}`)]));
        await vi.advanceTimersByTimeAsync(100);
      }
      await Promise.all(writes);

      // Strict assertion: at least 2 puts fired during the running burst. A
      // trailing flushPendingMessageCacheWrites would also push the count past 1;
      // the >= 2 requirement pins the natural-window behaviour.
      expect(putTimes.length).toBeGreaterThanOrEqual(2);

      await flushPendingMessageCacheWrites();
    } finally {
      putSpy.mockRestore();
    }
  });

  it("coalesces writes inside one coalescing window into the latest snapshot", async () => {
    const putRecords: Array<{ messages: Array<{ info: { id: string } }> }> = [];
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      if (this.name === SESSION_MESSAGES_STORE_NAME) {
        const record = args[0] as { messages: Array<{ info: { id: string } }> };
        putRecords.push(record);
      }
      return originalPut.apply(this, args as Parameters<typeof originalPut>);
    });

    try {
      const writes: Promise<void>[] = [];
      // 10 writes spread across 360ms — all inside the same 500ms window.
      for (let i = 0; i < 10; i += 1) {
        writes.push(setCachedSessionMessages("k1", [message(`m_${i}`)]));
        if (i < 9) await vi.advanceTimersByTimeAsync(40);
      }

      // Mid-window check: no flush should have happened yet.
      expect(putRecords).toEqual([]);

      // Cross the 500ms boundary to fire the timer.
      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS - 360);
      await flushPendingMessageCacheWrites();
      await Promise.all(writes);

      // Exactly one put with the latest snapshot — not N copies.
      expect(putRecords.length).toBe(1);
      expect(putRecords[0].messages.map((m) => m.info.id)).toEqual(["m_9"]);
    } finally {
      putSpy.mockRestore();
    }
  });

  it("does not call prune transaction.count during writes inside the per-minute debounce window", async () => {
    const countSpy = vi.spyOn(IDBObjectStore.prototype, "count");
    try {
      const writes = [
        setCachedSessionMessages("k1", [message("a")]),
        setCachedSessionMessages("k2", [message("b")]),
        setCachedSessionMessages("k1", [message("a2")]),
      ];
      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
      await flushPendingMessageCacheWrites();
      await Promise.all(writes);

      // No prune during the per-minute window. pruneCachedSessionMessages is the only
      // caller of store.count() on the session store.
      expect(countSpy).not.toHaveBeenCalled();
    } finally {
      countSpy.mockRestore();
    }
  });

  it("runs auto-prune at most once per minute via single-flight", async () => {
    const countSpy = vi.spyOn(IDBObjectStore.prototype, "count");
    try {
      // Each successful write schedules an auto-prune. With single-flight, only the
      // first schedule across many writes arms the timer; subsequent calls are no-ops.
      for (let i = 0; i < 5; i += 1) {
        const write = setCachedSessionMessages(`k${i}`, [message(`m_${i}`)]);
        await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
        await flushPendingMessageCacheWrites();
        await write;
      }

      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS);
      await flushPendingMessageCacheWrites();

      expect(countSpy).toHaveBeenCalledTimes(1);
    } finally {
      countSpy.mockRestore();
    }
  });

  it("cancelPendingMessageCacheAutoPrune prevents an un-fired prune timer from running", async () => {
    const countSpy = vi.spyOn(IDBObjectStore.prototype, "count");
    try {
      const write = setCachedSessionMessages("k1", [message("m")]);
      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
      await flushPendingMessageCacheWrites();
      await write;

      // Cancel before the auto-prune window elapses — the timer's setTimeout is cleared.
      cancelPendingMessageCacheAutoPrune();

      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS);
      await flushPendingMessageCacheWrites();

      expect(countSpy).not.toHaveBeenCalled();
    } finally {
      countSpy.mockRestore();
    }
  });

  it("resolves the setCachedSessionMessages promise even when IndexedDB writes fail", async () => {
    // Force every write to abort its transaction. Each set promise still resolves,
    // never rejects, and the writer queue keeps running for subsequent writes.
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      if (this.name === SESSION_MESSAGES_STORE_NAME) {
        const req = originalPut.call(this, args[0] as object, args[1] as IDBValidKey | undefined);
        req.transaction?.abort();
        return req;
      }
      return originalPut.apply(this, args as Parameters<typeof originalPut>);
    });

    try {
      const writePromise = setCachedSessionMessages("k1", [message("msg_1")]);
      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
      await flushPendingMessageCacheWrites();
      await expect(writePromise).resolves.toBeUndefined();

      const writePromise2 = setCachedSessionMessages("k2", [message("msg_2")]);
      await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
      await flushPendingMessageCacheWrites();
      await expect(writePromise2).resolves.toBeUndefined();
    } finally {
      putSpy.mockRestore();
    }
  });

  it("clear cancels pending writes so the store stays empty", async () => {
    setCachedSessionMessages("k1", [message("msg_1")]);
    setCachedSessionMessages("k2", [message("msg_2")]);
    await vi.advanceTimersByTimeAsync(200);

    await clearCachedSessionMessages();

    expect(await getSessionMessageCacheStats()).toMatchObject({ available: true, sessionCount: 0, messageCount: 0 });
    expect(await flushPendingMessageCacheWrites()).toBeUndefined();
  });

  it("delete on a pending key prevents the queued snapshot from being written", async () => {
    setCachedSessionMessages("k1", [message("msg_1")]);
    setCachedSessionMessages("k2", [message("msg_2")]);
    await vi.advanceTimersByTimeAsync(200);

    await deleteCachedSessionMessages("k1");
    await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
    await flushPendingMessageCacheWrites();

    expect(await getCachedSessionMessages("k1")).toEqual([]);
    expect((await getCachedSessionMessages("k2")).map((item) => item.info.id)).toEqual(["msg_2"]);
  });

  it("clear resolves promises for previously queued writes", async () => {
    const pendingWrite = setCachedSessionMessages("k1", [message("msg_1")]);
    await vi.advanceTimersByTimeAsync(200);

    await clearCachedSessionMessages();
    await expect(pendingWrite).resolves.toBeUndefined();
  });

  it("reports stats and clears all session message caches", async () => {
    await persist(setCachedSessionMessages("dev_1:ses_1", [message("msg_1"), message("msg_2")]));
    await persist(setCachedSessionMessages("dev_1:ses_2", [message("msg_3")]));

    expect(await getSessionMessageCacheStats()).toMatchObject({ available: true, sessionCount: 2, messageCount: 3 });

    await clearCachedSessionMessages();

    expect(await getSessionMessageCacheStats()).toMatchObject({ available: true, sessionCount: 0, messageCount: 0 });
  });
});

describe("indexedDbStorage migration", () => {
  it("adds the updatedAt index when upgrading from v2 to v3", async () => {
    await createV2Store();

    await getCachedSessionMessages("seed");

    const dbInfo = await new Promise<{ hasIndex: boolean; storedValue: unknown }>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 3);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(SESSION_MESSAGES_STORE_NAME, "readonly");
        const store = tx.objectStore(SESSION_MESSAGES_STORE_NAME);
        const hasIndex = store.indexNames.contains(SESSION_MESSAGES_UPDATED_AT_INDEX_NAME);
        const getRequest = store.get("seed");
        getRequest.onsuccess = () => {
          db.close();
          resolve({ hasIndex, storedValue: getRequest.result });
        };
        getRequest.onerror = () => {
          db.close();
          reject(getRequest.error);
        };
      };
      request.onerror = () => reject(request.error);
    });

    expect(dbInfo.hasIndex).toBe(true);
    expect((dbInfo.storedValue as { messages?: Array<{ info: { id: string } }> } | undefined)?.messages?.map((m) => m.info.id)).toEqual(["seed"]);
  });
});

async function persist(writePromise: Promise<void>) {
  await vi.advanceTimersByTimeAsync(SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS);
  await flushPendingMessageCacheWrites();
  await writePromise;
}

async function countSessionPuts(run: () => Promise<void>) {
  let count = 0;
  const originalPut = IDBObjectStore.prototype.put;
  const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    if (this.name === SESSION_MESSAGES_STORE_NAME) count += 1;
    return originalPut.apply(this, args as Parameters<typeof originalPut>);
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return count;
}

async function createV2Store() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(SESSION_MESSAGES_STORE_NAME)) {
        database.createObjectStore(SESSION_MESSAGES_STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(SESSION_MESSAGES_STORE_NAME, "readwrite");
    tx.objectStore(SESSION_MESSAGES_STORE_NAME).put({ key: "seed", messages: [message("seed")], updatedAt: 1 });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

function message(id: string) {
  return { info: { id, role: "assistant" }, parts: [{ type: "text", text: id }] };
}

function bigMessage(id: string) {
  const text = "x".repeat(50_000);
  return { info: { id, role: "assistant" }, parts: [{ type: "text", text }] };
}

function deleteDatabase(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}
