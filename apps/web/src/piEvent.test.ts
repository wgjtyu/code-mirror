import { describe, expect, it } from "vitest";
import { parsePiChatReplacement, piChatMessagesToBundles, reducePiChatReplacement } from "./piEvent";

const frame = JSON.stringify({ body: { type: "chat.replaced", sessionId: "pis_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle", messages: [{ id: "pim_1", role: "assistant", text: "hello", createdAt: "2026-01-01T00:00:00Z" }] } });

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
    const resync = { type: "chat.resync", sessionId: "pis_1", epoch: "abcdefghijklmnop", sequence: 2, status: "busy", messages: [] };
    expect(parsePiChatReplacement(JSON.stringify({ body: resync }))).toMatchObject(resync);
    expect(parsePiChatReplacement(JSON.stringify({ body: { ...resync, messages: [{ id: "pim_1", role: "assistant", text: "no", createdAt: "2026-01-01T00:00:00Z" }] } }))).toBeNull();
  });

  it("converts read-only tools to standard tool cards", () => {
    const replacement = parsePiChatReplacement(JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "pis_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle",
      messages: [{
        id: "pim_1", role: "assistant", createdAt: "2026-01-01T00:00:00Z",
        tools: [{ id: "pit_1", name: "read", input: { path: "src/main.ts", offset: 1 }, status: "completed", output: "source" }],
      }],
    } }));
    expect(replacement?.messages[0].tools).toHaveLength(1);
    expect(piChatMessagesToBundles(replacement?.messages ?? [])[0]?.parts).toEqual([{
      id: "pit_1", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/main.ts", offset: 1 }, output: "source" },
    }]);
  });

  it("accepts redacted mutation tools and rejects private inputs", () => {
    const event = (tool: Record<string, unknown>) => JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "pis_1", epoch: "abcdefghijklmnop", sequence: 1, status: "idle",
      messages: [{ id: "pim_1", role: "assistant", createdAt: "2026-01-01T00:00:00Z", tools: [tool] }],
    } });
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "write", input: { path: "src/main.ts" }, status: "completed" }))).not.toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "edit", input: { external: true }, status: "completed" }))).not.toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "bash", input: {}, status: "error", output: "failed" }))).not.toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "write", input: { path: "/private/file", content: "secret" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "write", input: { path: "src/main.ts" }, status: "completed", output: "" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "bash", input: { command: "secret" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "/Users/private/file" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "../private/file" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "\\private\\file" }, status: "completed" }))).toBeNull();
    expect(parsePiChatReplacement(event({ id: "pit_1", name: "read", input: { path: "C:private/file" }, status: "completed" }))).toBeNull();
  });
});
