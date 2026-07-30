import { describe, expect, it } from "vitest";
import { formatCompletedTime } from "./messageUtils";
import { formatCalendarTime } from "./timeUtils";

describe("formatCalendarTime", () => {
  const referenceTime = new Date(2026, 6, 15, 12, 0).getTime();

  it("formats all local calendar display ranges", () => {
    expect(formatCalendarTime(new Date(2026, 6, 15, 9, 8).getTime(), referenceTime)).toBe("09:08");
    expect(formatCalendarTime(new Date(2026, 6, 14, 23, 59).getTime(), referenceTime)).toBe("昨天 23:59");
    expect(formatCalendarTime(new Date(2026, 6, 13, 1, 2).getTime(), referenceTime)).toBe("前天 01:02");
    expect(formatCalendarTime(new Date(2026, 0, 2, 18, 23).getTime(), referenceTime)).toBe("01-02 18:23");
    expect(formatCalendarTime(new Date(2025, 11, 28, 18, 23).getTime(), referenceTime)).toBe("2025-12-28 18:23");
  });

  it("uses local date boundaries across DST and year transitions", () => {
    const dstReference = new Date(2026, 2, 9, 0, 1).getTime();
    expect(formatCalendarTime(new Date(2026, 2, 8, 23, 59).getTime(), dstReference)).toBe("昨天 23:59");

    const newYearReference = new Date(2026, 0, 1, 0, 1).getTime();
    expect(formatCalendarTime(new Date(2025, 11, 31, 23, 59).getTime(), newYearReference)).toBe("昨天 23:59");
  });

  it("rejects invalid timestamps", () => {
    for (const value of [undefined, 0, -1, NaN, Infinity, Number.MAX_VALUE]) {
      expect(formatCalendarTime(value, referenceTime)).toBe("");
    }
  });

  it("keeps completed-time rendering behavior through its compatibility wrapper", () => {
    const value = new Date(2026, 6, 14, 23, 59).getTime();
    expect(formatCompletedTime(value, referenceTime)).toBe(formatCalendarTime(value, referenceTime));
  });
});
