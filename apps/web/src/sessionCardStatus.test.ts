import { describe, expect, it } from "vitest";
import { getSessionCardStatus } from "./sessionCardStatus";
import { SessionStatusType } from "./useOpencodeEvents";

type StatusCase = [SessionStatusType | undefined, number, string | null];

const statusCases: StatusCase[] = [
  [undefined, 0, null],
  ["idle", 0, null],
  ["unknown", 0, null],
  ["busy", 0, "Busy"],
  ["retry", 0, "Retry"],
  ["attention", 0, "Needs input"],
  ["retry", 1, "Needs input"],
  ["busy", 2, "Needs input"],
];

describe("getSessionCardStatus", () => {
  it.each(statusCases)("maps %s with %s pending to %s", (runtimeStatus, pendingCount, label) => {
    const status = getSessionCardStatus({ runtimeStatus, pendingCount });
    expect(status?.label ?? null).toBe(label);
  });
});
