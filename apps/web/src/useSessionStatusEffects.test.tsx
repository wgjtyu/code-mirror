import { act, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSessionStatusEffects } from "./useSessionStatusEffects";

function visibility(value: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("useSessionStatusEffects quiet refresh", () => {
  afterEach(() => {
    vi.useRealTimers();
    visibility("visible");
  });

  function setup(ids: string[], refresh = vi.fn(() => Promise.resolve()), taskOverrides: Record<string, { deviceId?: string }> = {}) {
    const activityRef = { current: (_id: string) => undefined };
    const sessionActivityVersionRef = { current: new Map<string, number>() };
    const refreshSelectedSessionStatus = vi.fn(() => Promise.resolve());
    const result = renderHook(({ pending }) => useSessionStatusEffects({
      auth: "authenticated",
      pendingTaskSessionIds: pending,
      pendingTaskSessions: Object.fromEntries(pending.map(id => [id, taskOverrides[id] || {}])),
      refreshPendingSessionStatuses: refresh,
      refreshSelectedSessionStatus,
      selectedDeviceId: "device",
      selectedSessionId: "selected",
      markPendingSessionActivityRef: activityRef,
      sessionActivityVersionRef,
    }), { initialProps: { pending: ids } });
    return { activityRef, refresh, refreshSelectedSessionStatus, result };
  }

  it("waits 60 seconds, refreshes only pending, and does not add selected", async () => {
    vi.useFakeTimers();
    const { refresh } = setup(["pending"]);
    await act(async () => { vi.advanceTimersByTime(59_999); });
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(refresh).toHaveBeenCalledWith("quiet-timeout", ["pending"], expect.any(Function));
  });

  it("only schedules pending sessions for the selected device, keeping legacy tasks", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(() => Promise.resolve());
    setup(["other", "legacy", "current"], refresh, { other: { deviceId: "other-device" }, current: { deviceId: "device" } });
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(refresh).toHaveBeenCalledWith("quiet-timeout", ["legacy", "current"], expect.any(Function));
  });

  it("initializes pending versions before the selected-session refresh", () => {
    const { refreshSelectedSessionStatus } = setup(["selected"]);
    expect(refreshSelectedSessionStatus).toHaveBeenCalledWith("selected-session");
  });

  it("reschedules activity per session and does not couple A to B", async () => {
    vi.useFakeTimers();
    const { activityRef, refresh } = setup(["a", "b"]);
    await act(async () => { vi.advanceTimersByTime(50_000); });
    act(() => activityRef.current("a"));
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(refresh).toHaveBeenCalledWith("quiet-timeout", ["b"], expect.any(Function));
    await act(async () => { vi.advanceTimersByTime(49_999); });
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(refresh).toHaveBeenCalledWith("quiet-timeout", ["a"], expect.any(Function));
  });

  it("does not schedule hidden timers and checks immediately after visible", async () => {
    vi.useFakeTimers();
    visibility("hidden");
    const { refresh } = setup(["pending"]);
    await act(async () => { vi.advanceTimersByTime(120_000); });
    expect(refresh).not.toHaveBeenCalled();
    visibility("visible");
    await act(async () => { await Promise.resolve(); });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not overlap and starts the next quiet period after resolve", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    const refresh = vi.fn(() => new Promise<void>(r => { resolve = r; }));
    const { refresh: request } = setup(["pending"], refresh);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await act(async () => { vi.advanceTimersByTime(120_000); });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => { resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(59_999); });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("stops tracking removed pending sessions", async () => {
    vi.useFakeTimers();
    const { refresh, result } = setup(["pending"]);
    result.rerender({ pending: [] });
    await act(async () => { vi.advanceTimersByTime(120_000); });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("clears in-flight state when pending sessions change during a request", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    const refresh = vi.fn(() => new Promise<void>(r => { resolve = r; }));
    const { result, refresh: request } = setup(["a"], refresh);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    result.rerender({ pending: ["a", "b"] });
    await act(async () => { resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("quiet-timeout", ["a", "b"], expect.any(Function));
  });

  it("invalidates an old response after activity during the request", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    const refresh = vi.fn(() => new Promise<void>(r => { resolve = r; }));
    const { activityRef } = setup(["a"], refresh);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    act(() => activityRef.current("a"));
    await act(async () => { resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(59_999); });
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps the activity handler installed in StrictMode", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(() => Promise.resolve());
    const activityRef = { current: (_id: string) => undefined };
    const sessionActivityVersionRef = { current: new Map<string, number>() };
    renderHook(() => useSessionStatusEffects({
      auth: "authenticated",
      pendingTaskSessionIds: ["a"],
      pendingTaskSessions: { a: {} },
      refreshPendingSessionStatuses: refresh,
      refreshSelectedSessionStatus: vi.fn(() => Promise.resolve()),
      selectedDeviceId: "device",
      selectedSessionId: "selected",
      markPendingSessionActivityRef: activityRef,
      sessionActivityVersionRef,
    }), { wrapper: StrictMode });
    await act(async () => { vi.advanceTimersByTime(50_000); });
    act(() => activityRef.current("a"));
    await act(async () => { vi.advanceTimersByTime(59_999); });
    expect(refresh).toHaveBeenCalledTimes(0);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
