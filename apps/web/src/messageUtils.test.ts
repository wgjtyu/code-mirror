import { describe, expect, it } from "vitest";
import { completedTimeValue, createdTimeValue, formatCompletedTime, printableMessageMarkdown, sessionHasTerminalError } from "./messageUtils";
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

describe("completedTimeValue", () => {
  it("returns undefined for non-object inputs", () => {
    expect(completedTimeValue(undefined)).toBeUndefined();
    expect(completedTimeValue(null)).toBeUndefined();
    expect(completedTimeValue(123)).toBeUndefined();
    expect(completedTimeValue("now")).toBeUndefined();
    expect(completedTimeValue(true)).toBeUndefined();
  });

  it("returns undefined when the completed key is missing", () => {
    expect(completedTimeValue({})).toBeUndefined();
    expect(completedTimeValue({ created: 1 })).toBeUndefined();
    expect(completedTimeValue({ updated: 2, created: 1 })).toBeUndefined();
  });

  it("returns undefined for invalid completed values", () => {
    expect(completedTimeValue({ completed: "now" })).toBeUndefined();
    expect(completedTimeValue({ completed: null })).toBeUndefined();
    expect(completedTimeValue({ completed: undefined })).toBeUndefined();
    expect(completedTimeValue({ completed: NaN })).toBeUndefined();
    expect(completedTimeValue({ completed: Infinity })).toBeUndefined();
    expect(completedTimeValue({ completed: -Infinity })).toBeUndefined();
    expect(completedTimeValue({ completed: -1 })).toBeUndefined();
    expect(completedTimeValue({ completed: 0 })).toBeUndefined();
  });

  it("extracts positive finite completed timestamps", () => {
    const ts = new Date(2026, 0, 2, 18, 23, 41).getTime();
    expect(completedTimeValue({ completed: ts })).toBe(ts);
    expect(completedTimeValue({ created: 1, completed: ts })).toBe(ts);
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

describe("formatCompletedTime", () => {
  const referenceTime = new Date(2026, 6, 15, 12, 0, 0).getTime();

  it("returns empty for absent values", () => {
    expect(formatCompletedTime()).toBe("");
    expect(formatCompletedTime(undefined)).toBe("");
  });

  it("returns empty for non-number types", () => {
    expect(formatCompletedTime(null as unknown as number)).toBe("");
    expect(formatCompletedTime("18:23:41" as unknown as number)).toBe("");
    expect(formatCompletedTime({} as unknown as number)).toBe("");
  });

  it("returns empty for non-finite numbers", () => {
    expect(formatCompletedTime(NaN)).toBe("");
    expect(formatCompletedTime(Infinity)).toBe("");
    expect(formatCompletedTime(-Infinity)).toBe("");
  });

  it("returns empty for non-positive values", () => {
    expect(formatCompletedTime(0)).toBe("");
    expect(formatCompletedTime(-1)).toBe("");
    expect(formatCompletedTime(-1_000_000)).toBe("");
  });

  it("returns empty for invalid date values", () => {
    expect(formatCompletedTime(Number.MAX_VALUE, referenceTime)).toBe("");
  });

  it("formats today using local hours and minutes", () => {
    expect(formatCompletedTime(new Date(2026, 6, 15, 9, 8, 7).getTime(), referenceTime)).toBe("09:08");
  });

  it("formats yesterday and the day before yesterday contextually", () => {
    expect(formatCompletedTime(new Date(2026, 6, 14, 23, 59).getTime(), referenceTime)).toBe("昨天 23:59");
    expect(formatCompletedTime(new Date(2026, 6, 13, 1, 2).getTime(), referenceTime)).toBe("前天 01:02");
  });

  it("formats other dates in the current local year without the year", () => {
    expect(formatCompletedTime(new Date(2026, 0, 2, 18, 23).getTime(), referenceTime)).toBe("01-02 18:23");
  });

  it("formats dates outside the current local year with the year", () => {
    expect(formatCompletedTime(new Date(2025, 11, 28, 18, 23).getTime(), referenceTime)).toBe("2025-12-28 18:23");
  });

  it("gives yesterday precedence across a local year boundary", () => {
    const newYearReference = new Date(2026, 0, 1, 0, 1).getTime();
    expect(formatCompletedTime(new Date(2025, 11, 31, 23, 59).getTime(), newYearReference)).toBe("昨天 23:59");
  });

  it("zero-pads date and time values", () => {
    expect(formatCompletedTime(new Date(2026, 1, 3, 1, 2).getTime(), referenceTime)).toBe("02-03 01:02");
  });

  it("formats future timestamps by local calendar date", () => {
    expect(formatCompletedTime(new Date(2026, 6, 15, 13, 0).getTime(), referenceTime)).toBe("13:00");
    expect(formatCompletedTime(new Date(2026, 6, 16, 1, 2).getTime(), referenceTime)).toBe("07-16 01:02");
    expect(formatCompletedTime(new Date(2027, 0, 2, 1, 2).getTime(), referenceTime)).toBe("2027-01-02 01:02");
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
