import { describe, expect, it } from "vitest";
import { parsePiChatReplacement, reducePiChatReplacement } from "./piEvent";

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
});
