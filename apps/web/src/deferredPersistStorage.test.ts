import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const base = vi.hoisted(() => ({
  getItem: vi.fn<(name: string) => Promise<string | null>>(),
  removeItem: vi.fn<(name: string) => Promise<void>>(),
  setItem: vi.fn<(name: string, value: string) => Promise<void>>(),
  register: vi.fn<(flush: () => Promise<void>) => void>(),
}));

vi.mock("./indexedDbStorage", () => ({
  createIndexedDbStorage: () => ({
    getItem: base.getItem,
    removeItem: base.removeItem,
    setItem: base.setItem,
  }),
  registerPersistedStateSerializer: base.register,
}));

const { createDeferredPersistedStorage, DEFERRED_PERSIST_FLUSH_DELAY_MS } = await import("./deferredPersistStorage");

async function flushRegisteredSerializer() {
  const flush = base.register.mock.calls.at(-1)?.[0];
  if (!flush) throw new Error("persisted state serializer was not registered");
  await flush();
}

describe("deferred persisted storage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    base.getItem.mockReset().mockResolvedValue(null);
    base.removeItem.mockReset().mockResolvedValue(undefined);
    base.setItem.mockReset().mockResolvedValue(undefined);
    base.register.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces a burst of updates into one serialization", async () => {
    const storage = createDeferredPersistedStorage<{ count: number }>();
    for (let index = 0; index < 50; index += 1) {
      storage.setItem("state", { state: { count: index }, version: 1 });
    }

    expect(base.setItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DEFERRED_PERSIST_FLUSH_DELAY_MS);

    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(base.setItem.mock.calls[0][1])).toEqual({
      state: { count: 49 },
      version: 1,
    });
  });

  it("flushes pending state on demand and reports through the registered serializer", async () => {
    const storage = createDeferredPersistedStorage<{ count: number }>();
    storage.setItem("state", { state: { count: 7 }, version: 1 });

    await flushRegisteredSerializer();

    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(base.setItem.mock.calls[0][1])).toEqual({
      state: { count: 7 },
      version: 1,
    });
  });

  it("parses persisted state and ignores unreadable payloads", async () => {
    const storage = createDeferredPersistedStorage<{ count: number }>();
    base.getItem.mockResolvedValueOnce(JSON.stringify({ state: { count: 3 }, version: 1 }));

    await expect(storage.getItem("state")).resolves.toEqual({
      state: { count: 3 },
      version: 1,
    });

    base.getItem.mockResolvedValueOnce("{not-json");
    await expect(storage.getItem("state")).resolves.toBeNull();
  });

  it("drops a pending write when the key is removed", async () => {
    const storage = createDeferredPersistedStorage<{ count: number }>();
    storage.setItem("state", { state: { count: 1 }, version: 1 });

    await storage.removeItem("state");
    await vi.advanceTimersByTimeAsync(DEFERRED_PERSIST_FLUSH_DELAY_MS);

    expect(base.setItem).not.toHaveBeenCalled();
    expect(base.removeItem).toHaveBeenCalledWith("state");
  });
});
