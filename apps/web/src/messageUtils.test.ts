import { describe, expect, it } from "vitest";
import { createdTimeValue, printableMessageMarkdown, sessionHasTerminalError } from "./messageUtils";
import { piChatMessagesToBundles } from "./piEvent";

describe("createdTimeValue", () => {
  it("extracts positive finite numeric and object creation times", () => {
    expect(createdTimeValue(123)).toBe(123);
    expect(createdTimeValue({ created: 456 })).toBe(456);
  });

  it("does not treat mutable timestamps as creation time", () => {
    expect(createdTimeValue({ updated: 123 })).toBeUndefined();
    expect(createdTimeValue({ completed: 123 })).toBeUndefined();
    expect(createdTimeValue({ updated: 123, completed: 456 })).toBeUndefined();
  });

  it("rejects non-finite and non-positive creation times", () => {
    for (const value of [NaN, Infinity, -Infinity, 0, -1]) {
      expect(createdTimeValue(value)).toBeUndefined();
      expect(createdTimeValue({ created: value })).toBeUndefined();
    }
  });
});

describe("printableMessageMarkdown", () => {
  it("includes compaction summaries as printable content", () => {
    expect(printableMessageMarkdown({
      info: { id: "pim_compact", role: "compaction" },
      parts: [{ id: "pim_compact:compaction", type: "compaction", summary: "Earlier work\n\n## Next\nShip it" }],
    })).toBe("Earlier work\n\n## Next\nShip it");
  });
});

describe("sessionHasTerminalError", () => {
  const at = "2026-01-01T00:00:00Z";

  it("treats a failed pi response as a terminal error but not a truncation", () => {
    expect(sessionHasTerminalError(piChatMessagesToBundles([{ id: "pim_1", role: "assistant", createdAt: at, error: { reason: "error" } }]))).toBe(true);
    expect(sessionHasTerminalError(piChatMessagesToBundles([{ id: "pim_2", role: "assistant", createdAt: at, error: { reason: "length" } }]))).toBe(false);
  });

  it("only inspects the last assistant message", () => {
    expect(sessionHasTerminalError(piChatMessagesToBundles([
      { id: "pim_1", role: "assistant", createdAt: at, error: { reason: "error" } },
      { id: "pim_2", role: "assistant", text: "recovered", createdAt: at },
    ]))).toBe(false);
  });
});
