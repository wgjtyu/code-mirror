import { describe, expect, it } from "vitest";
import { MessageBundle } from "./api";
import { removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";

describe("messageReducers", () => {
  it("upserts message info without mutating existing messages", () => {
    const messages: MessageBundle[] = [{ info: { id: "m1", role: "user" }, parts: [] }];
    const next = upsertMessageInfo(messages, { id: "m1", role: "assistant", time: 10 });

    expect(next).not.toBe(messages);
    expect(next[0]?.info).toMatchObject({ id: "m1", role: "assistant", time: 10 });
    expect(messages[0]?.info.role).toBe("user");
  });

  it("creates missing messages and appends parts", () => {
    const next = upsertMessagePart([], { id: "p1", messageID: "m1", type: "text", text: "hello" });

    expect(next).toHaveLength(1);
    expect(next[0]?.info.id).toBe("m1");
    expect(next[0]?.parts[0]).toMatchObject({ id: "p1", text: "hello" });
  });

  it("merges text deltas and removes parts", () => {
    const messages: MessageBundle[] = [{ info: { id: "m1" }, parts: [{ id: "p1", messageID: "m1", type: "text", text: "hel" }] }];
    const updated = upsertMessagePart(messages, { id: "p1", messageID: "m1", type: "text" }, "lo");
    const removed = removeMessagePart(updated, "m1", "p1");

    expect(updated[0]?.parts[0]?.text).toBe("hello");
    expect(removed[0]?.parts).toEqual([]);
  });
});
