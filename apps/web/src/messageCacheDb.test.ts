import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, IDBObjectStore, indexedDB } from "fake-indexeddb";
import {
  openCodeMirrorDB,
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
  getCachedSessionMessages,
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

  it("publishes the session purge signal even when IndexedDB is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((signal) => {
      signals.push(signal);
    });
    try {
      await deleteCachedSessionMessages("dev_1:ses_revoked");
      // The durable tombstone cannot be written without IndexedDB, but the
      // purge signal still fires so mounted same-tab and other-tab subscribers
      // remove the session from hook-visible resources.
      expect(signals).toEqual([
        { scope: "session", deviceId: "dev_1", sessionId: "ses_revoked" },
      ]);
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
  const db = await openCodeMirrorDB();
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
