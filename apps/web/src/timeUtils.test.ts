import { describe, expect, it, vi } from "vitest";
import { formatCompletedTime } from "./messageUtils";
import { formatCalendarTime, formatLocalDateTime, formatLocalTime } from "./timeUtils";

function timeFormatter(seconds = false) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  });
}

function dateTimeFormatter(seconds = false) {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  });
}

describe("formatLocalTime", () => {
  it("renders afternoon time in 24-hour notation", () => {
    const date = new Date(2026, 6, 15, 18, 7);
    expect(formatLocalTime(date)).toBe(timeFormatter().format(date));
    const parts = timeFormatter().formatToParts(date);
    expect(parts.find((part) => part.type === "hour")?.value).toBe("18");
    expect(parts.some((part) => part.type === "dayPeriod")).toBe(false);
  });

  it("renders midnight as 00", () => {
    const date = new Date(2026, 6, 15, 0, 0);
    expect(formatLocalTime(date)).toBe(timeFormatter().format(date));
    expect(timeFormatter().formatToParts(date).find((part) => part.type === "hour")?.value).toBe("00");
  });

  it("includes seconds only when requested", () => {
    const date = new Date(2026, 6, 15, 18, 7, 9);
    expect(formatLocalTime(date)).toBe(timeFormatter(false).format(date));
    expect(formatLocalTime(date, { seconds: true })).toBe(timeFormatter(true).format(date));
    expect(timeFormatter(true).formatToParts(date).find((part) => part.type === "second")?.value).toBe("09");
    expect(timeFormatter(false).formatToParts(date).some((part) => part.type === "second")).toBe(false);
  });

  it("returns empty string for invalid inputs", () => {
    expect(formatLocalTime(new Date("invalid"))).toBe("");
    expect(formatLocalTime(NaN)).toBe("");
    expect(formatLocalTime(Infinity)).toBe("");
    expect(formatLocalTime(-Infinity)).toBe("");
    expect(formatLocalTime(Number.MAX_VALUE)).toBe("");
  });

  it("returns empty string for zero and negative timestamps", () => {
    expect(formatLocalTime(0)).toBe("");
    expect(formatLocalTime(-1)).toBe("");
    expect(formatLocalTime(-1_700_000_000_000)).toBe("");
    expect(formatLocalTime(new Date(0))).not.toBe("");
  });

  it("passes hourCycle h23 to Intl.DateTimeFormat", () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const spy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) {
      return new OriginalDateTimeFormat(locale, options);
    });
    try {
      formatLocalTime(new Date(2026, 6, 15, 18, 7));
      expect(spy).toHaveBeenCalled();
      const options = spy.mock.calls[0]?.[1];
      expect(options).toMatchObject({ hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("formatLocalDateTime", () => {
  it("preserves date parts in locale order without day period", () => {
    const date = new Date(2026, 6, 15, 18, 7, 9);
    expect(formatLocalDateTime(date, { seconds: true })).toBe(dateTimeFormatter(true).format(date));
    const parts = dateTimeFormatter(true).formatToParts(date);
    expect(parts.find((part) => part.type === "year")?.value).toBe("2026");
    expect(parts.find((part) => part.type === "month")?.value).toBe("07");
    expect(parts.find((part) => part.type === "day")?.value).toBe("15");
    expect(parts.find((part) => part.type === "hour")?.value).toBe("18");
    expect(parts.some((part) => part.type === "dayPeriod")).toBe(false);
  });

  it("renders midnight date-time as 00", () => {
    const date = new Date(2026, 6, 15, 0, 0);
    expect(formatLocalDateTime(date)).toBe(dateTimeFormatter().format(date));
    expect(dateTimeFormatter().formatToParts(date).find((part) => part.type === "hour")?.value).toBe("00");
  });

  it("returns empty string for invalid inputs", () => {
    expect(formatLocalDateTime(new Date("invalid"))).toBe("");
    expect(formatLocalDateTime(NaN)).toBe("");
    expect(formatLocalDateTime(Infinity)).toBe("");
    expect(formatLocalDateTime(Number.MAX_VALUE)).toBe("");
  });

  it("returns empty string for zero and negative timestamps", () => {
    expect(formatLocalDateTime(0)).toBe("");
    expect(formatLocalDateTime(-1)).toBe("");
    expect(formatLocalDateTime(-1_700_000_000_000)).toBe("");
    expect(formatLocalDateTime(new Date(0))).not.toBe("");
  });

  it("passes hourCycle h23 to Intl.DateTimeFormat", () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const spy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) {
      return new OriginalDateTimeFormat(locale, options);
    });
    try {
      formatLocalDateTime(new Date(2026, 6, 15, 18, 7));
      expect(spy).toHaveBeenCalled();
      const options = spy.mock.calls[0]?.[1];
      expect(options).toMatchObject({ hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
    } finally {
      spy.mockRestore();
    }
  });
});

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
