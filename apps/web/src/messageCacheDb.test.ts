import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, IDBObjectStore, indexedDB } from "fake-indexeddb";
import {
  DELETED_GLOBAL_STORE,
  DELETED_SESSIONS_STORE,
  GLOBAL_SCOPE_KEY,
  openMirrorStateDB,
  publishIndexedDbPurgeSignal,
  subscribeToIndexedDbPurgeSignals,
  type IndexedDbPurgeSignal,
} from "./indexedDbStorage";
import {
  cancelPendingMessageCacheAutoPrune,
  clearCachedSessionMessages,
  deleteCachedSessionMessages,
  deleteCachedDeviceSessionMessages,
  flushPendingMessageCacheWrites,
  getCachedSessionMessageStats,
  getCachedSessionMessages,
  listCachedSessionMessageSummaries,
  getSessionMessageCacheStats,
  pruneCachedSessionMessages,
  restoreCachedDeviceSessionMessages,
  restoreCachedSessionMessages,
  SESSION_MESSAGE_AUTO_PRUNE_INTERVAL_MS,
  SESSION_MESSAGE_PERSIST_DEBOUNCE_MS,
  SESSION_MESSAGES_STORE_NAME,
  setCachedSessionMessages,
} from "./messageCacheDb";

const DB_NAME = "code-mirror-web-state";
const PERSIST_FLUSH_BUFFER_MS = 250;

beforeEach(async () => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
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
    await persist(
      setCachedSessionMessages("dev_1:ses_1", [
        message("msg_1"),
        message("msg_2"),
      ]),
    );

    expect(
      (await getCachedSessionMessages("dev_1:ses_1")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["msg_1", "msg_2"]);
  });

  it("lists per-session cache summaries with size and update time", async () => {
    await persist(
      setCachedSessionMessages("dev_list:ses_1", [
        message("msg_1"),
        message("msg_2"),
      ]),
    );
    await persist(
      setCachedSessionMessages("dev_list:ses_2", [message("msg_3")]),
    );

    const result = await listCachedSessionMessageSummaries();
    expect(result.available).toBe(true);
    expect(result.items).toHaveLength(2);
    const first = result.items.find((item) => item.key === "dev_list:ses_1");
    expect(first).toMatchObject({
      deviceId: "dev_list",
      sessionId: "ses_1",
      messageCount: 2,
    });
    expect(first?.sizeBytes).toBeGreaterThan(0);
  });

  it("reports per-session cached message count and byte size", async () => {
    await persist(
      setCachedSessionMessages("dev_stats:ses_1", [
        message("msg_1"),
        message("msg_2"),
      ]),
    );

    const stats = await getCachedSessionMessageStats("dev_stats:ses_1");
    expect(stats.available).toBe(true);
    expect(stats.messageCount).toBe(2);
    expect(stats.sizeBytes).toBeGreaterThan(0);
    await expect(
      getCachedSessionMessageStats("dev_stats:missing"),
    ).resolves.toMatchObject({ available: true, messageCount: 0, sizeBytes: 2 });
  });

  it("does not recreate a deleted device's records while preserving other devices", async () => {
    await persist(
      setCachedSessionMessages("dev_deleted:before", [message("before")]),
    );
    await persist(
      setCachedSessionMessages("dev_kept:session", [message("kept")]),
    );

    await deleteCachedDeviceSessionMessages("dev_deleted");
    await persist(
      setCachedSessionMessages("dev_deleted:after", [message("after")]),
    );

    expect(await getCachedSessionMessages("dev_deleted:before")).toEqual([]);
    expect(await getCachedSessionMessages("dev_deleted:after")).toEqual([]);
    expect(
      (await getCachedSessionMessages("dev_kept:session")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["kept"]);
  });

  it("deletes a queued write before allowing a later tombstone-checked write to resolve", async () => {
    const queued = setCachedSessionMessages("dev_deleted:queued", [
      message("queued"),
    ]);
    const purge = deleteCachedDeviceSessionMessages("dev_deleted");
    await flushPendingMessageCacheWrites();
    await Promise.all([queued, purge]);
    await persist(
      setCachedSessionMessages("dev_deleted:later", [message("later")]),
    );

    expect(await getCachedSessionMessages("dev_deleted:queued")).toEqual([]);
    expect(await getCachedSessionMessages("dev_deleted:later")).toEqual([]);
  });

  it("allows caching again after reversible access-loss cleanup", async () => {
    await persist(
      setCachedSessionMessages("dev_shared:before", [message("before")]),
    );
    await deleteCachedDeviceSessionMessages("dev_shared", false);
    await persist(
      setCachedSessionMessages("dev_shared:after", [message("after")]),
    );

    expect(
      (await getCachedSessionMessages("dev_shared:after")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["after"]);
  });

  it("restores message caching only when an authoritative response restores access", async () => {
    await deleteCachedDeviceSessionMessages("dev_shared");
    await deleteCachedDeviceSessionMessages("dev_hard_deleted");
    await persist(
      setCachedSessionMessages("dev_shared:blocked", [message("blocked")]),
    );
    expect(await getCachedSessionMessages("dev_shared:blocked")).toEqual([]);

    await restoreCachedDeviceSessionMessages("dev_shared", Date.now() + 1);
    await persist(
      setCachedSessionMessages("dev_shared:restored", [message("restored")]),
    );
    await persist(
      setCachedSessionMessages("dev_hard_deleted:blocked", [
        message("blocked"),
      ]),
    );

    expect(
      (await getCachedSessionMessages("dev_shared:restored")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["restored"]);
    expect(await getCachedSessionMessages("dev_hard_deleted:blocked")).toEqual(
      [],
    );
  });

  it("canonicalizes message and part order at the disk cache boundary", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_order", [
        {
          info: { id: "m2", createdTime: 2 },
          parts: [{ id: "p2" }, { id: "p1" }],
        },
        {
          info: { id: "m1", createdTime: 1 },
          parts: [{ text: "provisional" }, { id: "p1" }],
        },
      ]),
    );

    const messages = await getCachedSessionMessages("dev_1:ses_order");
    expect(messages.map((item) => item.info.id)).toEqual(["m1", "m2"]);
    expect(messages[0]?.parts.map((part) => part.id || part.text)).toEqual([
      "p1",
      "provisional",
    ]);
    expect(messages[1]?.parts.map((part) => part.id)).toEqual(["p1", "p2"]);
  });

  it("migrates legacy creation time and filters persisted orphan placeholders", async () => {
    await putRawSessionMessages("dev_1:ses_legacy", [
      { info: { id: "msg_orphan" }, parts: [{ id: "part_orphan" }] },
      {
        info: { id: "msg_raw", time: { created: 20 } },
        parts: [{ id: "part_raw" }],
      },
      { info: { id: "msg_normal", createdTime: 30 }, parts: [] },
    ]);

    const messages = await getCachedSessionMessages("dev_1:ses_legacy");
    expect(messages.map((message) => message.info.id)).toEqual([
      "msg_raw",
      "msg_normal",
    ]);
    expect(messages[0]?.info.createdTime).toBe(20);
    expect(messages[1]?.info.createdTime).toBe(30);
  });

  it("keeps only the latest 500 messages per session", async () => {
    await persist(
      setCachedSessionMessages(
        "dev_1:ses_1",
        Array.from({ length: 505 }, (_, index) => message(`msg_${index}`)),
      ),
    );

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
      await vi.advanceTimersByTimeAsync(
        SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
      );
      await Promise.all(writes);
    });

    expect(putCount).toBe(1);
    expect(
      (await getCachedSessionMessages("dev_1:ses_1")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["msg_c"]);
  });

  it("serializes writes for distinct keys without interleaving", async () => {
    const putCount = await countSessionPuts(async () => {
      const writes = [
        setCachedSessionMessages("kA", [message("a1")]),
        setCachedSessionMessages("kB", [message("b1")]),
        setCachedSessionMessages("kA", [message("a2")]),
        setCachedSessionMessages("kB", [message("b2")]),
      ];
      await vi.advanceTimersByTimeAsync(
        SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
      );
      await Promise.all(writes);
    });

    expect(putCount).toBe(2);
    expect(
      (await getCachedSessionMessages("kA")).map((item) => item.info.id),
    ).toEqual(["a2"]);
    expect(
      (await getCachedSessionMessages("kB")).map((item) => item.info.id),
    ).toEqual(["b2"]);
  });

  it("prunes oldest sessions by updatedAt first", async () => {
    vi.setSystemTime(1_000_000_000);
    await persist(setCachedSessionMessages("dev:old", [message("msg_old")]));
    vi.setSystemTime(3_000_000_000);
    await persist(setCachedSessionMessages("dev:mid", [message("msg_mid")]));
    vi.setSystemTime(5_000_000_000);
    await persist(setCachedSessionMessages("dev:new", [message("msg_new")]));

    await pruneCachedSessionMessages(1);

    expect(await getSessionMessageCacheStats()).toMatchObject({
      available: true,
      sessionCount: 1,
      messageCount: 1,
    });
    expect(
      (await getCachedSessionMessages("dev:new")).map((item) => item.info.id),
    ).toEqual(["msg_new"]);
    expect(await getCachedSessionMessages("dev:old")).toEqual([]);
    expect(await getCachedSessionMessages("dev:mid")).toEqual([]);
  });

  it("prunes without scanning full message payloads via getAll", async () => {
    await persist(setCachedSessionMessages("dev:fat", [bigMessage("fat_0")]));
    await persist(setCachedSessionMessages("dev:kept", [message("kept")]));

    const sessionGetAllCalls: number[] = [];
    const originalGetAll = IDBObjectStore.prototype.getAll;
    const getAllSpy = vi
      .spyOn(IDBObjectStore.prototype, "getAll")
      .mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        if (this.name === SESSION_MESSAGES_STORE_NAME)
          sessionGetAllCalls.push(Date.now());
        return originalGetAll.apply(
          this,
          args as Parameters<typeof originalGetAll>,
        );
      });

    try {
      await pruneCachedSessionMessages(1);
      expect(sessionGetAllCalls).toEqual([]);
    } finally {
      getAllSpy.mockRestore();
    }

    expect(await getSessionMessageCacheStats()).toMatchObject({
      available: true,
      sessionCount: 1,
      messageCount: 1,
    });
    expect(
      (await getCachedSessionMessages("dev:kept")).map((item) => item.info.id),
    ).toEqual(["kept"]);
  });

  it("flushes each coalescing window even when writes keep arriving (no starvation)", async () => {
    const putTimes: number[] = [];
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        if (this.name === SESSION_MESSAGES_STORE_NAME)
          putTimes.push(Date.now());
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
    const putSpy = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        if (this.name === SESSION_MESSAGES_STORE_NAME) {
          const record = args[0] as {
            messages: Array<{ info: { id: string } }>;
          };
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
      await vi.advanceTimersByTimeAsync(
        SESSION_MESSAGE_PERSIST_DEBOUNCE_MS - 360,
      );
      await flushPendingMessageCacheWrites();
      await Promise.all(writes);

      // Exactly one put with the latest snapshot — not N copies.
      expect(putRecords.length).toBe(1);
      expect(putRecords[0].messages.map((m) => m.info.id)).toEqual(["m_9"]);
    } finally {
      putSpy.mockRestore();
    }
  });

  it("reads pending snapshots before durable data and isolates nested parts", async () => {
    await putRawSessionMessages("k1", [message("old")]);
    const next = {
      info: { id: "new", role: "assistant", createdTime: 2 },
      parts: [{ type: "tool", state: { count: 1 } }],
    };
    const pending = setCachedSessionMessages("k1", [next]);
    const read = await getCachedSessionMessages("k1");
    expect(read.map((item) => item.info.id)).toEqual(["new"]);
    (read[0].parts[0] as { state: { count: number } }).state.count = 99;
    expect(
      (await getCachedSessionMessages("k1"))[0].parts[0],
    ).toEqual(next.parts[0]);
    await vi.advanceTimersByTimeAsync(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );
    await pending;
  });

  it("does not call prune transaction.count during writes inside the per-minute debounce window", async () => {
    const countSpy = vi.spyOn(IDBObjectStore.prototype, "count");
    try {
      const writes = [
        setCachedSessionMessages("k1", [message("a")]),
        setCachedSessionMessages("k2", [message("b")]),
        setCachedSessionMessages("k1", [message("a2")]),
      ];
      await vi.advanceTimersByTimeAsync(
        SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
      );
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
        await vi.advanceTimersByTimeAsync(
          SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
        );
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
      await vi.advanceTimersByTimeAsync(
        SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
      );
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
    const putSpy = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        if (this.name === SESSION_MESSAGES_STORE_NAME) {
          const req = originalPut.call(
            this,
            args[0] as object,
            args[1] as IDBValidKey | undefined,
          );
          req.transaction?.abort();
          return req;
        }
        return originalPut.apply(this, args as Parameters<typeof originalPut>);
      });

    try {
      const writePromise = setCachedSessionMessages("k1", [message("msg_1")]);
      await vi.advanceTimersByTimeAsync(
        SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
      );
      await flushPendingMessageCacheWrites();
      await expect(writePromise).resolves.toBeUndefined();

      const writePromise2 = setCachedSessionMessages("k2", [message("msg_2")]);
      await vi.advanceTimersByTimeAsync(
        SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
      );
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

    expect(await getSessionMessageCacheStats()).toMatchObject({
      available: true,
      sessionCount: 0,
      messageCount: 0,
    });
    expect(await flushPendingMessageCacheWrites()).toBeUndefined();
  });

  it("delete on a pending key prevents the queued snapshot from being written", async () => {
    setCachedSessionMessages("k1", [message("msg_1")]);
    setCachedSessionMessages("k2", [message("msg_2")]);
    await vi.advanceTimersByTimeAsync(200);

    await deleteCachedSessionMessages("k1");
    await vi.advanceTimersByTimeAsync(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );
    await flushPendingMessageCacheWrites();

    expect(await getCachedSessionMessages("k1")).toEqual([]);
    expect(
      (await getCachedSessionMessages("k2")).map((item) => item.info.id),
    ).toEqual(["msg_2"]);
  });

  it("deletes every durable record for one device and returns its session IDs", async () => {
    await putRawSessionMessages("dev_deleted:reload_only", [
      message("deleted"),
    ]);
    await putRawSessionMessages("dev_deleted:also_deleted", [
      message("deleted_2"),
    ]);
    await putRawSessionMessages("dev_kept:kept", [message("kept")]);

    await expect(
      deleteCachedDeviceSessionMessages("dev_deleted"),
    ).resolves.toEqual(expect.arrayContaining(["reload_only", "also_deleted"]));

    expect(await getCachedSessionMessages("dev_deleted:reload_only")).toEqual(
      [],
    );
    expect(await getCachedSessionMessages("dev_deleted:also_deleted")).toEqual(
      [],
    );
    expect(
      (await getCachedSessionMessages("dev_kept:kept")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["kept"]);
  });

  it("clear resolves promises for previously queued writes", async () => {
    const pendingWrite = setCachedSessionMessages("k1", [message("msg_1")]);
    await vi.advanceTimersByTimeAsync(200);

    await clearCachedSessionMessages();
    await expect(pendingWrite).resolves.toBeUndefined();
  });

  it("reports stats and clears all session message caches", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_1", [
        message("msg_1"),
        message("msg_2"),
      ]),
    );
    await persist(setCachedSessionMessages("dev_1:ses_2", [message("msg_3")]));

    expect(await getSessionMessageCacheStats()).toMatchObject({
      available: true,
      sessionCount: 2,
      messageCount: 3,
    });

    await clearCachedSessionMessages();

    expect(await getSessionMessageCacheStats()).toMatchObject({
      available: true,
      sessionCount: 0,
      messageCount: 0,
    });
  });

  it("invalidates remote device snapshots and pending writers without affecting other devices", async () => {
    await persist(setCachedSessionMessages("dev_remote:ready", [message("old")]));
    const pending = setCachedSessionMessages("dev_remote:pending", [message("pending")]);
    await persist(setCachedSessionMessages("dev_kept:ready", [message("kept")]));

    publishIndexedDbPurgeSignal({ scope: "device", deviceId: "dev_remote" });
    await expect(pending).resolves.toBeUndefined();

    expect(await getCachedSessionMessages("dev_remote:ready")).toEqual([]);
    expect(await getCachedSessionMessages("dev_remote:pending")).toEqual([]);
    expect((await getCachedSessionMessages("dev_kept:ready")).map((m) => m.info.id)).toEqual(["kept"]);
  });

  it("invalidates remote global snapshots and pending writers", async () => {
    await persist(setCachedSessionMessages("dev_a:ready", [message("old_a")]));
    await persist(setCachedSessionMessages("dev_b:ready", [message("old_b")]));
    const pending = setCachedSessionMessages("dev_a:pending", [message("pending")]);

    publishIndexedDbPurgeSignal({ scope: "global" });
    await expect(pending).resolves.toBeUndefined();

    expect(await getCachedSessionMessages("dev_a:ready")).toEqual([]);
    expect(await getCachedSessionMessages("dev_b:ready")).toEqual([]);
  });

  it("purges one session end-to-end while preserving other sessions and devices", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("target_old")]),
    );
    await persist(setCachedSessionMessages("dev_1:ses_kept", [message("kept")]));
    await persist(
      setCachedSessionMessages("dev_2:ses_other", [message("other_device")]),
    );

    const inFlight = getCachedSessionMessages("dev_1:ses_target");
    const pendingWrite = setCachedSessionMessages("dev_1:ses_target", [
      message("target_pending"),
    ]);

    await deleteCachedSessionMessages("dev_1:ses_target");

    expect(await inFlight).toEqual([]);
    await expect(pendingWrite).resolves.toBeUndefined();
    expect(await getCachedSessionMessages("dev_1:ses_target")).toEqual([]);
    expect(
      (await getCachedSessionMessages("dev_1:ses_kept")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["kept"]);
    expect(
      (await getCachedSessionMessages("dev_2:ses_other")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["other_device"]);
  });

  it("invalidates a session's readable snapshot and pending write without touching other sessions", async () => {
    setCachedSessionMessages("dev_1:ses_target", [message("readable")]);
    const pending = setCachedSessionMessages("dev_1:ses_kept", [
      message("kept_pending"),
    ]);

    publishIndexedDbPurgeSignal({
      scope: "session",
      deviceId: "dev_1",
      sessionId: "ses_target",
    });

    expect(await getCachedSessionMessages("dev_1:ses_target")).toEqual([]);
    await vi.advanceTimersByTimeAsync(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );
    await flushPendingMessageCacheWrites();
    await expect(pending).resolves.toBeUndefined();
    expect(
      (await getCachedSessionMessages("dev_1:ses_kept")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["kept_pending"]);
  });

  it("invalidates an in-flight session read that resolves after the purge signal lands", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("old")]),
    );
    await persist(setCachedSessionMessages("dev_1:ses_kept", [message("kept")]));

    const inFlight = getCachedSessionMessages("dev_1:ses_target");
    publishIndexedDbPurgeSignal({
      scope: "session",
      deviceId: "dev_1",
      sessionId: "ses_target",
    });

    expect(await inFlight).toEqual([]);
    expect(
      (await getCachedSessionMessages("dev_1:ses_kept")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["kept"]);
  });

  it("blocks a stale pending write from resurrecting a purged session", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("before")]),
    );
    await persist(setCachedSessionMessages("dev_1:ses_kept", [message("kept")]));

    await deleteCachedSessionMessages("dev_1:ses_target");
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("resurrected")]),
    );

    expect(await getCachedSessionMessages("dev_1:ses_target")).toEqual([]);
    expect(
      (await getCachedSessionMessages("dev_1:ses_kept")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["kept"]);
  });

  it("publishes the session purge signal carrying purgeAt even when IndexedDB is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((signal) => {
      signals.push(signal);
    });
    try {
      await deleteCachedSessionMessages("dev_1:ses_revoked");
      // The durable tombstone cannot be written without IndexedDB, but the
      // purge signal still fires so mounted same-tab and other-tab subscribers
      // remove the session from hook-visible resources. The signal carries
      // purgeAt so subscribers can compare against the mounted revision.
      expect(signals).toHaveLength(1);
      expect(signals[0].scope).toBe("session");
      const sessionSignal = signals[0] as { scope: "session"; deviceId: string; sessionId: string; purgeAt?: number };
      expect(sessionSignal.deviceId).toBe("dev_1");
      expect(sessionSignal.sessionId).toBe("ses_revoked");
      expect(typeof sessionSignal.purgeAt).toBe("number");
    } finally {
      unsubscribe();
    }
  });

  it("restores a purged session only when an authoritative list reauthorizes it", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("before")]),
    );
    await deleteCachedSessionMessages("dev_1:ses_target", 1000);

    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("blocked")]),
    );
    expect(await getCachedSessionMessages("dev_1:ses_target")).toEqual([]);

    await restoreCachedSessionMessages("dev_1", "ses_target", 500);
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("still_blocked")]),
    );
    expect(await getCachedSessionMessages("dev_1:ses_target")).toEqual([]);

    await restoreCachedSessionMessages("dev_1", "ses_target", 2000);
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("restored")]),
    );
    expect(
      (await getCachedSessionMessages("dev_1:ses_target")).map(
        (item) => item.info.id,
      ),
    ).toEqual(["restored"]);
  });

  it("a device purge preserves a newer existing per-session tombstone", async () => {
    // Pre-seed a newer session tombstone for dev_1:ses_target. A device
    // purge must NOT erase it: the device tombstone already covers
    // device-wide cleanup while present, and the session tombstone will
    // continue to block any stale session writes that arrive after the
    // device purge until an authoritative list started after the tombstone
    // lifts it.
    const newerTime = Date.now() + 60_000;
    const db = await openMirrorStateDB();
    const seedTx = db.transaction(DELETED_SESSIONS_STORE, "readwrite");
    seedTx.objectStore(DELETED_SESSIONS_STORE).put(
      { createdAt: newerTime },
      "dev_1:ses_target",
    );
    await new Promise<void>((resolve) => {
      seedTx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    await deleteCachedDeviceSessionMessages("dev_1");

    const db2 = await openMirrorStateDB();
    const checkTx = db2.transaction(DELETED_SESSIONS_STORE, "readonly");
    const req = checkTx
      .objectStore(DELETED_SESSIONS_STORE)
      .get("dev_1:ses_target") as IDBRequest<{ createdAt: number } | undefined>;
    const tombstone = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      checkTx.oncomplete = () => db2.close();
    });
    expect(tombstone?.createdAt).toBe(newerTime);
  });

  it("a newer session tombstone continues to block stale session writes after an older device purge", async () => {
    // Pre-seed a newer session tombstone for dev_1:ses_target, then trigger
    // an older device purge. The session tombstone is preserved; a stale
    // session write captured BEFORE both purges must NOT resurrect the
    // session after the device purge runs.
    const sessionTombstoneTime = Date.now() + 60_000;
    const db = await openMirrorStateDB();
    const seedTx = db.transaction(DELETED_SESSIONS_STORE, "readwrite");
    seedTx.objectStore(DELETED_SESSIONS_STORE).put(
      { createdAt: sessionTombstoneTime },
      "dev_1:ses_target",
    );
    await new Promise<void>((resolve) => {
      seedTx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    const staleWrite = setCachedSessionMessages("dev_1:ses_target", [
      message("stale_after_device_purge"),
    ]);
    await deleteCachedDeviceSessionMessages("dev_1");
    await vi.advanceTimersByTimeAsync(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );
    await flushPendingMessageCacheWrites();
    await expect(staleWrite).resolves.toBeUndefined();

    expect(await getCachedSessionMessages("dev_1:ses_target")).toEqual([]);
  });

  it("captures the global tombstone at invocation time, not when the writer chain transaction runs", async () => {
    const T_CAPTURE = 5_000;
    const T_LATER = 50_000;

    await persist(setCachedSessionMessages("k_flush", [message("flush")]));

    vi.setSystemTime(0);
    setCachedSessionMessages("k_block", [message("block")]);
    vi.advanceTimersByTime(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );

    const storageMod = await import("./indexedDbStorage");
    let now = T_CAPTURE;
    const highResSpy = vi.spyOn(storageMod, "highResNow").mockImplementation(() => now);
    try {
      vi.setSystemTime(T_CAPTURE);
      const clearPromise = clearCachedSessionMessages();

      now = T_LATER;
      vi.setSystemTime(T_LATER);
      await clearPromise;
    } finally {
      highResSpy.mockRestore();
    }

    const db = await openMirrorStateDB();
    const tx = db.transaction(DELETED_GLOBAL_STORE, "readonly");
    const req = tx.objectStore(DELETED_GLOBAL_STORE).get(GLOBAL_SCOPE_KEY) as IDBRequest<
      { createdAt: number } | undefined
    >;
    const marker = await new Promise<{ createdAt: number } | undefined>(
      (resolve) => {
        req.onsuccess = () => resolve(req.result);
        tx.oncomplete = () => db.close();
      },
    );
    expect(marker?.createdAt).toBe(T_CAPTURE);
  });

  it("preserves a preseeded newer global tombstone marker across clear", async () => {
    const T_NEWER = 100_000;
    const T_CAPTURE = 5_000;
    const T_LATER = 50_000;

    const db = await openMirrorStateDB();
    const seedTx = db.transaction(DELETED_GLOBAL_STORE, "readwrite");
    seedTx.objectStore(DELETED_GLOBAL_STORE).put(
      { createdAt: T_NEWER },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => {
      seedTx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    await persist(setCachedSessionMessages("k_flush2", [message("flush2")]));

    vi.setSystemTime(0);
    setCachedSessionMessages("k_block2", [message("block2")]);
    vi.advanceTimersByTime(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );

    const storageMod = await import("./indexedDbStorage");
    let now = T_CAPTURE;
    const highResSpy = vi.spyOn(storageMod, "highResNow").mockImplementation(() => now);
    try {
      vi.setSystemTime(T_CAPTURE);
      const clearPromise = clearCachedSessionMessages();

      now = T_LATER;
      vi.setSystemTime(T_LATER);
      await clearPromise;
    } finally {
      highResSpy.mockRestore();
    }

    const db2 = await openMirrorStateDB();
    const tx = db2.transaction(DELETED_GLOBAL_STORE, "readonly");
    const req = tx.objectStore(DELETED_GLOBAL_STORE).get(GLOBAL_SCOPE_KEY) as IDBRequest<
      { createdAt: number } | undefined
    >;
    const marker = await new Promise<{ createdAt: number } | undefined>(
      (resolve) => {
        req.onsuccess = () => resolve(req.result);
        tx.oncomplete = () => db2.close();
      },
    );
    expect(marker?.createdAt).toBe(T_NEWER);
  });

  it("clear transaction failure leaves pending snapshot readable and flushable", async () => {
    const pendingWrite = setCachedSessionMessages("dev_1:ses_pending", [message("pending_msg")]);

    const storageMod = await import("./indexedDbStorage");
    const openSpy = vi.spyOn(storageMod, "openMirrorStateDB")
      .mockRejectedValueOnce(new Error("Simulated IDB open failure"));

    try {
      await clearCachedSessionMessages();
    } catch {
      // expected: transaction fails
    } finally {
      openSpy.mockRestore();
    }

    const readable = await getCachedSessionMessages("dev_1:ses_pending");
    expect(readable.map((m) => m.info.id)).toEqual(["pending_msg"]);

    await vi.advanceTimersByTimeAsync(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );
    await flushPendingMessageCacheWrites();
    await expect(pendingWrite).resolves.toBeUndefined();
  });
});

describe("global durable barrier (DELETED_GLOBAL_STORE)", () => {
  beforeEach(async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    cancelPendingMessageCacheAutoPrune();
    await deleteDatabase(DB_NAME);
  });

  afterEach(async () => {
    cancelPendingMessageCacheAutoPrune();
    await deleteDatabase(DB_NAME);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("blocks a stale pending write captured before the global marker", async () => {
    const storageMod = await import("./indexedDbStorage");
    const captureTime = 1000;
    const clearTime = 2000;

    const setSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(captureTime);
    try {
      setCachedSessionMessages("dev_1:ses_1", [message("stale")]);
    } finally {
      setSpy.mockRestore();
    }

    const clearSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(clearTime);
    try {
      await clearCachedSessionMessages();
    } finally {
      clearSpy.mockRestore();
    }

    await vi.advanceTimersByTimeAsync(
      SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
    );
    await flushPendingMessageCacheWrites();

    const result = await getCachedSessionMessages("dev_1:ses_1");
    expect(result).toEqual([]);
  });

  it("allows a post-clear write captured strictly after the global marker", async () => {
    const storageMod = await import("./indexedDbStorage");
    const clearTime = 1000;
    const writeTime = 2000;

    const clearSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(clearTime);
    try {
      await clearCachedSessionMessages();
    } finally {
      clearSpy.mockRestore();
    }

    const writeSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(writeTime);
    try {
      await persist(
        setCachedSessionMessages("dev_1:ses_1", [message("fresh")]),
      );
    } finally {
      writeSpy.mockRestore();
    }

    const result = await getCachedSessionMessages("dev_1:ses_1");
    expect(result.map((m) => m.info.id)).toEqual(["fresh"]);
  });

  it("stale persisted read from a tab that missed the signal returns empty via durable global marker", async () => {
    const storageMod = await import("./indexedDbStorage");
    const writeTime = 1000;
    const markerTime = 2000;

    const writeSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(writeTime);
    try {
      await persist(setCachedSessionMessages("dev_1:ses_old", [message("old")]));
    } finally {
      writeSpy.mockRestore();
    }

    const db = await openMirrorStateDB();
    const tx = db.transaction(DELETED_GLOBAL_STORE, "readwrite");
    tx.objectStore(DELETED_GLOBAL_STORE).put(
      { createdAt: markerTime },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    const result = await getCachedSessionMessages("dev_1:ses_old");
    expect(result).toEqual([]);
  });

  it("legacy record without opCreatedAt falls back to updatedAt (fail-closed)", async () => {
    const db = await openMirrorStateDB();
    const tx = db.transaction(
      [SESSION_MESSAGES_STORE_NAME, DELETED_GLOBAL_STORE],
      "readwrite",
    );
    tx.objectStore(DELETED_GLOBAL_STORE).put(
      { createdAt: 5000 },
      GLOBAL_SCOPE_KEY,
    );
    tx.objectStore(SESSION_MESSAGES_STORE_NAME).put({
      key: "dev_1:ses_legacy",
      messages: [{ info: { id: "legacy", createdTime: 1 }, parts: [] }],
      updatedAt: 4000,
    });
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    const result = await getCachedSessionMessages("dev_1:ses_legacy");
    expect(result).toEqual([]);
  });

  it("first read caches no marker; later durable global marker inserted without signal; second read returns empty", async () => {
    // Set up the durable session record BEFORE any read happens. The
    // readable snapshot is set via setCachedSessionMessages so it is
    // available in-memory for both reads. The first read must consult
    // the durable global marker store, see nothing, and NOT cache
    // zero (so a future insert without a signal is not missed).
    const storageMod = await import("./indexedDbStorage");
    const writeTime = 1000;
    const writeSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(writeTime);
    try {
      await persist(
        setCachedSessionMessages("dev_1:ses_old", [message("old")]),
      );
    } finally {
      writeSpy.mockRestore();
    }

    // First read: no durable global marker in DB yet. The hook consults
    // getGlobalMarker(), gets undefined, leaves lastKnownGlobalMarker
    // undefined (no zero-cache), and returns the readable snapshot.
    const firstResult = await getCachedSessionMessages("dev_1:ses_old");
    expect(firstResult.map((m) => m.info.id)).toEqual(["old"]);

    // Now a durable global marker is inserted WITHOUT any
    // BroadcastChannel/signal (simulating a different tab clearing
    // the cache whose signal this tab did not receive — e.g. the tab
    // was backgrounded, or the channel is unavailable).
    const markerTime = 2000;
    const db = await openMirrorStateDB();
    const tx = db.transaction(DELETED_GLOBAL_STORE, "readwrite");
    tx.objectStore(DELETED_GLOBAL_STORE).put(
      { createdAt: markerTime },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    // Second read must consult the durable global marker (because the
    // first read did NOT cache zero permanently) and return empty.
    const secondResult = await getCachedSessionMessages("dev_1:ses_old");
    expect(secondResult).toEqual([]);
  });

  it("IDB read error during global marker check fails closed (returns empty) for readable cache access", async () => {
    // Pre-populate the readable snapshot.
    const storageMod = await import("./indexedDbStorage");
    const writeTime = 1000;
    const writeSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(writeTime);
    try {
      await persist(
        setCachedSessionMessages("dev_1:ses_err", [message("err")]),
      );
    } finally {
      writeSpy.mockRestore();
    }

    // First read returns the snapshot normally (no marker in DB yet).
    const firstResult = await getCachedSessionMessages("dev_1:ses_err");
    expect(firstResult.map((m) => m.info.id)).toEqual(["err"]);

    // Now force an IDB error during the global-marker check on the next
    // read. The hook must fail closed (return empty) and NOT treat the
    // error as "no durable marker exists" (which would falsely return
    // the cached snapshot).
    const originalGet = IDBObjectStore.prototype.get;
    const errSpy = vi
      .spyOn(IDBObjectStore.prototype, "get")
      .mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        if (this.name === DELETED_GLOBAL_STORE) {
          throw new Error("Simulated IDB failure");
        }
        return originalGet.apply(this, args as Parameters<typeof originalGet>);
      });
    try {
      const secondResult = await getCachedSessionMessages("dev_1:ses_err");
      expect(secondResult).toEqual([]);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("later durable marker M2 > readable op inserted without signal causes next read to return empty after earlier positive M1 was cached", async () => {
    const storageMod = await import("./indexedDbStorage");
    const writeTime = 5000;
    const M1 = 3000;
    const M2 = 10000;

    const writeSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(writeTime);
    try {
      await persist(
        setCachedSessionMessages("dev_1:ses_stale", [message("stale")]),
      );
    } finally {
      writeSpy.mockRestore();
    }

    const db1 = await openMirrorStateDB();
    const tx1 = db1.transaction(DELETED_GLOBAL_STORE, "readwrite");
    tx1.objectStore(DELETED_GLOBAL_STORE).put(
      { createdAt: M1 },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => {
      tx1.oncomplete = () => {
        db1.close();
        resolve();
      };
    });

    const firstResult = await getCachedSessionMessages("dev_1:ses_stale");
    expect(firstResult.map((m) => m.info.id)).toEqual(["stale"]);

    const db2 = await openMirrorStateDB();
    const tx2 = db2.transaction(DELETED_GLOBAL_STORE, "readwrite");
    tx2.objectStore(DELETED_GLOBAL_STORE).put(
      { createdAt: M2 },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => {
      tx2.oncomplete = () => {
        db2.close();
        resolve();
      };
    });

    const secondResult = await getCachedSessionMessages("dev_1:ses_stale");
    expect(secondResult).toEqual([]);
  });
});

async function persist(writePromise: Promise<void>) {
  await vi.advanceTimersByTimeAsync(
    SESSION_MESSAGE_PERSIST_DEBOUNCE_MS + PERSIST_FLUSH_BUFFER_MS,
  );
  await flushPendingMessageCacheWrites();
  await writePromise;
}

async function countSessionPuts(run: () => Promise<void>) {
  let count = 0;
  const originalPut = IDBObjectStore.prototype.put;
  const spy = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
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

function message(id: string) {
  const createdTime = Number(id.match(/\d+/)?.[0] || 1) + 1;
  return {
    info: { id, role: "assistant", createdTime },
    parts: [{ type: "text", text: id }],
  };
}

function bigMessage(id: string) {
  const text = "x".repeat(50_000);
  return { ...message(id), parts: [{ type: "text", text }] };
}

function deleteDatabase(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

async function putRawSessionMessages(key: string, messages: unknown[]) {
  const db = await openMirrorStateDB();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      SESSION_MESSAGES_STORE_NAME,
      "readwrite",
    );
    transaction
      .objectStore(SESSION_MESSAGES_STORE_NAME)
      .put({ key, messages, updatedAt: Date.now() });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  db.close();
}

describe("attachment-exact-delete signal isolation", () => {
  it("does NOT purge message cache for the targeted session", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_target", [message("msg-1")]),
    );
    expect(
      (await getCachedSessionMessages("dev_1:ses_target")).length,
    ).toBeGreaterThan(0);

    publishIndexedDbPurgeSignal({
      scope: "attachment-exact-delete",
      deviceId: "dev_1",
      sessionId: "ses_target",
      ownerUserId: "usr_1",
      token: "any-token",
    });
    await flushPendingMessageCacheWrites();

    const cached = await getCachedSessionMessages("dev_1:ses_target");
    expect(cached).toHaveLength(1);
    expect(cached[0].info.id).toBe("msg-1");
  });

  it("does NOT purge message cache for unrelated sessions on the same device", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_other", [message("msg-2")]),
    );

    publishIndexedDbPurgeSignal({
      scope: "attachment-exact-delete",
      deviceId: "dev_1",
      sessionId: "ses_target",
      ownerUserId: "usr_1",
      token: "any-token",
    });
    await flushPendingMessageCacheWrites();

    const cached = await getCachedSessionMessages("dev_1:ses_other");
    expect(cached).toHaveLength(1);
    expect(cached[0].info.id).toBe("msg-2");
  });

  it("does NOT clear the global message cache", async () => {
    await persist(
      setCachedSessionMessages("dev_1:ses_a", [message("msg-a")]),
    );

    publishIndexedDbPurgeSignal({
      scope: "attachment-exact-delete",
      deviceId: "dev_1",
      sessionId: "ses_a",
      ownerUserId: "usr_1",
      token: "any-token",
    });
    await flushPendingMessageCacheWrites();

    const stats = await getSessionMessageCacheStats();
    expect(stats.sessionCount).toBe(1);
  });

  it("round-trips a well-formed attachment-exact-delete signal to subscribers", async () => {
    const observed: IndexedDbPurgeSignal[] = [];
    const unsub = subscribeToIndexedDbPurgeSignals((signal) => {
      observed.push(signal);
    });
    try {
      publishIndexedDbPurgeSignal({
        scope: "attachment-exact-delete",
        deviceId: "dev_1",
        sessionId: "ses_1",
        ownerUserId: "usr_1",
        token: "tok-1",
      });
      expect(observed).toEqual([
        {
          scope: "attachment-exact-delete",
          deviceId: "dev_1",
          sessionId: "ses_1",
          ownerUserId: "usr_1",
          token: "tok-1",
        },
      ]);
    } finally {
      unsub();
    }
  });
});
