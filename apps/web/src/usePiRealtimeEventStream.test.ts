import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPiApprovals, RequestError } from "./api";
import { usePiRealtimeEventStream } from "./usePiRealtimeEventStream";
import { acceptPiPromptSubmission, beginPiPromptSubmission } from "./piPromptTracking";
import { useWebStore } from "./store";
import { commitPiChatSnapshot, getPiChatCursor } from "./piChatCache";
import { SESSION_MESSAGE_CACHE_LIMIT } from "./messageCacheDb";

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
    useWebStore.setState({ currentUserId: "user-a", devices: [{ id: "dev_1", name: "Pi", backendKind: "pi", revoked: false, online: true, createdAt: "" }], selectedDeviceId: "dev_1", selectedSessionId: "pis_1" });
    vi.mocked(listPiApprovals).mockReset();
    vi.stubGlobal("EventSource", TestEventSource);
  });

  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

    function renderChat(refreshSnapshot: () => Promise<{ epoch: string; sequence: number; status?: "busy" | "idle" } | undefined>) {
        const setEventState = vi.fn();
        const notifyTaskCompleted = vi.fn();
        const result = renderHook(() => usePiRealtimeEventStream({
            auth: "authenticated", backendKind: "pi", selectedDeviceId: "dev_1", selectedSessionId: "pis_1",
            selectedDeviceIdRef: { current: "dev_1" }, selectedSessionIdRef: { current: "pis_1" },
            activeProjectPathRef: { current: "pi-project:proj_1" }, setEventState,
            setSessionStatus: vi.fn(), refreshSnapshot, scrollMessagesToEndIfNearBottom: vi.fn(), notifyTaskCompleted,
        }));
        return { ...result, setEventState, notifyTaskCompleted };
    }

    it.each(["reject", "undefined", "empty"])("recovers from first bootstrap %s without another frame and stops retrying on success", async (failure) => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const refresh = vi.fn().mockResolvedValue({ epoch, sequence: 1, status: "idle" });
        if (failure === "reject") refresh.mockRejectedValueOnce(new Error("offline"));
        else refresh.mockResolvedValueOnce(failure === "undefined" ? undefined : { epoch: "", sequence: 0 });
        const { unmount, setEventState, notifyTaskCompleted } = renderChat(refresh);
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        expect(setEventState).not.toHaveBeenCalledWith("live");
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(setEventState).toHaveBeenLastCalledWith("live");
        expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(refresh).toHaveBeenCalledTimes(2);
        unmount();
    });

    it("keeps retries single-flight, backs off and clears pending work on cleanup", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const pending = deferred<undefined>();
        const refresh = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
        const { unmount } = renderChat(refresh);
        await act(async () => {
            sources[0].dispatchEvent(new MessageEvent("connected"));
            sources[0].dispatchEvent(new MessageEvent("connected"));
        });
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        expect(refresh).toHaveBeenCalledTimes(1);
        await act(() => pending.resolve(undefined));
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(refresh).toHaveBeenCalledTimes(2);
        await act(() => vi.advanceTimersByTimeAsync(499));
        expect(refresh).toHaveBeenCalledTimes(2);
        unmount();
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it("invalidates old connection snapshots and recovers without falsely becoming live", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const old = deferred<{ epoch: string; sequence: number; status: "idle" }>();
        const refresh = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({ epoch: "qrstuvwxyzabcdef", sequence: 1, status: "busy" });
        const { setEventState, notifyTaskCompleted } = renderChat(refresh);
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(() => old.resolve({ epoch, sequence: 100, status: "idle" }));
        expect(setEventState).not.toHaveBeenCalledWith("live");
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(setEventState).toHaveBeenLastCalledWith("live");
    });

    it("ignores duplicate replacements and restores a cursor advanced by another cache writer", async () => {
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const refresh = vi.fn().mockResolvedValue({ epoch, sequence: 1 });
        const { unmount } = renderChat(refresh);
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        const replacement = { type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 2, status: "busy" as const, messages: [] };
        await act(async () => {
            commitPiChatSnapshot("user-a", "dev_1", "pis_1", { ...replacement, sequence: 3 });
            sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: replacement }) }));
            sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: replacement }) }));
        });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")?.sequence).toBe(3);
        unmount();
    });

    it("continues the selected stream after the session cache is evicted at capacity", async () => {
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const refresh = vi.fn().mockResolvedValue({ epoch, sequence: 1 });
        const { notifyTaskCompleted } = renderChat(refresh);
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        const replacement = { type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 2, status: "busy", messages: [] };
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: replacement }) })));
        act(() => {
            for (let index = 0; index < SESSION_MESSAGE_CACHE_LIMIT; index++) {
                useWebStore.getState().setSessionMessageCache(`dev_1:pis_other_${index}`, []);
            }
        });
        expect(useWebStore.getState().messagesBySessionKey["dev_1:pis_1"]).toBeUndefined();
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")).toBeUndefined();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            ...replacement, sequence: 3, status: "idle",
            messages: [{ id: "final", role: "assistant", text: "final after eviction", createdAt: "2026-09-09T00:00:00Z" }],
        } }) })));
        expect(sources).toHaveLength(1);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("final after eviction");
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")?.sequence).toBe(3);
        expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
    });

    it("does not complete on an idle resync until the final snapshot arrives", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const refresh = vi.fn().mockResolvedValueOnce({ epoch, sequence: 1, status: "busy" })
            .mockResolvedValueOnce(undefined).mockResolvedValue({ epoch, sequence: 3, status: "idle" });
        const { notifyTaskCompleted } = renderChat(refresh);
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.resync", sessionId: "pis_1", epoch, sequence: 3, status: "idle", messages: [],
        } }) })));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
    });

    it("does not complete an idle boundary superseded by buffered busy content", async () => {
        const pending = deferred<{ epoch: string; sequence: number; status: "idle" }>();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const { notifyTaskCompleted } = renderChat(() => pending.promise);
        await act(async () => {
            sources[0].dispatchEvent(new MessageEvent("connected"));
            sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
                type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 2, status: "busy", messages: [],
            } }) }));
        });
        await act(() => pending.resolve({ epoch, sequence: 1, status: "idle" }));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
    });

    it("does not loop on buffered frames from an epoch superseded by fresh history", async () => {
        vi.useFakeTimers();
        const pending = deferred<{ epoch: string; sequence: number }>();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const refresh = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ epoch: "qrstuvwxyzabcdef", sequence: 1 });
        const { setEventState } = renderChat(refresh);
        await act(async () => {
            sources[0].dispatchEvent(new MessageEvent("connected"));
            sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
                type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 2, status: "busy", messages: [],
            } }) }));
        });
        await act(() => pending.resolve({ epoch: "qrstuvwxyzabcdef", sequence: 1 }));
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(setEventState).toHaveBeenLastCalledWith("live");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(refresh).toHaveBeenCalledTimes(2);
    });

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
      refreshSnapshot: vi.fn().mockResolvedValueOnce({ epoch, sequence: 1 }).mockResolvedValue({ epoch, sequence: 2, status: "idle" }),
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
    await waitFor(() => expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1"));
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:pi-project:proj_1"]).toEqual({ pis_1: "idle" });
  });

  it("does not complete a task from idle frames predating prompt acceptance", async () => {
    useWebStore.setState({ currentUserId: "user-a" });
    const token = beginPiPromptSubmission("user-a", "dev_1", "pis_1");
    const notifyTaskCompleted = vi.fn();
    const setSessionStatus = vi.fn();
    renderHook(() => usePiRealtimeEventStream({
      auth: "authenticated",
      backendKind: "pi",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_1",
      selectedDeviceIdRef: { current: "dev_1" },
      selectedSessionIdRef: { current: "pis_1" },
      activeProjectPathRef: { current: "pi-project:proj_1" },
      setEventState: vi.fn(),
      setSessionStatus,
      refreshSnapshot: vi.fn().mockResolvedValue({ epoch, sequence: 1 }),
      scrollMessagesToEndIfNearBottom: vi.fn(),
      notifyTaskCompleted,
    }));

    await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 2, status: "idle", messages: [],
    } }) }));
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    expect(setSessionStatus).toHaveBeenLastCalledWith("busy");
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:pi-project:proj_1"]).toEqual({ pis_1: "busy" });
    acceptPiPromptSubmission("user-a", "dev_1", "pis_1", token);
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 3, status: "idle", messages: [],
    } }) }));
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 4, status: "busy", messages: [],
    } }) }));
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.replaced", sessionId: "pis_1", epoch, sequence: 5, status: "idle", messages: [],
    } }) }));
    expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
  });
});
