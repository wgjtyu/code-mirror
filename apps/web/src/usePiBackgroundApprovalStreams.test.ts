import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPiApprovals, listPiChatHistory, RequestError } from "./api";
import { usePiBackgroundApprovalStreams } from "./usePiBackgroundApprovalStreams";
import { acceptPiPromptSubmission, beginPiPromptSubmission, settlePiPromptSubmission } from "./piPromptTracking";
import { useWebStore } from "./store";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, listPiApprovals: vi.fn(), listPiChatHistory: vi.fn() };
});

const epoch = "abcdefghijklmnop";
const approval = {
  id: "pia_background",
  sessionId: "pis_background",
  tool: "bash" as const,
  command: "npm test",
  createdAt: "2026-08-21T09:00:00Z",
  expiresAt: "2026-08-21T09:05:00Z",
};

describe("usePiBackgroundApprovalStreams", () => {
  const sources: TestEventSource[] = [];

  class TestEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    onerror: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onopen: ((event: Event) => void) | null = null;
    readyState = TestEventSource.OPEN;
    withCredentials = true;
    readonly close = vi.fn();

    constructor(readonly url: string | URL) {
      super();
      sources.push(this);
    }
  }

  beforeEach(() => {
    cleanup();
    sources.length = 0;
    useWebStore.getState().resetWorkspaceState();
    useWebStore.getState().addPendingTaskSession("pis_background", { deviceId: "dev_1", projectPath: "/workspace/app" });
    vi.mocked(listPiApprovals).mockReset();
    vi.mocked(listPiChatHistory).mockReset().mockResolvedValue({ messages: [], cursor: { epoch, sequence: 1 }, status: "busy" });
    vi.stubGlobal("EventSource", TestEventSource);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("discovers approvals after navigation and closes after the task becomes idle", async () => {
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [approval], cursor: { epoch, sequence: 1 } });
    const discovered = vi.fn();
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_selected",
      notifyTaskCompleted,
      onApprovalDiscovered: discovered,
    }));

    expect(sources).toHaveLength(1);
    expect(String(sources[0].url)).toContain("sessionId=pis_background");
    sources[0].dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals.map((item) => item.id)).toEqual(["pia_background"]));
    expect(discovered).toHaveBeenCalledWith(expect.objectContaining({ id: "pia_background", projectPath: "/workspace/app" }));

    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync",
      sessionId: "pis_background",
      epoch,
      sequence: 2,
      status: "idle",
      messages: [],
    } }) }));
    await waitFor(() => expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("pis_background"));
    expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_background");
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
    await waitFor(() => expect(sources[0].close).toHaveBeenCalled());
  });

  it("keeps approval-only sessions subscribed and clears unsupported stale details", async () => {
    useWebStore.getState().removePendingTaskSession("pis_background");
    useWebStore.getState().replacePendingPiApprovals("dev_1", "pis_background", [{
      ...approval,
      deviceId: "dev_1",
      projectPath: "/workspace/app",
    }]);
    vi.mocked(listPiApprovals).mockRejectedValue(new RequestError("unsupported", 501, "approval_operation_unsupported"));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_selected",
      notifyTaskCompleted: vi.fn(),
    }));

    expect(sources).toHaveLength(1);
    sources[0].dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toEqual([]));
  });

  it("does not restore an approval snapshot after the task retires", async () => {
    let resolveSnapshot!: (value: Awaited<ReturnType<typeof listPiApprovals>>) => void;
    vi.mocked(listPiApprovals).mockReturnValue(new Promise((resolve) => { resolveSnapshot = resolve; }));
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_selected",
      notifyTaskCompleted,
    }));

    sources[0].dispatchEvent(new MessageEvent("connected"));
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync",
      sessionId: "pis_background",
      epoch,
      sequence: 2,
      status: "idle",
      messages: [],
    } }) }));
    await act(() => resolveSnapshot({ approvals: [approval], cursor: { epoch, sequence: 1 } }));
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
  });

  it("keeps pending Pi tasks subscribed after switching devices", () => {
    useWebStore.getState().addPendingTaskSession("pis_background", { deviceId: "dev_old", projectPath: "/workspace/app" });
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_current",
      selectedSessionId: "ses_current",
      notifyTaskCompleted: vi.fn(),
    }));

    expect(sources).toHaveLength(1);
    expect(String(sources[0].url)).toContain("/devices/dev_old/");
    expect(String(sources[0].url)).toContain("sessionId=pis_background");
  });

  it("reconciles a missed idle event from history after reconnect", async () => {
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
    vi.mocked(listPiChatHistory).mockResolvedValue({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" });
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    expect(useWebStore.getState().pendingTaskSessions.pis_background?.deviceId).toBe("dev_1");
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_selected",
      notifyTaskCompleted,
    }));

    await waitFor(() => expect(sources).toHaveLength(1));
    sources[0].dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_background"));
    expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("pis_background");
  });

  it("completes from equal-cursor idle history after subscribers disconnect", async () => {
    useWebStore.setState({ currentUserId: "user-a" });
    useWebStore.getState().addPendingTaskSession("pis_equal_cursor", { deviceId: "dev_1", projectPath: "/workspace/app" });
    const token = beginPiPromptSubmission("user-a", "dev_1", "pis_equal_cursor");
    acceptPiPromptSubmission("user-a", "dev_1", "pis_equal_cursor", token);
    settlePiPromptSubmission("user-a", "dev_1", "pis_equal_cursor", token, { epoch, sequence: 2 });
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
    vi.mocked(listPiChatHistory).mockResolvedValue({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" });
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_current",
      selectedSessionId: "pis_selected",
      notifyTaskCompleted,
    }));

    await waitFor(() => expect(sources.some((source) => String(source.url).includes("sessionId=pis_equal_cursor"))).toBe(true));
    sources.find((source) => String(source.url).includes("sessionId=pis_equal_cursor"))?.dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_equal_cursor"));
  });

  it("accepts authoritative idle after another path settles the captured token", async () => {
    useWebStore.setState({ currentUserId: "user-a" });
    useWebStore.getState().addPendingTaskSession("pis_settlement_race", { deviceId: "dev_1", projectPath: "/workspace/app" });
    const token = beginPiPromptSubmission("user-a", "dev_1", "pis_settlement_race");
    acceptPiPromptSubmission("user-a", "dev_1", "pis_settlement_race", token);
    let resolveHistory!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
    vi.mocked(listPiChatHistory).mockReturnValue(new Promise((resolve) => { resolveHistory = resolve; }));
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_current",
      selectedSessionId: "pis_selected",
      notifyTaskCompleted,
    }));

    await waitFor(() => expect(sources.some((source) => String(source.url).includes("sessionId=pis_settlement_race"))).toBe(true));
    sources.find((source) => String(source.url).includes("sessionId=pis_settlement_race"))?.dispatchEvent(new MessageEvent("connected"));
    settlePiPromptSubmission("user-a", "dev_1", "pis_settlement_race", token, { epoch, sequence: 1 });
    await act(() => resolveHistory({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" }));
    await waitFor(() => expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_settlement_race"));
  });

  it("ignores snapshots from the previous authenticated user", async () => {
    useWebStore.setState({ currentUserId: "user-a" });
    let resolveSnapshot!: (value: Awaited<ReturnType<typeof listPiApprovals>>) => void;
    vi.mocked(listPiApprovals).mockReturnValue(new Promise((resolve) => { resolveSnapshot = resolve; }));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_selected",
      notifyTaskCompleted: vi.fn(),
    }));
    sources[0].dispatchEvent(new MessageEvent("connected"));

    act(() => useWebStore.setState({ currentUserId: "user-b", pendingPiApprovals: [] }));
    await act(() => resolveSnapshot({ approvals: [approval], cursor: { epoch, sequence: 1 } }));
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
  });

});
