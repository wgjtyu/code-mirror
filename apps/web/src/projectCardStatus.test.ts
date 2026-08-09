import { describe, expect, it } from "vitest";
import { PendingPermission, PendingQuestion } from "./store";
import { aggregateProjectCardStatus } from "./projectCardStatus";

const baseOptions = {
  deviceId: "dev_1",
  runtimeStatuses: {},
  pendingPermissions: [] as PendingPermission[],
  pendingQuestions: [] as PendingQuestion[],
  runtimeStatusVisible: true,
};

function perm(id: string, sessionID: string, projectPath = "/repo/a"): PendingPermission {
  return { id, deviceId: "dev_1", projectPath, sessionID, title: "t", createdAt: 0 };
}

function q(id: string, sessionID: string, projectPath = "/repo/a"): PendingQuestion {
  return { id, deviceId: "dev_1", projectPath, sessionID, questions: [], createdAt: 0 };
}

describe("aggregateProjectCardStatus", () => {
  it("returns null when no runtime and no pending", () => {
    expect(aggregateProjectCardStatus({ ...baseOptions, projectPath: "/repo/a" })).toBeNull();
  });

  it("returns attention with count from pending permissions", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      pendingPermissions: [perm("p1", "ses_1"), perm("p2", "ses_2")],
    });
    expect(status?.kind).toBe("attention");
    expect(status?.count).toBe(2);
    expect(status?.label).toBe("Needs input 2");
    expect(status?.color).toBe("orange");
  });

  it("returns attention with count from pending questions", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      pendingQuestions: [q("q1", "ses_1")],
    });
    expect(status?.kind).toBe("attention");
    expect(status?.count).toBe(1);
    expect(status?.label).toBe("Needs input 1");
  });

  it("dedupes session IDs between permissions and questions", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      pendingPermissions: [perm("p1", "ses_1")],
      pendingQuestions: [q("q1", "ses_1")],
    });
    expect(status?.count).toBe(1);
  });

  it("pending attention overlapped with same-session runtime busy counts once", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy" } },
      pendingPermissions: [perm("p1", "ses_1")],
    });
    expect(status?.kind).toBe("attention");
    expect(status?.count).toBe(1);
    expect(status?.sessionIDs).toEqual(["ses_1"]);
  });

  it("pending attention overlapped with same-session runtime retry counts once", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "retry" } },
      pendingPermissions: [perm("p1", "ses_1")],
    });
    expect(status?.kind).toBe("attention");
    expect(status?.count).toBe(1);
    expect(status?.sessionIDs).toEqual(["ses_1"]);
  });

  it("mixed overlap across sessions totals correctly", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy", ses_2: "retry", ses_3: "busy", ses_4: "attention" } },
      pendingPermissions: [perm("p1", "ses_1"), perm("p2", "ses_2")],
      pendingQuestions: [q("q1", "ses_5")],
    });
    expect(status?.kind).toBe("attention");
    expect(status?.count).toBe(5);
    expect(status?.sessionIDs.sort()).toEqual(["ses_1", "ses_2", "ses_3", "ses_4", "ses_5"]);
  });

  it("precedence: attention beats retry and busy", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy", ses_2: "retry", ses_3: "attention" } },
    });
    expect(status?.kind).toBe("attention");
    expect(status?.count).toBe(3);
  });

  it("precedence: retry beats busy", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy", ses_2: "retry" } },
    });
    expect(status?.kind).toBe("retry");
    expect(status?.color).toBe("red");
    expect(status?.count).toBe(2);
    expect(status?.label).toBe("Retry 2");
  });

  it("returns busy when only busy", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy", ses_2: "busy" } },
    });
    expect(status?.kind).toBe("busy");
    expect(status?.color).toBe("blue");
    expect(status?.count).toBe(2);
    expect(status?.label).toBe("Busy 2");
  });

  it("filters out sessions for other projects/devices", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: {
        "dev_1:/repo/a": { ses_1: "busy" },
        "dev_1:/repo/b": { ses_2: "busy" },
        "dev_2:/repo/a": { ses_3: "busy" },
      },
    });
    expect(status?.count).toBe(1);
    expect(status?.sessionIDs).toEqual(["ses_1"]);
  });

  it("does not infer a pending project path from sessionProjectIndex", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      pendingPermissions: [perm("p1", "ses_1", "")],
    });
    expect(status).toBeNull();
  });

  it("does not use another device's sessionProjectIndex entry", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      pendingPermissions: [perm("p1", "ses_1", "")],
    });
    expect(status).toBeNull();
  });

  it("omits idle/unknown runtime statuses", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy", ses_2: "idle", ses_3: "unknown" } },
    });
    expect(status?.count).toBe(1);
  });

  it("hides runtime badges when runtimeStatusVisible is false but keeps pending attention", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy", ses_2: "retry" } },
      pendingPermissions: [perm("p1", "ses_3")],
      runtimeStatusVisible: false,
    });
    expect(status?.kind).toBe("attention");
    expect(status?.count).toBe(1);
    expect(status?.sessionIDs).toEqual(["ses_3"]);
  });

  it("returns null when only runtime exists and runtimeStatusVisible is false", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy" } },
      runtimeStatusVisible: false,
    });
    expect(status).toBeNull();
  });

  it("shows runtime when runtimeStatusVisible is true", () => {
    const status = aggregateProjectCardStatus({
      ...baseOptions,
      projectPath: "/repo/a",
      runtimeStatuses: { "dev_1:/repo/a": { ses_1: "busy" } },
      runtimeStatusVisible: true,
    });
    expect(status?.kind).toBe("busy");
    expect(status?.count).toBe(1);
  });
});
