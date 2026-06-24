import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { clearCachedSessionMessages, getCachedSessionMessages, getSessionMessageCacheStats, pruneCachedSessionMessages, setCachedSessionMessages } from "./messageCacheDb";

const DB_NAME = "code-mirror-web-state";

beforeEach(async () => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  await deleteDatabase(DB_NAME);
});

afterEach(async () => {
  await deleteDatabase(DB_NAME);
  vi.unstubAllGlobals();
});

describe("messageCacheDb", () => {
  it("stores and restores messages by session key", async () => {
    await setCachedSessionMessages("dev_1:ses_1", [message("msg_1"), message("msg_2")]);

    expect((await getCachedSessionMessages("dev_1:ses_1")).map((item) => item.info.id)).toEqual(["msg_1", "msg_2"]);
  });

  it("keeps only the latest 500 messages per session", async () => {
    await setCachedSessionMessages("dev_1:ses_1", Array.from({ length: 505 }, (_, index) => message(`msg_${index}`)));

    const messages = await getCachedSessionMessages("dev_1:ses_1");
    expect(messages).toHaveLength(500);
    expect(messages[0]?.info.id).toBe("msg_5");
    expect(messages.at(-1)?.info.id).toBe("msg_504");
  });

  it("prunes old session caches", async () => {
    await setCachedSessionMessages("dev_1:old", [message("msg_old")]);
    await setCachedSessionMessages("dev_1:new", [message("msg_new")]);

    await pruneCachedSessionMessages(1);

    expect(await getCachedSessionMessages("dev_1:old")).toEqual([]);
    expect((await getCachedSessionMessages("dev_1:new")).map((item) => item.info.id)).toEqual(["msg_new"]);
  });

  it("reports stats and clears all session message caches", async () => {
    await setCachedSessionMessages("dev_1:ses_1", [message("msg_1"), message("msg_2")]);
    await setCachedSessionMessages("dev_1:ses_2", [message("msg_3")]);

    expect(await getSessionMessageCacheStats()).toMatchObject({ available: true, sessionCount: 2, messageCount: 3 });

    await clearCachedSessionMessages();

    expect(await getSessionMessageCacheStats()).toMatchObject({ available: true, sessionCount: 0, messageCount: 0 });
  });
});

function message(id: string) {
  return { info: { id, role: "assistant" }, parts: [{ type: "text", text: id }] };
}

function deleteDatabase(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}
