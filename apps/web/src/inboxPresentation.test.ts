import { describe, expect, it } from "vitest";
import { PendingPermission, PendingQuestion } from "./store";
import {
  InboxInteraction,
  inboxInteractionKey,
  inboxInteractionKeyForItem,
  matchPiApprovalHistory,
  queueInteractions,
  resolveInboxOperability,
  sortInboxInteractions,
} from "./inboxPresentation";
import type { InboxHistoryItem } from "./store";
import type { PiApprovalHistoryItem } from "./api";

function makePermission(id: string, deviceId: string, createdAt: number): PendingPermission {
  return {
    id,
    deviceId,
    projectPath: "/workspace/app",
    sessionID: `ses_${id}`,
    title: `Permission ${id}`,
    createdAt,
  };
}

function makeQuestion(id: string, deviceId: string, createdAt: number): PendingQuestion {
  return {
    id,
    deviceId,
    projectPath: "/workspace/app",
    sessionID: `ses_${id}`,
    questions: [{ question: "Q", header: "Header", options: [{ label: "A", description: "" }] }],
    createdAt,
  };
}

describe("inboxInteractionKey", () => {
  it("encodes kind, deviceId and interactionId", () => {
    expect(inboxInteractionKey("permission", "dev_1", "perm_1")).toBe("opencode:dev_1:_:_:permission:perm_1");
    expect(inboxInteractionKey("question", "dev_1", "q_1")).toBe("opencode:dev_1:_:_:question:q_1");
  });

  it("uses underscore fallback when device or id is empty", () => {
    expect(inboxInteractionKey("permission", "", "perm_1")).toBe("opencode:_:_:_:permission:perm_1");
    expect(inboxInteractionKey("question", "dev_1", "")).toBe("opencode:dev_1:_:_:question:_");
  });

  it("does not collide across kinds or devices for the same interaction id", () => {
    const a = inboxInteractionKey("permission", "dev_1", "id_1");
    const b = inboxInteractionKey("question", "dev_1", "id_1");
    const c = inboxInteractionKey("permission", "dev_2", "id_1");
    const d = inboxInteractionKey("pi-approval", "dev_1", "id_1");
    expect(new Set([a, b, c, d]).size).toBe(4);
  });
});

describe("inboxInteractionKeyForItem", () => {
  it("produces a key for a permission item", () => {
    const item: InboxInteraction = { kind: "permission", item: makePermission("perm_1", "dev_1", 1) };
    expect(inboxInteractionKeyForItem(item)).toBe("opencode:dev_1:%2Fworkspace%2Fapp:ses_perm_1:permission:perm_1");
  });

  it("produces a key for a question item", () => {
    const item: InboxInteraction = { kind: "question", item: makeQuestion("q_1", "dev_1", 1) };
    expect(inboxInteractionKeyForItem(item)).toBe("opencode:dev_1:%2Fworkspace%2Fapp:ses_q_1:question:q_1");
  });
});

describe("sortInboxInteractions", () => {
  it("orders by createdAt and uses key as a stable tie-break", () => {
    const a: InboxInteraction = { kind: "permission", item: makePermission("perm_b", "dev_1", 100) };
    const b: InboxInteraction = { kind: "question", item: makeQuestion("q_a", "dev_1", 50) };
    const c: InboxInteraction = { kind: "permission", item: makePermission("perm_a", "dev_1", 100) };
    const d: InboxInteraction = { kind: "question", item: makeQuestion("q_c", "dev_1", 100) };
    const sorted = sortInboxInteractions([a, b, c, d]);
    expect(sorted.map((entry) => entry.item.id)).toEqual(["q_a", "perm_a", "perm_b", "q_c"]);
  });

  it("keeps the order when createdAt and key are equal (no throws)", () => {
    const a: InboxInteraction = { kind: "permission", item: makePermission("perm_1", "dev_1", 100) };
    const b: InboxInteraction = { kind: "question", item: makeQuestion("perm_1", "dev_1", 100) };
    const sorted = sortInboxInteractions([a, b]);
    expect(sorted).toHaveLength(2);
  });
});

describe("queueInteractions", () => {
  it("returns the active key as active and excludes it from the queue", () => {
    const items = [
      { key: "permission:dev_1:perm_1", value: "a" },
      { key: "permission:dev_1:perm_2", value: "b" },
      { key: "question:dev_1:q_1", value: "c" },
    ];
    const result = queueInteractions(items, new Set(), "permission:dev_1:perm_2");
    expect(result.active?.value).toBe("b");
    expect(result.queue.map((entry) => entry.value)).toEqual(["a", "c"]);
  });

  it("picks the first eligible item as active when activeKey is null", () => {
    const items = [
      { key: "permission:dev_1:perm_1", value: "a" },
      { key: "permission:dev_1:perm_2", value: "b" },
    ];
    const result = queueInteractions(items, new Set(), null);
    expect(result.active?.value).toBe("a");
    expect(result.queue.map((entry) => entry.value)).toEqual(["b"]);
  });

  it("skips deferred keys and reports the count", () => {
    const items = [
      { key: "permission:dev_1:perm_1", value: "a" },
      { key: "permission:dev_1:perm_2", value: "b" },
    ];
    const result = queueInteractions(items, new Set(["permission:dev_1:perm_1"]), null);
    expect(result.active?.value).toBe("b");
    expect(result.queue).toEqual([]);
    expect(result.skippedDeferred).toBe(1);
  });

  it("dedupes keys that appear multiple times", () => {
    const items = [
      { key: "permission:dev_1:perm_1", value: "a" },
      { key: "permission:dev_1:perm_1", value: "dup" },
    ];
    const result = queueInteractions(items, new Set(), null);
    expect(result.active?.value).toBe("a");
    expect(result.queue).toEqual([]);
  });

  it("falls back to the first eligible item when the active key is not in the list", () => {
    const items = [{ key: "permission:dev_1:perm_1", value: "a" }];
    const result = queueInteractions(items, new Set(), "permission:dev_1:perm_2");
    expect(result.active?.value).toBe("a");
    expect(result.queue).toEqual([]);
  });
});

describe("resolveInboxOperability", () => {
  it("returns canOperate true for owner role", () => {
    const result = resolveInboxOperability({ selectedDeviceId: "dev_1", itemDeviceId: "dev_1", role: "owner", devices: [{ id: "dev_1" } as any] });
    expect(result.canOperate).toBe(true);
    expect(result.role).toBe("owner");
    expect(result.isCurrentDevice).toBe(true);
  });

  it("returns canOperate true for operator role", () => {
    const result = resolveInboxOperability({ selectedDeviceId: "dev_1", itemDeviceId: "dev_1", role: "operator", devices: [{ id: "dev_1" } as any] });
    expect(result.canOperate).toBe(true);
  });

  it("returns canOperate false for viewer role", () => {
    const result = resolveInboxOperability({ selectedDeviceId: "dev_1", itemDeviceId: "dev_1", role: "viewer", devices: [{ id: "dev_1" } as any] });
    expect(result.canOperate).toBe(false);
    expect(result.isCurrentDevice).toBe(true);
  });

  it("returns canOperate true for a known device with undefined role", () => {
    const result = resolveInboxOperability({ selectedDeviceId: "dev_1", itemDeviceId: "dev_1", role: undefined, devices: [{ id: "dev_1" } as any] });
    expect(result.canOperate).toBe(true);
  });

  it("marks isCurrentDevice false when deviceIds differ", () => {
    const result = resolveInboxOperability({ selectedDeviceId: "dev_1", itemDeviceId: "dev_2", role: "owner", devices: [{ id: "dev_2" } as any] });
    expect(result.isCurrentDevice).toBe(false);
  });
});

describe("matchPiApprovalHistory", () => {
  const entry: Extract<InboxHistoryItem, { kind: "pi-approval" }> = {
    id: "pi-history:dev_1:ses_1:1",
    kind: "pi-approval",
    item: { deviceId: "dev_1", sessionId: "ses_1", tool: "bash" },
    response: "session",
    respondedAt: Date.parse("2026-01-01T00:00:10.000Z"),
  };

  function historyItem(overrides: Partial<PiApprovalHistoryItem> = {}): PiApprovalHistoryItem {
    return {
      id: "pia_1",
      sessionId: "ses_1",
      tool: "bash",
      decision: "session",
      status: "succeeded",
      requestedAt: "2026-01-01T00:00:09.000Z",
      decidedAt: "2026-01-01T00:00:10.100Z",
      ...overrides,
    };
  }

  it("picks the approval with the closest decision time", () => {
    const match = matchPiApprovalHistory([
      historyItem({ id: "far", decidedAt: "2026-01-01T00:00:12.000Z" }),
      historyItem({ id: "near", decidedAt: "2026-01-01T00:00:10.100Z" }),
    ], entry);
    expect(match?.id).toBe("near");
  });

  it("ignores approvals with a different tool or decision", () => {
    expect(matchPiApprovalHistory([historyItem({ tool: "edit" })], entry)).toBeNull();
    expect(matchPiApprovalHistory([historyItem({ decision: "once" })], entry)).toBeNull();
  });

  it("ignores approvals decided outside the clock window", () => {
    expect(matchPiApprovalHistory([historyItem({ decidedAt: "2026-01-01T01:00:00.000Z" })], entry)).toBeNull();
  });

  it("ignores approvals without a decision time", () => {
    expect(matchPiApprovalHistory([historyItem({ decidedAt: undefined })], entry)).toBeNull();
  });

  it("returns null for an empty history", () => {
    expect(matchPiApprovalHistory([], entry)).toBeNull();
  });
});
