import { describe, expect, it } from "vitest";
import { parsePiChatReplacement, piChatEventGap, piChatMessagesToBundles, reducePiChatReplacement, sessionPiEndedAt, sessionPiTokenSpeed } from "./piEvent";
import type { PiChatMessage, PiToolCall } from "./api";
import { extractToolDetail } from "./messagePartLookup";

const frame = JSON.stringify({ body: { type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle", messages: [{ id: "pim_1", role: "assistant", text: "hello", createdAt: "2026-01-01T00:00:00Z" }] } });

describe("Pi chat events", () => {
  it("accepts a bounded replacement and rejects cursor gaps", () => {
    const first = parsePiChatReplacement(frame);
    expect(first).not.toBeNull();
    expect(reducePiChatReplacement(first || undefined, { ...first!, sequence: 3 })).toBeUndefined();
  });

  it("rejects untrusted event shapes", () => {
    expect(parsePiChatReplacement(JSON.stringify({ body: { type: "chat.replaced", sessionId: "native", epoch: "bad", sequence: 0, messages: [] } }))).toBeNull();
  });

  it("accepts an empty resync event and rejects resync transcript content", () => {
    const resync = { type: "chat.resync", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 2, status: "busy", messages: [] };
    expect(parsePiChatReplacement(JSON.stringify({ body: resync }))).toMatchObject(resync);
    expect(parsePiChatReplacement(JSON.stringify({ body: { ...resync, messages: [{ id: "pim_1", role: "assistant", text: "no", createdAt: "2026-01-01T00:00:00Z" }] } }))).toBeNull();
  });

  it("reads valid Pi context usage and rejects malformed values", () => {
    const withUsage = (contextUsage: unknown) => JSON.stringify({ body: { type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle", messages: [], contextUsage } });
    expect(parsePiChatReplacement(withUsage({ tokens: 1234, contextWindow: 200000 }))?.contextUsage).toEqual({ tokens: 1234, contextWindow: 200000 });
    // 压缩后 token 未知时窗口仍可展示。
    expect(parsePiChatReplacement(withUsage({ tokens: null, contextWindow: 200000 }))?.contextUsage).toEqual({ tokens: null, contextWindow: 200000 });
    // 旧版 bridge 不带字段。
    expect(parsePiChatReplacement(frame)?.contextUsage).toBeNull();
    for (const invalid of [
      { tokens: 1, contextWindow: 0 },
      { tokens: -1, contextWindow: 200000 },
      { tokens: 1.5, contextWindow: 200000 },
      { tokens: 1, contextWindow: 200000.5 },
      { tokens: "1", contextWindow: 200000 },
      [1, 2],
      "usage",
    ]) {
      expect(parsePiChatReplacement(withUsage(invalid))).toBeNull();
    }
  });

  it("keeps measured token speed on assistant messages and rejects invalid metrics", () => {
    const event = (message: Record<string, unknown>) => JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle", messages: [message],
    } });
    const parsed = parsePiChatReplacement(event({ id: "pim_1", role: "assistant", text: "answer", createdAt: "2026-01-01T00:00:00Z", outputTokens: 120, outputTokensPerSecond: 42.5 }));
    expect(parsed?.messages[0]).toMatchObject({ outputTokens: 120, outputTokensPerSecond: 42.5 });
    expect(piChatMessagesToBundles(parsed?.messages ?? [])[0].info).toMatchObject({ outputTokens: 120, outputTokensPerSecond: 42.5 });
    for (const metrics of [
      { outputTokens: -1 },
      { outputTokens: 1.5 },
      { outputTokensPerSecond: 0 },
      { outputTokensPerSecond: Number.POSITIVE_INFINITY },
      { outputTokensPerSecond: 1e7 },
    ]) {
      expect(parsePiChatReplacement(event({ id: "pim_1", role: "assistant", text: "answer", createdAt: "2026-01-01T00:00:00Z", ...metrics }))).toBeNull();
    }
    // 用户消息不允许携带生成指标。
    expect(parsePiChatReplacement(event({ id: "pim_1", role: "user", text: "ask", createdAt: "2026-01-01T00:00:00Z", outputTokens: 1 }))).toBeNull();
  });

  it("keeps bounded thinking and maps it to a reasoning part", () => {
    const event = (message: Record<string, unknown>) => JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "busy", messages: [message],
    } });
    const at = "2026-01-01T00:00:00Z";
    const parsed = parsePiChatReplacement(event({ id: "pim_1", role: "assistant", thinking: "inspect the cache", createdAt: at }));
    expect(parsed?.messages[0]).toMatchObject({ thinking: "inspect the cache" });
    expect(piChatMessagesToBundles(parsed?.messages ?? [])[0].parts).toEqual([
      { id: "pim_1:reasoning", type: "reasoning", text: "inspect the cache" },
    ]);
    for (const thinking of [
      "",
      "bad\u0000byte",
      "x".repeat((32 << 10) + 1),
      1,
    ]) {
      expect(parsePiChatReplacement(event({ id: "pim_1", role: "assistant", thinking, createdAt: at }))).toBeNull();
    }
    // thinking 只属于助手消息。
    expect(parsePiChatReplacement(event({ id: "pim_1", role: "user", text: "ask", thinking: "hmm", createdAt: at }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pim_compact", role: "compaction", text: "summary", thinking: "hmm", createdAt: at }))).toBeNull();
  });

  it("keeps pi error metadata and rejects malformed values", () => {
    const event = (message: Record<string, unknown>) => JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle", messages: [message],
    } });
    const at = "2026-01-01T00:00:00Z";
    // 只有错误元数据的助手消息仍然合法，并生成 pi-error 部分。
    const parsed = parsePiChatReplacement(event({ id: "pim_1", role: "assistant", createdAt: at, error: { reason: "error", message: "provider 500" } }));
    expect(parsed?.messages[0]).toMatchObject({ error: { reason: "error", message: "provider 500" } });
    expect(piChatMessagesToBundles(parsed?.messages ?? [])[0].parts).toEqual([{ id: "pim_1:error", type: "pi-error", reason: "error", message: "provider 500" }]);
    expect(piChatMessagesToBundles(parsePiChatReplacement(event({ id: "pim_2", role: "assistant", createdAt: at, error: { reason: "length" } }))?.messages ?? [])[0].parts).toEqual([{ id: "pim_2:error", type: "pi-error", reason: "length" }]);
    for (const error of [
      { reason: "aborted" },
      { reason: "" },
      { reason: "error", message: "" },
      { reason: "error", message: "bad\u0000" },
      { reason: "error", message: "x".repeat(2049) },
      "error",
      [],
    ]) {
      expect(parsePiChatReplacement(event({ id: "pim_1", role: "assistant", createdAt: at, error }))).toBeNull();
    }
    // 用户消息不允许携带错误元数据。
    expect(parsePiChatReplacement(event({ id: "pim_1", role: "user", text: "ask", createdAt: at, error: { reason: "error" } }))).toBeNull();
  });

  it("maps pi compaction summaries to compaction bundles", () => {
    const event = (message: Record<string, unknown>) => JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle", messages: [message],
    } });
    const at = "2026-01-01T00:00:00Z";
    const parsed = parsePiChatReplacement(event({ id: "pim_compact", role: "compaction", text: "Earlier work", tokensBefore: 12_000, createdAt: at }));
    expect(parsed?.messages[0]).toMatchObject({ role: "compaction", tokensBefore: 12_000 });
    expect(piChatMessagesToBundles(parsed?.messages ?? [])[0]).toMatchObject({
      info: { id: "pim_compact", role: "compaction", time: Date.parse(at) },
      parts: [{ id: "pim_compact:compaction", type: "compaction", summary: "Earlier work", tokensBefore: 12_000 }],
    });
    // 缺少 tokensBefore 时仍展示摘要。
    expect(parsePiChatReplacement(event({ id: "pim_compact", role: "compaction", text: "Earlier work", createdAt: at }))?.messages[0]?.tokensBefore).toBeUndefined();
    for (const compaction of [
      { text: "", tokensBefore: 1 },
      { text: "summary", tokensBefore: 0 },
      { text: "summary", tokensBefore: 1.5 },
      { text: "summary", tokensBefore: (1 << 26) + 1 },
      { text: "summary", tokensBefore: 1, tools: [] },
      { text: "summary", tokensBefore: 1, error: { reason: "error" } },
      { text: "summary", tokensBefore: 1, outputTokens: 1 },
    ]) {
      expect(parsePiChatReplacement(event({ id: "pim_compact", role: "compaction", createdAt: at, ...compaction }))).toBeNull();
    }
    // tokensBefore 只属于压缩消息。
    expect(parsePiChatReplacement(event({ id: "pim_1", role: "assistant", text: "answer", tokensBefore: 1, createdAt: at }))).toBeNull();
  });

  it("averages token speed across measured assistant turns", () => {
    const at = "2026-01-01T00:00:00Z";
    const startedAt = Date.parse(at);
    const bundles = (messages: PiChatMessage[]) => piChatMessagesToBundles(messages);
    expect(sessionPiTokenSpeed([])).toBeNull();
    // 没有输出 token 或速度的消息不参与统计。
    expect(sessionPiTokenSpeed(bundles([
      { id: "pim_a", role: "assistant", text: "old", createdAt: at, outputTokens: 10 },
      { id: "pim_b", role: "assistant", text: "newest", createdAt: at },
    ]))).toBeNull();
    expect(sessionPiTokenSpeed(bundles([
      { id: "pim_a", role: "assistant", text: "old", createdAt: at, outputTokens: 10, outputTokensPerSecond: 5 },
      { id: "pim_u", role: "user", text: "ask", createdAt: at },
      { id: "pim_b", role: "assistant", text: "newest", createdAt: at, outputTokens: 120, outputTokensPerSecond: 30 },
    ]))).toEqual({
      outputTokens: 130,
      // 130 token /（10/5 + 120/30）秒 = 21.7 tok/s，按生成耗时加权而不是简单平均。
      tokensPerSecond: 21.7,
      turns: [
        { messageId: "pim_a", outputTokens: 10, tokensPerSecond: 5, completedAt: startedAt + 2000 },
        { messageId: "pim_b", outputTokens: 120, tokensPerSecond: 30, completedAt: startedAt + 4000 },
      ],
    });
  });

  it("uses the last assistant turn to derive the session end time", () => {
    const at = "2026-01-01T00:00:00Z";
    const startedAt = Date.parse(at);
    const bundles = (messages: PiChatMessage[]) => piChatMessagesToBundles(messages);
    expect(sessionPiEndedAt([])).toBeUndefined();
    expect(sessionPiEndedAt(bundles([
      { id: "pim_a", role: "assistant", text: "old", createdAt: at, outputTokens: 10, outputTokensPerSecond: 5 },
      { id: "pim_u", role: "user", text: "follow up", createdAt: at },
    ]))).toBe(startedAt + 2000);
    // 最后一条助手消息缺少指标时不回退到更早的轮次。
    expect(sessionPiEndedAt(bundles([
      { id: "pim_a", role: "assistant", text: "old", createdAt: at, outputTokens: 10, outputTokensPerSecond: 5 },
      { id: "pim_b", role: "assistant", text: "new", createdAt: at },
    ]))).toBeUndefined();
  });

  it("converts read-only tools to standard tool cards", () => {
    const replacement = parsePiChatReplacement(JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle",
      messages: [{
        id: "pim_1", role: "assistant", createdAt: "2026-01-01T00:00:00Z",
        tools: [{ id: "pit_1", name: "read", input: { path: "src/main.ts", offset: 1 }, status: "completed", output: "source" }],
      }],
    } }));
    expect(replacement?.messages[0].tools).toHaveLength(1);
    expect(piChatMessagesToBundles(replacement?.messages ?? [])[0]?.parts).toEqual([{
      id: "pit_1", type: "tool", tool: "read", state: { title: "Read src/main.ts (line 1)", status: "completed", input: { path: "src/main.ts", offset: 1 }, output: "source" },
    }]);
  });

    it("groups visible Pi turns without changing IDs, times or history order", () => {
        const createdAt = "2026-01-01T00:00:00Z";
        const messages: PiChatMessage[] = [
            { id: "pim_orphan", role: "assistant", text: "Earlier turn", createdAt },
            { id: "pim_user_1", role: "user", text: "First request", createdAt },
            { id: "pim_z", role: "assistant", tools: [{ id: "pit_1", name: "bash", input: {}, status: "completed" }], createdAt },
            { id: "pim_a", role: "assistant", text: "First answer", createdAt },
            { id: "pim_user_2", role: "user", text: "Second request", createdAt },
            { id: "pim_b", role: "assistant", text: "Second answer", createdAt },
        ];
        const bundles = piChatMessagesToBundles(messages);
        expect(bundles.map(({ info }) => info.parentID)).toEqual([undefined, undefined, "pim_user_1", "pim_user_1", undefined, "pim_user_2"]);
        expect(bundles.map(({ info }) => info.id)).toEqual(messages.map(({ id }) => id));
        expect(bundles.every(({ info }) => info.time === Date.parse(createdAt) && info.createdTime === undefined)).toBe(true);
        expect(bundles[2].parts[0].id).toBe("pit_1");
        expect(bundles[3].parts[0].id).toBe("pim_a:text");
        expect(piChatMessagesToBundles(messages.slice(2, 4)).every(({ info }) => info.parentID === undefined)).toBe(true);
    });

    it.each<{ name: PiToolCall["name"]; input: Record<string, unknown>; title: string }>([
        { name: "bash", input: { command: "npm test" }, title: "npm test" },
        { name: "write", input: { path: "src/app.ts" }, title: "Write src/app.ts" },
        { name: "edit", input: { external: true }, title: "Edit file (path hidden)" },
        { name: "read", input: { path: "src/app.ts", offset: 10, limit: 20 }, title: "Read src/app.ts (line 10, limit 20)" },
        { name: "grep", input: { path: "src", pattern: "function.*" }, title: "Search function.* in src" },
        { name: "find", input: { pattern: "*.ts" }, title: "Find *.ts in ." },
        { name: "ls", input: { path: "src" }, title: "List src" },
    ])("uses a public $name title in both tool cards and mobile details", ({ name, input, title }) => {
        const [bundle] = piChatMessagesToBundles([{
            id: "pim_tool", role: "assistant", createdAt: "2026-01-01T00:00:00Z",
            tools: [{ id: "pit_tool", name, input, status: "completed" }],
        }]);
        expect(bundle.parts[0].state).toMatchObject({ title, input });
        expect(extractToolDetail(bundle.parts[0])?.title).toBe(title);
    });

  it("accepts redacted mutation tools and rejects private inputs", () => {
    const event = (tool: Record<string, unknown>) => JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle",
      messages: [{ id: "pim_1", role: "assistant", createdAt: "2026-01-01T00:00:00Z", tools: [tool] }],
    } });
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "write", input: { path: "src/main.ts" }, status: "completed" }))).not.toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "edit", input: { external: true }, status: "completed" }))).not.toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "bash", input: {}, status: "error", output: "failed" }))).not.toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "bash", input: { command: "npm test" }, status: "completed" }))).not.toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "write", input: { path: "/private/file", content: "secret" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "write", input: { path: "src/main.ts" }, status: "completed", output: "" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "bash", input: { command: "npm test", timeout: 10 }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "/Users/private/file" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "../private/file" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "\\private\\file" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "C:private/file" }, status: "completed" }))).toBeNull();
  });

  it("parses monotonic event ids and rejects inconsistent pairs", () => {
    const withIds = (ids: Record<string, unknown>) => JSON.stringify({ body: { type: "chat.replaced", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 2, status: "idle", messages: [], ...ids } });
    expect(parsePiChatReplacement(withIds({ eventId: 2, prevEventId: 1 }))?.eventId).toBe(2);
    expect(parsePiChatReplacement(withIds({ eventId: 2 }))).toBeNull();
    expect(parsePiChatReplacement(withIds({ prevEventId: 1 }))).toBeNull();
    expect(parsePiChatReplacement(withIds({ eventId: 1, prevEventId: 1 }))).toBeNull();
    expect(parsePiChatReplacement(withIds({ eventId: 0, prevEventId: 0 }))).toBeNull();
  });

  it("parses chat deltas with base ids and removals", () => {
    const body = { type: "chat.delta", sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 2, status: "idle", baseMessageId: "pim_base", messages: [], removals: ["pim_gone"] };
    const parsed = parsePiChatReplacement(JSON.stringify({ body }));
    expect(parsed?.type).toBe("chat.delta");
    expect(parsed?.baseMessageId).toBe("pim_base");
    expect(parsed?.removals).toEqual(["pim_gone"]);
    expect(parsePiChatReplacement(JSON.stringify({ body: { ...body, removals: ["pim_gone", "pim_gone"] } }))).toBeNull();
    expect(parsePiChatReplacement(JSON.stringify({ body: { ...body, type: "chat.resync" } }))).toBeNull();
    expect(parsePiChatReplacement(JSON.stringify({ body: { ...body, baseMessageId: "bad id" } }))).toBeNull();
  });

  it("detects missing chat events only when ids are present", () => {
    const base = { type: "chat.replaced" as const, sessionId: "native_1", epoch: "abcdefghijklmnop", sequence: 3, status: "idle" as const, messages: [], contextUsage: null };
    expect(piChatEventGap(4, { ...base, eventId: 5, prevEventId: 4 })).toBe(false);
    expect(piChatEventGap(4, { ...base, eventId: 6, prevEventId: 5 })).toBe(true);
    expect(piChatEventGap(undefined, { ...base, eventId: 6, prevEventId: 5 })).toBe(false);
    expect(piChatEventGap(4, base)).toBe(false);
  });
});
