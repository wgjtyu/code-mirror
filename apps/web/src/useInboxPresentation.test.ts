import { afterEach, describe, expect, it } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { vi } from "vitest";
import { useWebStore } from "./store";
import { useInboxPresentation } from "./useInboxPresentation";
import { inboxInteractionKey, inboxInteractionKeyForItem, queueInteractions, sortInboxInteractions } from "./inboxPresentation";
import { logPiApprovalDiagnostic } from "./piApprovalDiagnostics";

vi.mock("./piApprovalDiagnostics", () => ({ logPiApprovalDiagnostic: vi.fn() }));

afterEach(() => {
  localStorage.clear();
  useWebStore.setState({
    pendingPermissions: [],
    pendingPiApprovals: [],
    pendingQuestions: [],
    inboxHistory: [],
    deferredInboxKeys: [],
  });
  vi.mocked(logPiApprovalDiagnostic).mockReset();
});

function makePermission(id: string, deviceId: string, createdAt: number) {
  return {
    id,
    deviceId,
    projectPath: "/workspace/app",
    sessionID: `ses_${id}`,
    title: `Approve ${id}`,
    createdAt,
  };
}

function makeQuestion(id: string, deviceId: string, createdAt: number) {
  return {
    id,
    deviceId,
    projectPath: "/workspace/app",
    sessionID: `ses_${id}`,
    questions: [{ question: "Q", header: "H", options: [{ label: "A", description: "" }] }],
    createdAt,
  };
}

function makePiApproval(id: string, deviceId: string) {
  return {
    id,
    deviceId,
    projectPath: "/workspace/app",
    sessionId: `pis_${id}`,
    tool: "bash" as const,
    command: "echo safe",
    createdAt: "2026-09-17T06:48:20Z",
    expiresAt: "2026-09-17T06:53:20Z",
  };
}

describe("useInboxPresentation", () => {
  it("does not present a discovered interaction until access resources are ready", () => {
    const permission = makePermission("gated", "dev_1", 1);
    useWebStore.setState({ pendingPermissions: [permission] });
    const { result, rerender } = renderHook(({ ready }) => useInboxPresentation({ selectedDeviceId: "dev_1", selectedRole: "owner", devices: [{ id: "dev_1" } as any], accessResourcesReady: ready }), { initialProps: { ready: false } });
    expect(result.current.active).toBeNull();
    rerender({ ready: true });
    act(() => result.current.discover("permission", permission));
    expect(result.current.active?.item.id).toBe("gated");
  });

  it("does not present persisted pending items until explicitly discovered", () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", pendingPermissions: [makePermission("persisted", "dev_1", 1)] });
    const { result } = renderHook(() => useInboxPresentation({ selectedDeviceId: "dev_1", selectedRole: "owner", devices: [{ id: "dev_1" } as any], accessResourcesReady: true }));

    expect(result.current.active).toBeNull();
    act(() => {
      useWebStore.getState().upsertPendingPermission(makePermission("new", "dev_1", 2));
      result.current.discover("permission", makePermission("new", "dev_1", 2));
    });
    expect(result.current.active?.item.id).toBe("new");
  });
  it("marks an interaction as deferred without removing it from pending", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [makePermission("perm_1", "dev_1", 1)],
    });

    const { result } = renderHook(() => useInboxPresentation({ selectedDeviceId: "dev_1", selectedRole: "owner", devices: [{ id: "dev_1" } as any], accessResourcesReady: true }));

    act(() => {
      result.current.discover("permission", makePermission("perm_1", "dev_1", 1));
    });

    expect(result.current.active?.item.id).toBe("perm_1");

    act(() => {
      result.current.laterInteraction(result.current.active!);
    });

    expect(result.current.active).toBeNull();
    expect(useWebStore.getState().pendingPermissions).toHaveLength(1);
    expect(useWebStore.getState().deferredInboxKeys).toEqual([inboxInteractionKeyForItem({ kind: "permission", item: makePermission("perm_1", "dev_1", 1) })]);
    expect(useWebStore.getState().inboxHistory).toEqual([]);
  });

  it("advances to the next item when the active interaction is removed", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [makePermission("perm_first", "dev_1", 100), makePermission("perm_second", "dev_1", 200)],
    });

    const { result } = renderHook(() => useInboxPresentation({ selectedDeviceId: "dev_1", selectedRole: "owner", devices: [{ id: "dev_1" } as any], accessResourcesReady: true }));

    act(() => {
      result.current.discover("permission", makePermission("perm_first", "dev_1", 100));
      result.current.discover("permission", makePermission("perm_second", "dev_1", 200));
    });

    expect(result.current.active?.item.id).toBe("perm_first");

    act(() => {
      useWebStore.getState().removePendingPermission("perm_first", "dev_1");
    });

    expect(result.current.active?.item.id).toBe("perm_second");
  });

  it("reconciles deferred keys when pending items disappear", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [makePermission("perm_active", "dev_1", 100)],
      pendingQuestions: [],
    });
    useWebStore.getState().markInboxInteractionDeferred(inboxInteractionKeyForItem({ kind: "permission", item: makePermission("perm_active", "dev_1", 100) }));

    renderHook(() => useInboxPresentation({ selectedDeviceId: "dev_1", selectedRole: "owner", devices: [{ id: "dev_1" } as any], accessResourcesReady: true }));

    expect(useWebStore.getState().deferredInboxKeys).toEqual([inboxInteractionKeyForItem({ kind: "permission", item: makePermission("perm_active", "dev_1", 100) })]);

    act(() => {
      useWebStore.getState().removePendingPermission("perm_active", "dev_1");
      useWebStore.setState({ pendingPermissions: [] });
    });

    expect(useWebStore.getState().deferredInboxKeys).toEqual([]);
  });

  it("presents an operator interaction from a non-selected device", () => {
    const permission = makePermission("remote", "dev_remote", 1);
    useWebStore.setState({ pendingPermissions: [permission] });
    const { result } = renderHook(() => useInboxPresentation({
      selectedDeviceId: "dev_selected",
      devices: [{ id: "dev_selected", accessRole: "owner" } as any, { id: "dev_remote", accessRole: "operator" } as any],
      accessResourcesReady: true,
    }));

    act(() => result.current.discover("permission", permission));
    expect(result.current.active?.item.deviceId).toBe("dev_remote");
  });

  it("logs why a discovered Pi approval is blocked from presentation", () => {
    const approval = makePiApproval("blocked", "dev_viewer");
    useWebStore.setState({ pendingPiApprovals: [approval] });
    const { result } = renderHook(() => useInboxPresentation({
      selectedDeviceId: "dev_selected",
      devices: [{ id: "dev_viewer", accessRole: "viewer" } as any],
      accessResourcesReady: true,
    }));

    act(() => result.current.discover("pi-approval", approval));

    expect(result.current.active).toBeNull();
    expect(logPiApprovalDiagnostic).toHaveBeenCalledWith("discovery_callback", expect.objectContaining({
      approvalId: "blocked",
      duplicate: false,
    }));
    expect(logPiApprovalDiagnostic).toHaveBeenCalledWith("presentation_evaluated", expect.objectContaining({
      approvalId: "blocked",
      deviceKnown: true,
      outcome: "blocked_role",
      role: "viewer",
    }), "warn");
  });

  it("does not present viewer or pathless OpenCode interactions", () => {
    const viewer = makePermission("viewer", "dev_viewer", 1);
    const pathless = { ...makeQuestion("pathless", "dev_operator", 2), projectPath: "" };
    useWebStore.setState({ pendingPermissions: [viewer], pendingQuestions: [pathless] });
    const { result } = renderHook(() => useInboxPresentation({
      selectedDeviceId: "dev_selected",
      devices: [{ id: "dev_viewer", accessRole: "viewer" } as any, { id: "dev_operator", accessRole: "operator" } as any],
      accessResourcesReady: true,
    }));

    act(() => {
      result.current.discover("permission", viewer);
      result.current.discover("question", pathless);
    });
    expect(result.current.active).toBeNull();
  });
});

describe("sortInboxInteractions and queueInteractions", () => {
  it("sorts inbox interactions by createdAt with key tie-break", () => {
    const items = [
      { kind: "permission" as const, item: makePermission("perm_b", "dev_1", 100) },
      { kind: "question" as const, item: makeQuestion("q_a", "dev_1", 50) },
      { kind: "permission" as const, item: makePermission("perm_a", "dev_1", 100) },
    ];
    expect(sortInboxInteractions(items).map((entry) => entry.item.id)).toEqual(["q_a", "perm_a", "perm_b"]);
  });

  it("queueInteractions dedupes and reports deferred", () => {
    const items = [
      { key: inboxInteractionKey("permission", "dev_1", "perm_1"), item: makePermission("perm_1", "dev_1", 1) },
      { key: inboxInteractionKey("permission", "dev_1", "perm_2"), item: makePermission("perm_2", "dev_1", 2) },
      { key: inboxInteractionKey("permission", "dev_1", "perm_1"), item: makePermission("perm_1", "dev_1", 1) },
    ];
    const result = queueInteractions(items, new Set([inboxInteractionKey("permission", "dev_1", "perm_2")]), null);
    expect(result.active?.item.id).toBe("perm_1");
    expect(result.queue).toEqual([]);
    expect(result.skippedDeferred).toBe(1);
  });
});
