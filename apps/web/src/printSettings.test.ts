import { describe, expect, it } from "vitest";
import { clampPrintMarginMm, defaultPrintMarginsMm, normalizePrintMarginsMm } from "./printSettings";

describe("printSettings", () => {
  it("clamps one margin value", () => {
    expect(clampPrintMarginMm(80)).toBe(40);
    expect(clampPrintMarginMm(-5)).toBe(0);
    expect(clampPrintMarginMm(12.6)).toBe(13);
    expect(clampPrintMarginMm("12")).toBe(18);
    expect(clampPrintMarginMm(Number.NaN)).toBe(18);
  });

  it("normalizes every side with a per-side fallback", () => {
    const current = { top: 10, right: 11, bottom: 12, left: 13 };

    expect(normalizePrintMarginsMm({ bottom: 30, left: 99 }, current)).toEqual({
      top: 10,
      right: 11,
      bottom: 30,
      left: 40,
    });
    expect(normalizePrintMarginsMm(undefined, current)).toEqual(current);
    expect(normalizePrintMarginsMm("bad", current)).toEqual(current);
  });

  it("returns default margins when no value is available", () => {
    expect(normalizePrintMarginsMm(undefined)).toEqual(defaultPrintMarginsMm());
    expect(normalizePrintMarginsMm([1, 2, 3, 4])).toEqual(defaultPrintMarginsMm());
  });
});
