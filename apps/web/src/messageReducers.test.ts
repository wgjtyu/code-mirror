import { describe, expect, it } from "vitest";
import { MessageBundle } from "./api";
import { mergeMessageBundles, removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";

describe("messageReducers", () => {
  it("upserts message info without mutating existing messages", () => {
    const messages: MessageBundle[] = [{ info: { id: "m1", role: "user" }, parts: [] }];
    const next = upsertMessageInfo(messages, { id: "m1", role: "assistant", time: 10 });

    expect(next).not.toBe(messages);
    expect(next[0]?.info).toMatchObject({ id: "m1", role: "assistant", time: 10 });
    expect(messages[0]?.info.role).toBe("user");
  });

  it("normalizes object-shaped message time from opencode events", () => {
    const created = new Date(2026, 6, 9, 18, 23).getTime();
    const next = upsertMessageInfo([], { id: "m1", role: "assistant", time: { created } });

    expect(next[0]?.info).toMatchObject({ id: "m1", role: "assistant", time: created });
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

  it("merges REST messages without dropping SSE-only messages or shorter text", () => {
    const current: MessageBundle[] = [
      { info: { id: "m1", role: "assistant" }, parts: [{ id: "p1", type: "text", text: "live text" }] },
      { info: { id: "m2", role: "assistant" }, parts: [{ id: "p2", type: "text", text: "sse only" }] },
    ];
    const fromRest: MessageBundle[] = [
      { info: { id: "m1", role: "assistant" }, parts: [{ id: "p1", type: "text", text: "" }] },
    ];

    const merged = mergeMessageBundles(current, fromRest);

    expect(merged.map((message) => message.info.id)).toEqual(["m1", "m2"]);
    expect(merged[0]?.parts[0]?.text).toBe("live text");
    expect(merged[1]?.parts[0]?.text).toBe("sse only");
  });

  it("does not append older current-only messages after a newer REST tail", () => {
    const current: MessageBundle[] = [
      { info: { id: "m2", role: "assistant" }, parts: [] },
      { info: { id: "m0", role: "assistant" }, parts: [] },
    ];
    const fromRest: MessageBundle[] = [
      { info: { id: "m1", role: "assistant" }, parts: [] },
      { info: { id: "m2", role: "assistant" }, parts: [] },
      { info: { id: "m3", role: "assistant" }, parts: [] },
    ];

    const merged = mergeMessageBundles(current, fromRest);

    expect(merged.map((message) => message.info.id)).toEqual(["m1", "m2", "m3"]);
  });
});
