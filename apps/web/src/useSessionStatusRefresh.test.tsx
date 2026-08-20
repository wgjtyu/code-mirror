import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { opencode } from "./api";
import { useSessionStatusRefresh } from "./useSessionStatusRefresh";

vi.mock("./api", async () => {
  const actual = await vi.importActual<typeof import("./api")>("./api");
  return { ...actual, opencode: vi.fn() };
});

const mockedOpencode = vi.mocked(opencode);

function setup(pending = ["pending-a", "pending-b"], pendingSessions: Record<string, { projectPath?: string; deviceId?: string }> = {
  "pending-a": { projectPath: "/project/a" },
  "pending-b": { projectPath: "/project/b" },
}, selectedSessionId = "selected") {
  const selectedDeviceIdRef = { current: "device" };
  const selectedSessionIdRef = { current: selectedSessionId };
  const activeDirectoryRef = { current: "/project/a" };
  const notifyTaskCompleted = vi.fn();
  const setSessionStatusDetail = vi.fn();
  const sessionActivityVersionRef = { current: new Map<string, number>() };
  const result = renderHook(() => useSessionStatusRefresh({
    selectedDeviceIdRef,
    selectedSessionIdRef,
    activeDirectoryRef,
    selectedSession: undefined,
    projectPathInput: "/project/a",
    pendingTaskSessionIds: pending,
    pendingTaskSessions: pendingSessions,
    sessionActivityVersionRef,
    setSessionStatusDetail,
    hasPendingInteractionForSession: () => false,
    notifyTaskCompleted,
  }));
  return { notifyTaskCompleted, result, sessionActivityVersionRef, setSessionStatusDetail };
}

describe("useSessionStatusRefresh pending semantics", () => {
  beforeEach(() => mockedOpencode.mockReset());

  it("requests only pending sessions and groups them by project", async () => {
    mockedOpencode.mockResolvedValue({});
    const { result } = setup();
    await act(async () => { await result.result.current.refreshPendingSessionStatuses("test"); });
    expect(mockedOpencode).toHaveBeenCalledTimes(2);
    expect(mockedOpencode.mock.calls.map(([, options]) => [options?.projectPath, options?.query])).toEqual(expect.arrayContaining([
      ["/project/a", "cmSessionIds=pending-a"],
      ["/project/b", "cmSessionIds=pending-b"],
    ]));
    expect(mockedOpencode.mock.calls.flatMap(([, options]) => options?.query || "")).not.toContain("selected");
  });

  it("filters pending status requests to the selected device", async () => {
    mockedOpencode.mockResolvedValue({});
    const { result } = setup(["pending-a", "pending-b"], {
      "pending-a": { projectPath: "/project/a", deviceId: "other" },
      "pending-b": { projectPath: "/project/b" },
    });
    await act(async () => { await result.result.current.refreshPendingSessionStatuses("test"); });
    expect(mockedOpencode).toHaveBeenCalledTimes(1);
    expect(mockedOpencode.mock.calls[0]?.[1]?.query).toBe("cmSessionIds=pending-b");
  });

  it("does not apply a selected response after its activity version changes", async () => {
    mockedOpencode.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({}), 0)));
    const { notifyTaskCompleted, result, sessionActivityVersionRef, setSessionStatusDetail } = setup([], {});
    const request = result.result.current.refreshSelectedSessionStatus("event-open");
    sessionActivityVersionRef.current.set("selected", 1);
    await act(async () => { await request; });
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    expect(setSessionStatusDetail).not.toHaveBeenCalled();
  });

  it("does not request OpenCode status for Pi sessions", async () => {
    const { result } = setup([], {}, "pis_selected");
    await act(async () => { await result.result.current.refreshSelectedSessionStatus("selected-session"); });
    expect(mockedOpencode).not.toHaveBeenCalled();
  });

  it("cleans up pending sessions missing from a successful response", async () => {
    mockedOpencode.mockResolvedValue({});
    const { notifyTaskCompleted, setSessionStatusDetail, result } = setup(["pending-a"], { "pending-a": { projectPath: "/project/a" } });
    await act(async () => { await result.result.current.refreshPendingSessionStatuses("test"); });
    expect(notifyTaskCompleted).toHaveBeenCalledWith("pending-a");
    expect(setSessionStatusDetail).not.toHaveBeenCalled();
  });

  it("sets selected missing pending session to idle", async () => {
    mockedOpencode.mockResolvedValue({});
    const { result, setSessionStatusDetail } = setup(["selected"], { selected: { projectPath: "/project/a" } });
    await act(async () => { await result.result.current.refreshPendingSessionStatuses("test"); });
    expect(setSessionStatusDetail).toHaveBeenCalledWith({ type: "idle" });
  });

  it("skips applying a response when the session request is stale", async () => {
    mockedOpencode.mockResolvedValue({});
    const { notifyTaskCompleted, setSessionStatusDetail, result } = setup(["pending-a"], { "pending-a": { projectPath: "/project/a" } });
    await act(async () => {
      await result.result.current.refreshPendingSessionStatuses("test", undefined, () => false);
    });
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
    expect(setSessionStatusDetail).not.toHaveBeenCalled();
  });

  it("keeps busy pending sessions and does not complete them", async () => {
    mockedOpencode.mockResolvedValue({ "pending-a": { type: "busy" } });
    const { notifyTaskCompleted, result } = setup(["pending-a"], { "pending-a": { projectPath: "/project/a" } });
    await act(async () => { await result.result.current.refreshPendingSessionStatuses("test"); });
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
  });

  it("does not complete sessions when status response is invalid", async () => {
    mockedOpencode.mockResolvedValue(undefined as never);
    const { notifyTaskCompleted, result } = setup(["pending-a"], { "pending-a": { projectPath: "/project/a" } });
    await act(async () => { await result.result.current.refreshPendingSessionStatuses("test"); });
    expect(notifyTaskCompleted).not.toHaveBeenCalled();
  });
});
