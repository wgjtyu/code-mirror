import { afterEach, describe, expect, it } from "vitest";
import {
  readCachedPiStorageStats,
  writeCachedPiStorageStats,
} from "./piSessionStorageCache";

afterEach(() => {
  window.localStorage.clear();
});

describe("piSessionStorageCache", () => {
  it("stores stats per device and session", () => {
    writeCachedPiStorageStats("dev_1", "ses_1", {
      messageCount: 5,
      sizeBytes: 1024,
    });
    writeCachedPiStorageStats("dev_1", "ses_2", { messageCount: 7 });

    expect(readCachedPiStorageStats("dev_1", "ses_1")).toEqual({
      messageCount: 5,
      sizeBytes: 1024,
    });
    expect(readCachedPiStorageStats("dev_1", "ses_2")).toEqual({
      messageCount: 7,
    });
    expect(readCachedPiStorageStats("dev_2", "ses_1")).toBeUndefined();
  });

  it("normalizes counts and ignores invalid message counts", () => {
    writeCachedPiStorageStats("dev_1", "ses_1", {
      messageCount: 5.9,
      sizeBytes: -1,
    });
    writeCachedPiStorageStats("dev_1", "ses_2", {
      messageCount: Number.NaN,
    });

    expect(readCachedPiStorageStats("dev_1", "ses_1")).toEqual({
      messageCount: 5,
    });
    expect(readCachedPiStorageStats("dev_1", "ses_2")).toBeUndefined();
  });

  it("ignores malformed cached values", () => {
    writeCachedPiStorageStats("dev_1", "ses_1", { messageCount: 5 });
    const key = window.localStorage.key(0);
    expect(key).not.toBeNull();

    window.localStorage.setItem(key || "", "{not-json");
    expect(readCachedPiStorageStats("dev_1", "ses_1")).toBeUndefined();

    window.localStorage.setItem(key || "", JSON.stringify({ messageCount: "5" }));
    expect(readCachedPiStorageStats("dev_1", "ses_1")).toBeUndefined();
  });
});
