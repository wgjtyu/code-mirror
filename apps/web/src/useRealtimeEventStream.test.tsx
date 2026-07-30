import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subAgentMessageListenerKey } from "./messageRendering";
import { parseOpencodeEvent } from "./opencodeEventParser";
import { OpencodeEvent } from "./useOpencodeEvents";
import { createSerializedFrameQueue, useRealtimeEventStream } from "./useRealtimeEventStream";

vi.mock("./opencodeEventParser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./opencodeEventParser")>();
  return { ...actual, parseOpencodeEvent: vi.fn(actual.parseOpencodeEvent) };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function setupHook(options: { webSocket?: boolean } = {}) {
  const eventSources: CapturingEventSource[] = [];
  class CapturingEventSource extends EventTarget {
    onopen: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    readyState = 1;

    constructor(readonly url: string | URL) {
      super();
      eventSources.push(this);
    }

    close() {
      this.readyState = 2;
    }
  }
  vi.stubGlobal("EventSource", CapturingEventSource);

  const webSockets: CapturingWebSocket[] = [];
  class CapturingWebSocket extends EventTarget {
    binaryType: BinaryType = "blob";
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    closed = false;

    constructor(readonly url: string | URL) {
      super();
      webSockets.push(this);
    }

    close() {
      this.closed = true;
    }
  }
  if (options.webSocket) {
    vi.stubEnv("MODE", "production");
    vi.stubGlobal("DecompressionStream", class {});
    vi.stubGlobal("WebSocket", CapturingWebSocket);
  }

  const applyOpencodeEvent = vi.fn();
  const selectedDeviceIdRef = { current: "device-old" };
  const activeDirectoryRef = { current: "" };
  const refreshActiveProjectSessions = vi.fn(() => Promise.resolve());
  const refreshSessionPreferences = vi.fn(() => Promise.resolve());
  const subAgentMessageListeners = new Map<string, Set<(event: OpencodeEvent) => void>>();
  const result = renderHook(() => useRealtimeEventStream({
    auth: "authenticated",
    selectedDeviceId: "device-old",
    selectedDeviceIdRef,
    selectedSessionIdRef: { current: "" },
    activeDirectoryRef,
    sseAuthCheckInFlightRef: { current: false },
    subAgentMessageListenersRef: { current: subAgentMessageListeners },
    setEventState: vi.fn(),
    applyOpencodeEvent,
    scheduleIdleMessageRefresh: vi.fn(),
    scrollMessagesToEndIfNearBottom: vi.fn(),
    notifyTaskCompleted: vi.fn(),
    refreshSelectedSessionStatus: vi.fn(() => Promise.resolve()),
    markPendingSessionActivity: vi.fn(),
    refreshPendingPermissions: vi.fn(() => Promise.resolve(false)),
    refreshPendingQuestions: vi.fn(() => Promise.resolve(false)),
    refreshDevices: vi.fn(() => Promise.resolve()),
    refreshProjects: vi.fn(() => Promise.resolve()),
    refreshActiveProjectSessions,
    refreshSessionPreferences,
    refreshProjectResources: vi.fn(() => Promise.resolve()),
    refreshSessionResources: vi.fn(() => Promise.resolve()),
    refreshMyShares: vi.fn(() => Promise.resolve()),
    navigateHome: vi.fn(),
  }));

  return { activeDirectoryRef, applyOpencodeEvent, eventSources, refreshActiveProjectSessions, refreshSessionPreferences, result, selectedDeviceIdRef, subAgentMessageListeners, webSockets };
}

afterEach(() => {
  vi.mocked(parseOpencodeEvent).mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("createSerializedFrameQueue", () => {
  it("applies a deferred first WebSocket decode before an immediately resolved second frame", async () => {
    const first = deferred<number>();
    const applied: number[] = [];
    const decodeSecond = vi.fn(() => Promise.resolve(2));
    const enqueue = createSerializedFrameQueue<number>(() => false, (value) => {
      applied.push(value);
    }, vi.fn());

    enqueue(() => first.promise);
    enqueue(decodeSecond);
    await Promise.resolve();

    expect(decodeSecond).not.toHaveBeenCalled();
    first.resolve(1);
    await waitFor(() => expect(applied).toEqual([1, 2]));
  });

  it("logs a rejected frame and continues with the next frame", async () => {
    const onError = vi.fn();
    const applied: number[] = [];
    const enqueue = createSerializedFrameQueue<number>(() => false, (value) => {
      applied.push(value);
    }, onError);

    enqueue(() => Promise.reject(new Error("decode failed")));
    enqueue(() => Promise.resolve(2));

    await waitFor(() => expect(applied).toEqual([2]));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "decode failed" }));
  });
});

describe("useRealtimeEventStream frame queue", () => {
  it("refreshes matching preference changes once and ignores stale or unrelated events", async () => {
    const { eventSources, refreshSessionPreferences, result } = setupHook();
    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({
      event: "session_preferences_changed",
      projectId: "proj_current",
      body: { type: "session_preferences_changed", deviceId: "device-old", projectId: "proj_current", revision: 2 },
    }) }));
    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({
      event: "session_preferences_changed",
      projectId: "proj_current",
      body: { type: "session_preferences_changed", deviceId: "device-new", projectId: "proj_current", revision: 3 },
    }) }));

    await waitFor(() => expect(refreshSessionPreferences).toHaveBeenCalledWith("device-old", "proj_current", 2));
    expect(refreshSessionPreferences).toHaveBeenCalledTimes(1);
    result.unmount();
  });
  it("skips the first open and coalesces repeated exact-directory refreshes while a reopen refresh is pending", async () => {
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result } = setupHook();
    const source = eventSources[0];
    const pendingRefresh = deferred<void>();
    refreshActiveProjectSessions.mockReturnValue(pendingRefresh.promise);
    activeDirectoryRef.current = "/workspace/code-mirror";

    act(() => source.onopen?.(new Event("open")));
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();

    act(() => {
      source.onopen?.(new Event("open"));
      source.onopen?.(new Event("open"));
    });

    await waitFor(() => expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1));
    expect(refreshActiveProjectSessions).toHaveBeenNthCalledWith(1, "device-old", "/workspace/code-mirror");

    await act(async () => pendingRefresh.resolve());
    act(() => source.onopen?.(new Event("open")));
    await waitFor(() => expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(2));
    expect(refreshActiveProjectSessions).toHaveBeenNthCalledWith(2, "device-old", "/workspace/code-mirror");
    result.unmount();
  });

  it("contains a rejected reopen refresh and allows a later reopen to retry", async () => {
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result } = setupHook();
    activeDirectoryRef.current = "/workspace/code-mirror";
    refreshActiveProjectSessions.mockRejectedValueOnce(new Error("offline"));
    const source = eventSources[0];

    act(() => source.onopen?.(new Event("open")));
    act(() => source.onopen?.(new Event("open")));
    await waitFor(() => expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1));

    act(() => source.onopen?.(new Event("open")));
    await waitFor(() => expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(2));
    result.unmount();
  });

  it("retires the WebSocket after decode fallback and ignores a later old-socket frame", async () => {
    vi.mocked(parseOpencodeEvent).mockImplementation((data) => Promise.resolve({ type: data, sessionID: "session-1" }));
    const { applyOpencodeEvent, eventSources, result, webSockets } = setupHook({ webSocket: true });
    expect(webSockets).toHaveLength(1);
    expect(eventSources).toHaveLength(0);
    const socket = webSockets[0];
    const oldSocketMessage = socket.onmessage;

    act(() => socket.onmessage?.(new MessageEvent("message", { data: new ArrayBuffer(1) })));

    await waitFor(() => expect(eventSources).toHaveLength(1));

    expect(socket.closed).toBe(true);
    expect(socket.onmessage).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();

    act(() => {
      oldSocketMessage?.(new MessageEvent("message", { data: "old-ws" }));
      eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: "active-sse" }));
    });

    await waitFor(() => expect(applyOpencodeEvent).toHaveBeenCalledTimes(1));
    expect(applyOpencodeEvent.mock.calls.map(([event]) => event.type)).toEqual(["active-sse"]);
    expect(eventSources).toHaveLength(1);
    result.unmount();
  });

  it("serializes SSE parsing and keeps the effect-captured source device", async () => {
    const first = deferred<OpencodeEvent | null>();
    vi.mocked(parseOpencodeEvent).mockImplementation((data) => data === "frame-1"
      ? first.promise
      : Promise.resolve({ type: "frame-2", sessionID: "session-2" }));
    const { applyOpencodeEvent, eventSources, result, selectedDeviceIdRef, subAgentMessageListeners } = setupHook();
    const oldDeviceListener = vi.fn();
    const newDeviceListener = vi.fn();
    subAgentMessageListeners.set(subAgentMessageListenerKey("device-old", "session-1"), new Set([oldDeviceListener]));
    subAgentMessageListeners.set(subAgentMessageListenerKey("device-new", "session-1"), new Set([newDeviceListener]));

    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: "frame-1" }));
    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: "frame-2" }));
    await waitFor(() => expect(parseOpencodeEvent).toHaveBeenCalledTimes(1));
    selectedDeviceIdRef.current = "device-new";

    first.resolve({ type: "frame-1", sessionID: "session-1" });
    await waitFor(() => expect(applyOpencodeEvent).toHaveBeenCalledTimes(2));

    expect(applyOpencodeEvent.mock.calls.map(([event]) => [event.type, event.deviceId])).toEqual([
      ["frame-1", "device-old"],
      ["frame-2", "device-old"],
    ]);
    expect(oldDeviceListener).toHaveBeenCalledTimes(1);
    expect(newDeviceListener).not.toHaveBeenCalled();
    result.unmount();
  });

  it("does not apply a deferred frame after cleanup", async () => {
    const first = deferred<OpencodeEvent | null>();
    vi.mocked(parseOpencodeEvent).mockReturnValue(first.promise);
    const { applyOpencodeEvent, eventSources, result } = setupHook();

    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: "frame-1" }));
    await waitFor(() => expect(parseOpencodeEvent).toHaveBeenCalledTimes(1));
    result.unmount();

    await act(async () => first.resolve({ type: "frame-1", sessionID: "session-1" }));
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
  });
});
