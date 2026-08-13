import { describe, expect, it } from "vitest";
import { formatPrintDateTime } from "./messagePrint";

function printDateTimeFormatter() {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

describe("formatPrintDateTime", () => {
  it("renders date and time in locale order with 24-hour notation", () => {
    const date = new Date(2026, 6, 15, 18, 7, 9);
    expect(formatPrintDateTime(date)).toBe(printDateTimeFormatter().format(date));
    const parts = printDateTimeFormatter().formatToParts(date);
    expect(parts.find((part) => part.type === "year")?.value).toBe("2026");
    expect(parts.find((part) => part.type === "hour")?.value).toBe("18");
    expect(parts.find((part) => part.type === "second")?.value).toBe("09");
    expect(parts.some((part) => part.type === "dayPeriod")).toBe(false);
  });

  it("renders midnight as 00", () => {
    const date = new Date(2026, 6, 15, 0, 0, 0);
    expect(formatPrintDateTime(date)).toBe(printDateTimeFormatter().format(date));
    expect(printDateTimeFormatter().formatToParts(date).find((part) => part.type === "hour")?.value).toBe("00");
  });
});
