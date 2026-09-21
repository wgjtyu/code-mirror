import { describe, expect, it } from "vitest";
import { MessageBundle } from "./api";
import { canonicalMessageOrder, canonicalPartOrder, mergeMessageBundles, mergeMessageDelta, rebaseMessageBundles, removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";
import { parseOpencodeEvent } from "./opencodeEventParser";
import { normalizeSnapshotReplay } from "./useRealtimeEventStream";

describe("messageReducers", () => {
	it("replays a full part after a snapshot without appending its already-visible delta", async () => {
		const snapshot: MessageBundle[] = [{ info: { id: "msg_1" }, parts: [{ id: "part_1", messageID: "msg_1", text: "hello" }] }];
		const frame = JSON.stringify({ event: "message.part.updated", body: { type: "message.part.updated", properties: { part: { id: "part_1", messageID: "msg_1", sessionID: "ses_1", text: "hello" }, delta: "hello" } } });
		const replay = await parseOpencodeEvent(normalizeSnapshotReplay(frame));
		expect(replay?.part).toMatchObject({ text: "hello" });
		expect(replay?.delta).toBe("");
		expect(upsertMessagePart(snapshot, replay!.part!, replay!.delta)[0]?.parts[0]?.text).toBe("hello");

		const absent = upsertMessagePart([{ info: { id: "msg_1" }, parts: [] }], replay!.part!, replay!.delta);
		expect(absent[0]?.parts[0]?.text).toBe("hello");
	});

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

    expect(next[0]?.info).toMatchObject({ id: "m1", role: "assistant", time: created, createdTime: created });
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

  it("relocates a part-created placeholder when message info arrives", () => {
    let messages = upsertMessagePart([], { id: "p2", messageID: "m2", type: "text", text: "second" });
    messages = upsertMessageInfo(messages, { id: "m1", role: "user", time: { created: 1 } });
    messages = upsertMessageInfo(messages, { id: "m2", role: "assistant", time: { created: 2 } });

    expect(messages.map((message) => message.info.id)).toEqual(["m1", "m2"]);
    expect(messages[1]?.parts[0]?.id).toBe("p2");
  });

  it("positions a late historical REST message before newer messages", () => {
    const messages: MessageBundle[] = [
      { info: { id: "m1", createdTime: 10 }, parts: [] },
      { info: { id: "m2", createdTime: 20 }, parts: [] },
    ];

    const next = mergeMessageBundles(messages, [{ info: { id: "m0", createdTime: 5 }, parts: [] }]);

    expect(next.map((message) => message.info.id)).toEqual(["m0", "m1", "m2"]);
  });

  it("uses monotonic message IDs to break equal creation-time ties", () => {
    const next = upsertMessageInfo(
      [{ info: { id: "msg_01J_B", createdTime: 10 }, parts: [] }],
      { id: "msg_01J_A", time: { created: 10 } },
    );

    expect(next.map((message) => message.info.id)).toEqual(["msg_01J_A", "msg_01J_B"]);
  });

  it("keeps provisional messages in stable first-seen order after confirmed messages", () => {
    const messages: MessageBundle[] = [
      { info: { id: "provisional-2" }, parts: [{ id: "part-2" }] },
      { info: { id: "provisional-1" }, parts: [] },
      { info: { id: "newer", createdTime: 2 }, parts: [] },
      { info: { id: "older", createdTime: 1 }, parts: [] },
    ];

    const next = upsertMessagePart(messages, { id: "part-2", messageID: "provisional-2" });

    expect(next.map((message) => message.info.id)).toEqual(["older", "newer", "provisional-2", "provisional-1"]);
  });

  it("does not erase known metadata on partial realtime info", () => {
    const messages: MessageBundle[] = [{
      info: { id: "m1", parentID: "parent", role: "assistant", time: 10, createdTime: 10, completedTime: 20 },
      parts: [],
    }];

    const next = upsertMessageInfo(messages, { id: "m1" });

    expect(next[0]?.info).toMatchObject({
      id: "m1",
      parentID: "parent",
      role: "assistant",
      time: 10,
      createdTime: 10,
      completedTime: 20,
    });
  });

  it("creates missing messages and appends parts", () => {
    const next = upsertMessagePart([], { id: "p1", messageID: "m1", type: "text", text: "hello" });

    expect(next).toHaveLength(1);
    expect(next[0]?.info.id).toBe("m1");
    expect(next[0]?.parts[0]).toMatchObject({ id: "p1", text: "hello" });
  });

  it("orders identified parts by monotonic ID and keeps provisional parts stable at the end", () => {
    const parts = canonicalPartOrder([
      { id: "p2", text: "second" },
      { text: "provisional-a" },
      { id: "p1", text: "first" },
      { id: "", text: "provisional-b" },
    ]);

    expect(parts.map((part) => part.text)).toEqual(["first", "second", "provisional-a", "provisional-b"]);
  });

  it("keeps canonical messages and parts by reference so the UI can memoize them", () => {
    const parts = [{ id: "p1", text: "first" }, { id: "p2", text: "second" }];
    const first: MessageBundle = { info: { id: "m1", createdTime: 1 }, parts };
    const second: MessageBundle = { info: { id: "m2", createdTime: 2 }, parts: [] };
    const messages = [first, second];

    expect(canonicalPartOrder(parts)).toBe(parts);
    expect(canonicalMessageOrder(messages)).toBe(messages);
  });

  it("copies only the message whose parts needed reordering", () => {
    const unordered = [{ id: "p2", text: "second" }, { id: "p1", text: "first" }];
    const target: MessageBundle = { info: { id: "m1", createdTime: 1 }, parts: unordered };
    const untouched: MessageBundle = { info: { id: "m2", createdTime: 2 }, parts: [] };

    const ordered = canonicalMessageOrder([target, untouched]);

    expect(ordered).not.toBe([target, untouched]);
    expect(ordered[0]).not.toBe(target);
    expect(ordered[0]?.parts.map((part) => part.id)).toEqual(["p1", "p2"]);
    expect(ordered[1]).toBe(untouched);
  });

  it("reorders messages without copying their contents", () => {
    const later: MessageBundle = { info: { id: "m1", createdTime: 2 }, parts: [] };
    const earlier: MessageBundle = { info: { id: "m2", createdTime: 1 }, parts: [] };

    const ordered = canonicalMessageOrder([later, earlier]);

    expect(ordered.map((message) => message.info.id)).toEqual(["m2", "m1"]);
    expect(ordered[0]).toBe(earlier);
    expect(ordered[1]).toBe(later);
  });

  it("repairs out-of-order realtime part arrival", () => {
    let messages = upsertMessagePart([], { id: "p2", messageID: "m1", type: "text", text: "second" });
    messages = upsertMessagePart(messages, { id: "p1", messageID: "m1", type: "text", text: "first" });

    expect(messages[0]?.parts.map((part) => part.id)).toEqual(["p1", "p2"]);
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

  it("repairs corrupted current order when merging a delta", () => {
    const current: MessageBundle[] = [
      { info: { id: "m2", createdTime: 2 }, parts: [] },
      { info: { id: "m1", createdTime: 1 }, parts: [] },
    ];

    const merged = mergeMessageDelta(current, [{ info: { id: "m3", createdTime: 3 }, parts: [] }]);

    expect(merged.map((message) => message.info.id)).toEqual(["m1", "m2", "m3"]);
  });

  it("uses REST part IDs to repair a race without losing longer realtime text", () => {
    const merged = mergeMessageDelta(
      [{ info: { id: "m1" }, parts: [{ id: "p2", type: "text", text: "live second" }, { id: "p1", type: "text", text: "live first" }] }],
      [{ info: { id: "m1" }, parts: [{ id: "p2", type: "text", text: "" }, { id: "p1", type: "text", text: "" }] }],
    );

    expect(merged[0]?.parts.map((part) => part.id)).toEqual(["p1", "p2"]);
    expect(merged[0]?.parts.map((part) => part.text)).toEqual(["live first", "live second"]);
  });

  it("repairs corrupted current order during authoritative rebase", () => {
    const current: MessageBundle[] = [
      { info: { id: "m3", createdTime: 3 }, parts: [] },
      { info: { id: "m2", createdTime: 2 }, parts: [] },
    ];
    const next: MessageBundle[] = [
      { info: { id: "m2", createdTime: 2 }, parts: [] },
      { info: { id: "m1", createdTime: 1 }, parts: [] },
    ];

    const rebased = rebaseMessageBundles(current, next, []);

    expect(rebased.map((message) => message.info.id)).toEqual(["m1", "m2", "m3"]);
  });

  it("repairs current part order during authoritative rebase", () => {
    const baseline = [{ info: { id: "m1" }, parts: [{ id: "p1", text: "one" }, { id: "p2", text: "two" }] }];
    const rebased = rebaseMessageBundles(
      [{ info: { id: "m1" }, parts: [{ id: "p2", text: "two" }, { id: "p1", text: "one" }] }],
      [{ info: { id: "m1" }, parts: [{ id: "p2", text: "server two" }, { id: "p1", text: "server one" }] }],
      baseline,
    );

    expect(rebased[0]?.parts.map((part) => part.id)).toEqual(["p1", "p2"]);
    expect(rebased[0]?.parts.map((part) => part.text)).toEqual(["server one", "server two"]);
  });

  it("does not use completion time as an ordering key", () => {
    const current: MessageBundle[] = [
      { info: { id: "m1", createdTime: 1, completedTime: 100 }, parts: [] },
      { info: { id: "m2", createdTime: 2, completedTime: 10 }, parts: [] },
    ];

    const merged = upsertMessageInfo(current, { id: "m1", time: { completed: 1_000 } });

    expect(merged.map((message) => message.info.id)).toEqual(["m1", "m2"]);
    expect(merged[0]?.info.completedTime).toBe(1_000);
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
