import { afterEach, describe, expect, it, vi } from "vitest";
import { createIndexedDbStorage } from "./indexedDbStorage";

const originalIndexedDB = globalThis.indexedDB;

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: originalIndexedDB,
  });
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
