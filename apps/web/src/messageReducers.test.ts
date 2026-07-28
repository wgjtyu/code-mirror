import { describe, expect, it } from "vitest";
import { MessageBundle } from "./api";
import { mergeMessageBundles, mergeMessageDelta, rebaseMessageBundles, removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";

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

  it("extracts completedTime from raw info.time.completed", () => {
    const completed = new Date(2026, 0, 2, 18, 23, 41).getTime();
    const next = upsertMessageInfo([], { id: "m1", role: "assistant", time: { completed } });

    expect(next[0]?.info.completedTime).toBe(completed);
  });

  it("omits completedTime when raw time.completed is absent", () => {
    const next = upsertMessageInfo([], { id: "m1", role: "assistant", time: { created: 1 } });

    expect(next[0]?.info).not.toHaveProperty("completedTime");
  });

  it("omits completedTime when raw time.completed is invalid", () => {
    const next = upsertMessageInfo([], { id: "m1", role: "assistant", time: { completed: "later" } as unknown as Record<string, unknown> });

    expect(next[0]?.info).not.toHaveProperty("completedTime");
  });

  it("preserves an existing completedTime across a partial update that omits completed", () => {
    const completed = new Date(2026, 0, 2, 18, 23, 41).getTime();
    const messages: MessageBundle[] = [
      { info: { id: "m1", role: "assistant", time: 100, completedTime: completed }, parts: [] },
    ];

    const next = upsertMessageInfo(messages, { id: "m1", role: "assistant", time: { created: 200 } });

    expect(next[0]?.info.completedTime).toBe(completed);
    expect(next[0]?.info.time).toBe(200);
  });

  it("overwrites completedTime when a partial update supplies a new completed value", () => {
    const earlier = new Date(2026, 0, 2, 18, 23, 41).getTime();
    const later = new Date(2026, 0, 2, 19, 0, 0).getTime();
    const messages: MessageBundle[] = [
      { info: { id: "m1", role: "assistant", time: 100, completedTime: earlier }, parts: [] },
    ];

    const next = upsertMessageInfo(messages, { id: "m1", role: "assistant", time: { completed: later } });

    expect(next[0]?.info.completedTime).toBe(later);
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

    expect(merged.map((message) => message.info.id)).toEqual(["m1", "m2", "m3", "m0"]);
  });

  it("rebases an authoritative tail while preserving concurrent exact-ID changes and additions", () => {
    const baseline: MessageBundle[] = [
      { info: { id: "opaque-a" }, parts: [{ id: "part-a", type: "text", text: "old" }] },
      { info: { id: "opaque-b" }, parts: [] },
    ];
    const current: MessageBundle[] = [
      { info: { id: "opaque-a" }, parts: [] },
      { info: { id: "live-addition" }, parts: [] },
    ];
    const next: MessageBundle[] = [{ info: { id: "opaque-a" }, parts: [{ id: "part-a", type: "text", text: "server" }] }];
    const rebased = rebaseMessageBundles(current, next, baseline);
    expect(rebased.map((message) => message.info.id)).toEqual(["opaque-a", "live-addition"]);
    expect(rebased[0]?.parts).toEqual([]);
  });

  it("keeps omitted modified baseline messages before the authoritative tail", () => {
    const merged = rebaseMessageBundles(
      [{ info: { id: "old", role: "user" }, parts: [{ id: "p", text: "edited" }] }, { info: { id: "new" }, parts: [] }],
      [{ info: { id: "tail" }, parts: [] }],
      [{ info: { id: "old", role: "user" }, parts: [{ id: "p", text: "original" }] }],
    );
    expect(merged.map((message) => message.info.id)).toEqual(["old", "tail", "new"]);
  });

  it("merges deltas in response order while preferring current realtime tool state", () => {
    const current = [
      { info: { id: "opaque-z" }, parts: [] },
      { info: { id: "opaque-a" }, parts: [{ id: "tool", type: "tool", state: "running" }] },
    ];
    const merged = mergeMessageDelta(current, [
      { info: { id: "opaque-q" }, parts: [] },
      { info: { id: "opaque-a", role: "assistant" }, parts: [{ id: "tool", type: "tool", state: "stale" }] },
      { info: { id: "opaque-b" }, parts: [] },
    ]);
    expect(merged.map((message) => message.info.id)).toEqual(["opaque-z", "opaque-a", "opaque-q", "opaque-b"]);
    expect(merged[1]?.parts[0]).toMatchObject({ state: "running" });
  });

  it("rebases authoritative removal, part removal, and tool updates against current changes", () => {
    const baseline = [{ info: { id: "opaque-a" }, parts: [
      { id: "text", type: "text", text: "old" },
      { id: "tool", type: "tool", state: "old" },
    ] }];
    const current = [{ info: { id: "opaque-a", role: "assistant" }, parts: [
      { id: "tool", type: "tool", state: "running" },
    ] }, { info: { id: "opaque-live" }, parts: [] }];
    const next = [{ info: { id: "opaque-new" }, parts: [] }, { info: { id: "opaque-a" }, parts: [
      { id: "text", type: "text", text: "server" },
      { id: "tool", type: "tool", state: "done" },
    ] }];
    const merged = rebaseMessageBundles(current, next, baseline);
    expect(merged.map((message) => message.info.id)).toEqual(["opaque-new", "opaque-a", "opaque-live"]);
    expect(merged[1]?.parts).toEqual([{ id: "tool", type: "tool", state: "running" }]);
  });

  it("keeps a concurrent whole-message removal ahead of stale authoritative messages", () => {
    const baseline: MessageBundle[] = [
      { info: { id: "removed" }, parts: [] },
      { info: { id: "kept" }, parts: [] },
    ];
    const current: MessageBundle[] = [{ info: { id: "kept" }, parts: [] }];
    const next: MessageBundle[] = [
      { info: { id: "removed" }, parts: [] },
      { info: { id: "kept" }, parts: [] },
    ];

    const rebased = rebaseMessageBundles(current, next, baseline);

    expect(rebased.map((message) => message.info.id)).toEqual(["kept"]);
    expect(rebased.some((message) => message.info.id === "removed")).toBe(false);
  });
});
