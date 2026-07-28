import { describe, expect, it } from "vitest";
import { completedTimeValue, createdTimeValue, formatCompletedTime } from "./messageUtils";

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

describe("formatCompletedTime", () => {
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

  it("formats a valid local timestamp using fixed HH:mm:ss", () => {
    expect(formatCompletedTime(new Date(2026, 0, 2, 18, 23, 41).getTime())).toBe("18:23:41");
  });

  it("zero-pads single-digit hour, minute, and second values", () => {
    expect(formatCompletedTime(new Date(2026, 0, 2, 1, 2, 3).getTime())).toBe("01:02:03");
    expect(formatCompletedTime(new Date(2026, 0, 2, 9, 9, 9).getTime())).toBe("09:09:09");
  });
});
