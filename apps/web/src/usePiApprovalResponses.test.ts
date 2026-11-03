import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RequestError, clearPiApprovals, listPiApprovals, respondPiApproval } from "./api";
import { useWebStore, type PendingPiApproval } from "./store";
import { usePiApprovalResponses } from "./usePiApprovalResponses";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, clearPiApprovals: vi.fn(), listPiApprovals: vi.fn(), respondPiApproval: vi.fn() };
});

const approval: PendingPiApproval = {
  id: "pia_1",
  deviceId: "dev_1",
  projectPath: "pi-project:pip_1",
  sessionId: "native_1",
  tool: "write",
  path: "/private/file.ts",
  reviewerFeedback: "The target is unrelated to the current request.",
  createdAt: "2026-08-21T09:00:00Z",
  expiresAt: "2026-08-21T09:05:00Z",
};
const cursor = { epoch: "abcdefghijklmnop", sequence: 1 };

describe("usePiApprovalResponses", () => {
  beforeEach(() => {
    useWebStore.getState().resetWorkspaceState();
    useWebStore.setState({ pendingPiApprovals: [approval] });
    vi.mocked(clearPiApprovals).mockReset();
    vi.mocked(listPiApprovals).mockReset();
    vi.mocked(respondPiApproval).mockReset();
  });

  function setup() {
    return renderHook(() => usePiApprovalResponses({ selectedDeviceId: "dev_1", selectedSessionId: "native_1", setError: vi.fn() }));
  }

  it("dispatches session decisions and removes successful or stale requests", async () => {
    vi.mocked(respondPiApproval).mockResolvedValueOnce(undefined);
    const { result } = setup();
    await act(() => result.current.respondToPiApproval(approval, "session"));
    expect(respondPiApproval).toHaveBeenCalledWith("dev_1", "native_1", "pia_1", "session", undefined);
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
    expect(useWebStore.getState().inboxHistory[0]).toMatchObject({
      kind: "pi-approval",
      item: { deviceId: "dev_1", sessionId: "native_1", tool: "write" },
      response: "session",
    });
    expect(useWebStore.getState().inboxHistory[0]).not.toHaveProperty("item.path");
    const persisted = useWebStore.persist.getOptions().partialize?.(useWebStore.getState());
    expect(JSON.stringify(persisted)).toContain("pi-approval");
    expect(JSON.stringify(persisted)).not.toContain("/private/file.ts");
    expect(JSON.stringify(persisted)).not.toContain("The target is unrelated to the current request.");
    expect(JSON.stringify(persisted)).not.toContain("pia_1");

    useWebStore.setState({ pendingPiApprovals: [approval] });
    vi.mocked(respondPiApproval).mockRejectedValueOnce(new RequestError("stale", 404));
    await act(() => result.current.respondToPiApproval(approval, "once"));
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
  });

  it("passes the note with the decision", async () => {
    vi.mocked(respondPiApproval).mockResolvedValueOnce(undefined);
    const { result } = setup();
    await act(() => result.current.respondToPiApproval(approval, "reject", "  Explain the failure first.  "));
    expect(respondPiApproval).toHaveBeenCalledWith("dev_1", "native_1", "pia_1", "reject", "  Explain the failure first.  ");
  });

  it("repairs conflicts from approval.list and exposes clear-session approvals", async () => {
    vi.mocked(respondPiApproval).mockRejectedValueOnce(new RequestError("conflict", 409));
    vi.mocked(listPiApprovals).mockResolvedValueOnce({ approvals: [], cursor });
    vi.mocked(clearPiApprovals).mockResolvedValueOnce(undefined);
    const { result } = setup();

    await act(() => result.current.respondToPiApproval(approval, "reject"));
    expect(listPiApprovals).toHaveBeenCalledWith("dev_1", "native_1", { signal: undefined });
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);

    useWebStore.setState({ pendingPiApprovals: [approval] });
    await act(() => result.current.clearSessionApprovals());
    expect(clearPiApprovals).toHaveBeenCalledWith("dev_1", "native_1");
    expect(useWebStore.getState().pendingPiApprovals).toEqual([approval]);
  });
});
