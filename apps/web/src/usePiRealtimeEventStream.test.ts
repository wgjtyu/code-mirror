import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPiApprovals, RequestError } from "./api";
import { usePiRealtimeEventStream } from "./usePiRealtimeEventStream";
import { acceptPiPromptSubmission, beginPiPromptSubmission } from "./piPromptTracking";
import { useWebStore } from "./store";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, listPiApprovals: vi.fn() };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const epoch = "abcdefghijklmnop";
const firstApproval = {
  id: "pia_first",
  sessionId: "pis_1",
  tool: "write" as const,
  path: "/private/first.ts",
  createdAt: "2026-08-21T09:00:00Z",
  expiresAt: "2026-08-21T09:05:00Z",
};
const nextApproval = { ...firstApproval, id: "pia_next", path: "/private/next.ts" };

describe("usePiRealtimeEventStream approvals", () => {
  const sources: TestEventSource[] = [];

  class TestEventSource extends EventTarget {
    onerror: ((event: Event) => void) | null = null;
    constructor(readonly url: string | URL) {
      super();
      sources.push(this);
    }
    close() {}
  }

  beforeEach(() => {
    sources.length = 0;
    useWebStore.getState().resetWorkspaceState();
    vi.mocked(listPiApprovals).mockReset();
    vi.stubGlobal("EventSource", TestEventSource);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("replays an event racing the connect snapshot and replaces from reconnect", async () => {
    const first = deferred<Awaited<ReturnType<typeof listPiApprovals>>>();
    vi.mocked(listPiApprovals)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ approvals: [firstApproval], cursor: { epoch, sequence: 1 } })
      .mockResolvedValueOnce({ approvals: [], cursor: { epoch, sequence: 3 } });
    const discovered = vi.fn();
    const deviceRef = { current: "dev_1" };
    const sessionRef = { current: "pis_1" };
    const { unmount } = renderHook(() => usePiRealtimeEventStream({
      auth: "authenticated",
      backendKind: "pi",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_1",
      selectedDeviceIdRef: deviceRef,
      selectedSessionIdRef: sessionRef,
      activeProjectPathRef: { current: "pi-project:proj_1" },
      setEventState: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshSnapshot: vi.fn().mockResolvedValue({ epoch, sequence: 1 }),
      scrollMessagesToEndIfNearBottom: vi.fn(),
      notifyTaskCompleted: vi.fn(),
      onApprovalDiscovered: discovered,
    }));

    sources[0].dispatchEvent(new MessageEvent("connected"));
    sources[0].dispatchEvent(new MessageEvent("connected"));
    sources[0].dispatchEvent(new MessageEvent("pi-approval", { data: JSON.stringify({ body: {
      type: "approval.replaced",
      sessionId: "pis_1",
      epoch,
      sequence: 2,
      approvals: [nextApproval],
    } }) }));
    await act(() => first.resolve({ approvals: [firstApproval], cursor: { epoch, sequence: 1 } }));

    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals.map((item) => item.id)).toEqual(["pia_next"]));
    expect(listPiApprovals).toHaveBeenCalledTimes(2);
    expect(discovered).toHaveBeenCalledWith(expect.objectContaining({ id: "pia_next" }));

    sources[0].dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toEqual([]));
    unmount();
  });

  it("clears unsupported approval details and delegates idle completion", async () => {
    useWebStore.getState().replacePendingPiApprovals("dev_1", "pis_1", [{
      ...firstApproval,
      deviceId: "dev_1",
      projectPath: "/workspace/app",
    }]);
    vi.mocked(listPiApprovals).mockRejectedValue(new RequestError("unsupported", 501, "approval_operation_unsupported"));
    const notifyTaskCompleted = vi.fn();
    renderHook(() => usePiRealtimeEventStream({
      auth: "authenticated",
      backendKind: "pi",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_1",
      selectedDeviceIdRef: { current: "dev_1" },
      selectedSessionIdRef: { current: "pis_1" },
      activeProjectPathRef: { current: "pi-project:proj_1" },
      setEventState: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshSnapshot: vi.fn().mockResolvedValue({ epoch, sequence: 1 }),
      scrollMessagesToEndIfNearBottom: vi.fn(),
      notifyTaskCompleted,
    }));

    sources[0].dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toEqual([]));
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync",
      sessionId: "pis_1",
      epoch,
      sequence: 2,
      status: "idle",
      messages: [],
    } }) }));
    expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:pi-project:proj_1"]).toEqual({ pis_1: "idle" });
  });

  it("does not complete a task from idle frames predating prompt acceptance", () => {
    useWebStore.setState({ currentUserId: "user-a" });
    const token = beginPiPromptSubmission("user-a", "dev_1", "pis_1");
    const notifyTaskCompleted = vi.fn();
    renderHook(() => usePiRealtimeEventStream({
      auth: "authenticated",
      backendKind: "pi",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_1",
      selectedDeviceIdRef: { current: "dev_1" },
      selectedSessionIdRef: { current: "pis_1" },
      activeProjectPathRef: { current: "pi-project:proj_1" },
      setEventState: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshSnapshot: vi.fn().mockResolvedValue({ epoch, sequence: 1 }),
      scrollMessagesToEndIfNearBottom: vi.fn(),
      notifyTaskCompleted,
    }));

    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync", sessionId: "pis_1", epoch, sequence: 2, status: "idle", messages: [],
    } }) }));
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    acceptPiPromptSubmission("user-a", "dev_1", "pis_1", token);
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync", sessionId: "pis_1", epoch, sequence: 3, status: "idle", messages: [],
    } }) }));
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync", sessionId: "pis_1", epoch, sequence: 4, status: "busy", messages: [],
    } }) }));
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync", sessionId: "pis_1", epoch, sequence: 5, status: "idle", messages: [],
    } }) }));
    expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
  });
});
