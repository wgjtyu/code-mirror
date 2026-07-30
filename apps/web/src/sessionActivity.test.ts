import { describe, expect, it } from "vitest";
import { normalizeSessionTime, normalizeTimestamp, sessionActivityTime } from "./sessionActivity";

describe("normalizeTimestamp", () => {
  it("normalizes Unix seconds and milliseconds to milliseconds", () => {
    expect(normalizeTimestamp(1_770_000_000)).toBe(1_770_000_000_000);
    expect(normalizeTimestamp(1_770_000_000_000)).toBe(1_770_000_000_000);
  });

  it("parses valid date strings and rejects invalid values", () => {
    expect(normalizeTimestamp("2026-02-01T12:34:56.000Z")).toBe(Date.parse("2026-02-01T12:34:56.000Z"));
    for (const value of [undefined, "not a date", 0, -1, NaN, Infinity, {}]) {
      expect(normalizeTimestamp(value)).toBeUndefined();
    }
  });
});

describe("sessionActivityTime", () => {
  it("uses Agent timestamp precedence", () => {
    expect(sessionActivityTime({
      updatedAt: "2026-02-06T00:00:00Z",
      seenAt: "2026-02-05T00:00:00Z",
      createdAt: "2026-02-04T00:00:00Z",
      time: { updated: 1_770_000_000, created: 1_760_000_000 },
    })).toBe(Date.parse("2026-02-06T00:00:00Z"));
  });

  it("falls back through valid timestamps in precedence order", () => {
    expect(sessionActivityTime({ updatedAt: "invalid", seenAt: "2026-02-05T00:00:00Z" })).toBe(Date.parse("2026-02-05T00:00:00Z"));
    expect(sessionActivityTime({ time: { updated: 1_770_000_000, created: 1_760_000_000 } })).toBe(1_770_000_000_000);
    expect(sessionActivityTime({ time: 1_770_000_000 })).toBe(1_770_000_000_000);
  });

  it("normalizes raw time objects without inventing values", () => {
    expect(normalizeSessionTime({ updated: 1_770_000_000, created: 1_760_000_000_000 })).toEqual({
      updated: 1_770_000_000_000,
      created: 1_760_000_000_000,
    });
    expect(normalizeSessionTime({ updated: "invalid" })).toBeUndefined();
  });
});
