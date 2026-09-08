import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeOpencodeWSMessage } from "./appHelpers";
import { closeDirectTransport, subscribeDirectEventStream } from "./directTransport";
import { subAgentMessageListenerKey } from "./messageRendering";
import { parseOpencodeEvent } from "./opencodeEventParser";
import { OpencodeEvent } from "./useOpencodeEvents";
import { useWebStore } from "./store";
import { createSerializedFrameQueue, useRealtimeEventStream } from "./useRealtimeEventStream";

vi.mock("./opencodeEventParser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./opencodeEventParser")>();
  return { ...actual, parseOpencodeEvent: vi.fn(actual.parseOpencodeEvent) };
});
vi.mock("./appHelpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./appHelpers")>();
  return { ...actual, decodeOpencodeWSMessage: vi.fn(actual.decodeOpencodeWSMessage) };
});
vi.mock("./directTransport", () => ({ closeDirectTransport: vi.fn(), subscribeDirectEventStream: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

const snapshotBoundary = { epoch: "abcdefghijklmnop", sequence: 3 };

function connectRelay(source: EventTarget) {
  source.dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({ event: "connected", body: { deviceId: "device-old" } }) }));
}

function setupHook(options: { backendKind?: "opencode" | "pi" | "hybrid"; selectedSessionId?: string; webSocket?: boolean; snapshot?: ReturnType<typeof deferred<typeof snapshotBoundary>> } = {}) {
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
  vi.stubGlobal("WebSocket", CapturingWebSocket);
  if (options.webSocket) {
    vi.stubEnv("MODE", "production");
    vi.stubGlobal("DecompressionStream", class {});
  }

  const applyOpencodeEvent = vi.fn();
  const selectedDeviceIdRef = { current: "device-old" };
  const selectedSessionIdRef = { current: options.selectedSessionId ?? "" };
  const activeDirectoryRef = { current: "" };
  const refreshActiveProjectSessions = vi.fn(() => Promise.resolve());
  const refreshSessionPreferences = vi.fn(() => Promise.resolve());
  const refreshSelectedSessionSnapshot = vi.fn(() => options.snapshot?.promise ?? Promise.resolve(snapshotBoundary));
  const subAgentMessageListeners = new Map<string, Set<(event: OpencodeEvent) => void>>();
  const setEventState = vi.fn();
  const setSessionStatus = vi.fn();
  const result = renderHook(() => useRealtimeEventStream({
    auth: "authenticated",
    backendKind: options.backendKind,
    selectedDeviceId: "device-old",
    selectedSessionId: options.selectedSessionId ?? "",
    selectedDeviceIdRef,
    selectedSessionIdRef,
    activeDirectoryRef,
    sseAuthCheckInFlightRef: { current: false },
    subAgentMessageListenersRef: { current: subAgentMessageListeners },
    setEventState,
    setSessionStatus,
    applyOpencodeEvent,
    scheduleIdleMessageRefresh: vi.fn(),
    scrollMessagesToEndIfNearBottom: vi.fn(),
    notifyTaskCompleted: vi.fn(),
    refreshSelectedSessionStatus: vi.fn(() => Promise.resolve()),
    refreshSelectedSessionSnapshot,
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
    purgeSessionData: vi.fn(() => Promise.resolve()),
    onSessionsDeleted: vi.fn(),
    navigateHome: vi.fn(),
  }));

  return { activeDirectoryRef, applyOpencodeEvent, eventSources, refreshActiveProjectSessions, refreshSelectedSessionSnapshot, refreshSessionPreferences, result, selectedDeviceIdRef, setEventState, setSessionStatus, subAgentMessageListeners, webSockets };
}

afterEach(() => {
  vi.mocked(parseOpencodeEvent).mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, { onUnavailable }) => {
    onUnavailable();
    return vi.fn();
  });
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
  it("closes stale direct transport, starts relay, and ignores its queued frame", async () => {
    vi.useFakeTimers();
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    const frame = deferred<OpencodeEvent | null>();
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => {
      direct = options;
      return vi.fn();
    });
    vi.mocked(parseOpencodeEvent).mockReturnValue(frame.promise);
    const { applyOpencodeEvent, eventSources, result, webSockets } = setupHook();
    direct.onUnavailable();
    direct.onOpen();
    webSockets[0].onopen?.(new Event("open"));
    await act(async () => { await Promise.resolve(); });
    direct.onEvent(JSON.stringify({ event: "message", epoch: "abcdefghijklmnop", sequence: 1, body: { type: "stale-direct" } }));
    await act(async () => { await Promise.resolve(); });
    // Candidate frames are held until the snapshot establishes their cursor.
    expect(parseOpencodeEvent).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(60_000));
    expect(closeDirectTransport).toHaveBeenCalledWith("device-old");
    expect(eventSources).toHaveLength(2);

    await act(async () => frame.resolve({ type: "stale-direct" }));
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
    result.unmount();
  });

  it("starts relay immediately while the direct snapshot is blocked and keeps it until activation", async () => {
    vi.useFakeTimers();
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => {
      direct = options;
      return vi.fn();
    });
    const snapshot = deferred<typeof snapshotBoundary>();
    const { eventSources, refreshSelectedSessionSnapshot, result, webSockets } = setupHook({ webSocket: true, snapshot });
    const relay = webSockets[0];
    direct.onOpen();
    const control = webSockets[1];
    control.onopen?.(new Event("open"));
    await act(async () => { await Promise.resolve(); });
    expect(refreshSelectedSessionSnapshot).toHaveBeenCalled();
    expect(relay.closed).toBe(false);
    await act(async () => snapshot.resolve(snapshotBoundary));
    expect(relay.closed).toBe(true);
    expect(eventSources).toHaveLength(0);
    result.unmount();
  });

  it("deduplicates an overlap event and flushes a direct-only buffered event after the snapshot", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    const snapshot = deferred<typeof snapshotBoundary>();
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    vi.mocked(parseOpencodeEvent).mockImplementation((data) => Promise.resolve({ type: JSON.parse(data).body.type }));
    const { applyOpencodeEvent, eventSources, result, webSockets } = setupHook({ snapshot });
    direct.onOpen();
    webSockets[0].onopen?.(new Event("open"));
    const overlap = JSON.stringify({ event: "message", epoch: "abcdefghijklmnop", sequence: 4, body: { type: "overlap" } });
    const directOnly = JSON.stringify({ event: "message", epoch: "abcdefghijklmnop", sequence: 5, body: { type: "direct-only" } });
    direct.onEvent(overlap);
    direct.onEvent(directOnly);
    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: overlap }));
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
    await act(async () => snapshot.resolve(snapshotBoundary));
    await waitFor(() => expect(applyOpencodeEvent.mock.calls.map(([event]) => event.type)).toEqual(["overlap", "direct-only"]));
    result.unmount();
  });

	it("snapshot-reconciles a forward sequence gap instead of applying its delta", async () => {
		const { applyOpencodeEvent, eventSources, refreshSelectedSessionSnapshot, result } = setupHook();
		connectRelay(eventSources[0]);
		await act(async () => { await Promise.resolve(); });
		eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({ event: "message", epoch: "abcdefghijklmnop", sequence: 5, body: { type: "message.part.updated", properties: { delta: "late" } } }) }));
		await waitFor(() => expect(refreshSelectedSessionSnapshot).toHaveBeenCalledTimes(2));
		expect(applyOpencodeEvent).not.toHaveBeenCalled();
		result.unmount();
	});

  it("keeps relay active when the required direct snapshot rejects", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    const snapshot = deferred<typeof snapshotBoundary>();
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    const { eventSources, result, webSockets } = setupHook({ snapshot });
    direct.onOpen();
    webSockets[0].onopen?.(new Event("open"));
    await act(async () => snapshot.reject(new Error("snapshot failed")));
    await waitFor(() => expect(closeDirectTransport).toHaveBeenCalledWith("device-old"));
    expect(eventSources[0].readyState).toBe(1);
    result.unmount();
  });

  it("supersedes a pending direct snapshot when relay falls back to SSE", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    const directSnapshot = deferred<typeof snapshotBoundary>();
    const relaySnapshot = deferred<typeof snapshotBoundary>();
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    vi.mocked(parseOpencodeEvent).mockImplementation((data) => Promise.resolve({ type: JSON.parse(data).body.type }));
    const { applyOpencodeEvent, eventSources, refreshSelectedSessionSnapshot, result, webSockets } = setupHook({ webSocket: true });
    refreshSelectedSessionSnapshot.mockImplementationOnce(() => directSnapshot.promise).mockImplementationOnce(() => relaySnapshot.promise);
    const relay = webSockets[0];
    direct.onOpen();
    const control = webSockets[1];
    control.onopen?.(new Event("open"));
    const staleDirectFrame = JSON.stringify({ event: "message", epoch: "abcdefghijklmnop", sequence: 4, body: { type: "stale-direct" } });
    direct.onEvent(staleDirectFrame);

    relay.onclose?.(new CloseEvent("close"));
    expect(control.closed).toBe(true);
    expect(closeDirectTransport).toHaveBeenCalledWith("device-old");
    connectRelay(eventSources[0]);

    await act(async () => directSnapshot.resolve(snapshotBoundary));
    expect(eventSources[0].readyState).toBe(1);
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
    await act(async () => relaySnapshot.resolve(snapshotBoundary));
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
    result.unmount();
  });

  it("runs a newer relay snapshot after an older generation becomes stale", async () => {
    const firstSnapshot = deferred<typeof snapshotBoundary>();
    const secondSnapshot = deferred<typeof snapshotBoundary>();
    const { eventSources, refreshSelectedSessionSnapshot, result, setEventState, webSockets } = setupHook({ webSocket: true });
    refreshSelectedSessionSnapshot.mockImplementationOnce(() => firstSnapshot.promise).mockImplementationOnce(() => secondSnapshot.promise);
    const relay = webSockets[0];

    relay.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ event: "connected" }) }));
    await waitFor(() => expect(refreshSelectedSessionSnapshot).toHaveBeenCalledTimes(1));
    relay.onclose?.(new CloseEvent("close"));
    connectRelay(eventSources[0]);

    await act(async () => firstSnapshot.resolve(snapshotBoundary));
    await waitFor(() => expect(refreshSelectedSessionSnapshot).toHaveBeenCalledTimes(2));
    expect(setEventState).not.toHaveBeenCalledWith("live");
    await act(async () => secondSnapshot.resolve(snapshotBoundary));
    await waitFor(() => expect(setEventState).toHaveBeenCalledWith("live"));
    result.unmount();
  });

  it("accepted cloud control frames during pending relay handoff do not transition to live", async () => {
    const relaySnapshot = deferred<typeof snapshotBoundary>();
    const { refreshSelectedSessionSnapshot, result, setEventState, webSockets } = setupHook({ webSocket: true });
    refreshSelectedSessionSnapshot.mockImplementationOnce(() => relaySnapshot.promise);
    const relay = webSockets[0];
    relay.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ event: "connected" }) }));
    await waitFor(() => expect(refreshSelectedSessionSnapshot).toHaveBeenCalledTimes(1));

    useWebStore.setState({
      sessionRuntimeStatusByProjectKey: {
        "device-old:/workspace/a": { ses_1: "busy" },
      },
    });

    relay.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      event: "resource_grants_changed",
      cloudOrigin: true,
      body: { type: "resource_grants_changed", deviceId: "device-old", action: "share_grant" },
    }) }));
    relay.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      event: "session_preferences_changed",
      cloudOrigin: true,
      body: { type: "session_preferences_changed", deviceId: "device-old", projectId: "proj_a", revision: 2 },
    }) }));

    await act(async () => { await Promise.resolve(); });
    expect(setEventState).not.toHaveBeenCalledWith("live");
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toEqual({ ses_1: "busy" });

    await act(async () => relaySnapshot.resolve(snapshotBoundary));
    await waitFor(() => expect(setEventState).toHaveBeenCalledWith("live"));
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toBeUndefined();

    useWebStore.setState({
      sessionRuntimeStatusByProjectKey: {
        "device-old:/workspace/a": { ses_2: "idle" },
      },
    });
    relay.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      event: "resource_grants_changed",
      cloudOrigin: true,
      body: { type: "resource_grants_changed", deviceId: "device-old", action: "share_grant" },
    }) }));
    await act(async () => { await Promise.resolve(); });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toEqual({ ses_2: "idle" });
    result.unmount();
  });

  it("applies control preference frames only after direct activation", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    const { refreshSessionPreferences, result, webSockets } = setupHook({ webSocket: true });
    direct.onUnavailable();
    direct.onOpen();
    const control = webSockets[1];
    control.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      event: "session_preferences_changed",
      projectId: "project-1",
      body: { type: "session_preferences_changed", deviceId: "device-old", projectId: "project-1", revision: 3 },
    }) }));
    expect(refreshSessionPreferences).not.toHaveBeenCalled();
    control.onopen?.(new Event("open"));
    await waitFor(() => expect(webSockets[0].closed).toBe(true));
    control.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      event: "session_preferences_changed",
      projectId: "project-1",
      body: { type: "session_preferences_changed", deviceId: "device-old", projectId: "project-1", revision: 3 },
    }) }));
    result.unmount();
  });

  it("falls back to relay when the active control socket closes and ignores its stale generation", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    const { applyOpencodeEvent, result, webSockets } = setupHook({ webSocket: true });
    direct.onUnavailable();
    direct.onOpen();
    const control = webSockets[1];
    const staleMessage = control.onmessage;
    control.onopen?.(new Event("open"));
    await waitFor(() => expect(webSockets[0].closed).toBe(true));
    control.onclose?.(new CloseEvent("close"));
    expect(closeDirectTransport).toHaveBeenCalledWith("device-old");
    expect(webSockets).toHaveLength(3);
    staleMessage?.(new MessageEvent("message", { data: JSON.stringify({ event: "stale", body: { type: "stale" } }) }));
    await act(async () => { await Promise.resolve(); });
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
    result.unmount();
  });

  it("starts relay on direct failure and refreshes state after direct reconnect", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result, webSockets } = setupHook();
    activeDirectoryRef.current = "/workspace/code-mirror";
    direct.onUnavailable();
    expect(eventSources).toHaveLength(1);
    direct.onOpen();
    webSockets[0].onopen?.(new Event("open"));
    await act(async () => { await Promise.resolve(); });
    direct.onUnavailable();
    direct.onOpen();
    webSockets[1].onopen?.(new Event("open"));
    await waitFor(() => expect(refreshActiveProjectSessions).toHaveBeenCalledWith("device-old", "/workspace/code-mirror"));
    result.unmount();
  });

  it("clears selected device runtime on non-live and on live transition, repeated live does not clear", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    const { eventSources, result, setEventState, webSockets } = setupHook({ webSocket: true });

    useWebStore.setState({
      sessionRuntimeStatusByProjectKey: {
        "device-old:/workspace/a": { ses_1: "busy" },
        "dev_other:/workspace/b": { ses_2: "retry" },
      },
    });

    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toEqual({ ses_1: "busy" });

    direct.onUnavailable();

    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toBeUndefined();
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_other:/workspace/b"]).toEqual({ ses_2: "retry" });
    expect(setEventState).toHaveBeenLastCalledWith("reconnecting");

    useWebStore.setState({
      sessionRuntimeStatusByProjectKey: {
        ...useWebStore.getState().sessionRuntimeStatusByProjectKey,
        "device-old:/workspace/a": { ses_3: "attention" },
      },
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toEqual({ ses_3: "attention" });

    direct.onOpen();
    webSockets[0].onopen?.(new Event("open"));
    webSockets[1].onopen?.(new Event("open"));
    await waitFor(() => expect(setEventState).toHaveBeenLastCalledWith("live"));
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toBeUndefined();
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_other:/workspace/b"]).toEqual({ ses_2: "retry" });

    useWebStore.setState({
      sessionRuntimeStatusByProjectKey: {
        ...useWebStore.getState().sessionRuntimeStatusByProjectKey,
        "device-old:/workspace/a": { ses_1: "idle" },
      },
    });

    const activeWebSocket = webSockets[1] ?? webSockets[0];
    activeWebSocket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      event: "message",
      epoch: snapshotBoundary.epoch,
      sequence: snapshotBoundary.sequence + 1,
      body: { type: "session.status", sessionID: "ses_1", status: "busy" },
    }) }));
    await act(async () => { await Promise.resolve(); });

    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["device-old:/workspace/a"]).toEqual({ ses_1: "idle" });
    void eventSources;
    void result;

    result.unmount();
  });

  it("stream handler picks up the new applyOpencodeEvent predicate after rerender", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    const eventSources: EventTarget[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(_url: string | URL) { super(); eventSources.push(this); }
      close() { this.readyState = 2; }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);

    const webSockets: (EventTarget & { onopen: ((event: Event) => void) | null; onmessage: ((event: MessageEvent) => void) | null; onerror: ((event: Event) => void) | null; onclose: ((event: CloseEvent) => void) | null; closed: boolean; close: () => void })[] = [];
    class CapturingWebSocket extends EventTarget {
      binaryType: BinaryType = "blob";
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      closed = false;
      constructor() { super(); webSockets.push(this as unknown as typeof webSockets[0]); }
      close() { this.closed = true; }
    }
    vi.stubGlobal("WebSocket", CapturingWebSocket);

    let firstPredicateCalls = 0;
    let secondPredicateCalls = 0;
    let activePredicate = () => { firstPredicateCalls += 1; return true; };
    const applyOpencodeEvent = () => activePredicate();

    const renderHookFn = () => useRealtimeEventStream({
      auth: "authenticated",
      selectedDeviceId: "device-old",
      selectedSessionId: "",
      selectedDeviceIdRef: { current: "device-old" },
      selectedSessionIdRef: { current: "" },
      activeDirectoryRef: { current: "" },
      sseAuthCheckInFlightRef: { current: false },
      subAgentMessageListenersRef: { current: new Map() },
      setEventState: vi.fn(),
      setSessionStatus: vi.fn(),
      applyOpencodeEvent,
      scheduleIdleMessageRefresh: vi.fn(),
      scrollMessagesToEndIfNearBottom: vi.fn(),
      notifyTaskCompleted: vi.fn(),
      refreshSelectedSessionStatus: vi.fn(() => Promise.resolve()),
      refreshSelectedSessionSnapshot: vi.fn(() => Promise.resolve(snapshotBoundary)),
      markPendingSessionActivity: vi.fn(),
      refreshPendingPermissions: vi.fn(() => Promise.resolve(false)),
      refreshPendingQuestions: vi.fn(() => Promise.resolve(false)),
      refreshDevices: vi.fn(() => Promise.resolve()),
      refreshProjects: vi.fn(() => Promise.resolve()),
      refreshActiveProjectSessions: vi.fn(() => Promise.resolve()),
      refreshSessionPreferences: vi.fn(() => Promise.resolve()),
      refreshProjectResources: vi.fn(() => Promise.resolve()),
      refreshSessionResources: vi.fn(() => Promise.resolve()),
      refreshMyShares: vi.fn(() => Promise.resolve()),
      purgeSessionData: vi.fn(() => Promise.resolve()),
      onSessionsDeleted: vi.fn(),
      navigateHome: vi.fn(),
    });
    const hook = renderHook(renderHookFn);

    direct.onOpen();
    webSockets[0].onopen?.(new Event("open"));
    await act(async () => { await Promise.resolve(); });

    activePredicate = () => { secondPredicateCalls += 1; return true; };
    hook.rerender();

    webSockets[0].onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      event: "message",
      epoch: snapshotBoundary.epoch,
      sequence: snapshotBoundary.sequence + 1,
      body: { type: "session.status", sessionID: "ses_x", status: "busy" },
    }) }));
    await act(async () => { await Promise.resolve(); });

    expect(secondPredicateCalls).toBeGreaterThan(0);
    expect(firstPredicateCalls).toBe(0);
    hook.unmount();
  });
  it("refreshes matching preference changes once and ignores stale or unrelated events", async () => {
    const { eventSources, refreshSessionPreferences, result } = setupHook();
		connectRelay(eventSources[0]);
		connectRelay(eventSources[0]);
		await act(async () => { await Promise.resolve(); });
    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({
      event: "session_preferences_changed",
      cloudOrigin: true,
      projectId: "proj_current",
      body: { type: "session_preferences_changed", deviceId: "device-old", projectId: "proj_current", revision: 2 },
    }) }));
    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({
      event: "session_preferences_changed",
      cloudOrigin: true,
      projectId: "proj_current",
      body: { type: "session_preferences_changed", deviceId: "device-new", projectId: "proj_current", revision: 3 },
    }) }));

    await waitFor(() => expect(refreshSessionPreferences).toHaveBeenCalledWith("device-old", "proj_current", "2"));
    expect(refreshSessionPreferences).toHaveBeenCalledTimes(1);
    result.unmount();
  });
  it("coalesces relevant activity and ignores cross-project or removal activity", async () => {
    vi.useFakeTimers();
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result } = setupHook();
    activeDirectoryRef.current = "/workspace/code-mirror";
    const source = eventSources[0];
    connectRelay(source);
    await act(async () => { await Promise.resolve(); });
    const frame = (type: string, projectPath = "/workspace/code-mirror") => source.dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({ event: type, body: { type, sessionID: "ses-1", projectPath, part: { sessionID: "ses-1", messageID: "msg-1", id: "part-1" } } }) }));
    frame("session.updated");
    frame("message.updated");
    frame("message.part.updated");
    frame("message.part.updated", "/other-project");
    frame("session.removed");
    frame("todo.updated");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(100); await Promise.resolve(); });
    expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1);
    result.unmount();
  });
  it("queues one follow-up when activity arrives during refresh and retries after failure", async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result } = setupHook();
    activeDirectoryRef.current = "/workspace/code-mirror";
    refreshActiveProjectSessions.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const source = eventSources[0];
    connectRelay(source);
    await act(async () => { await Promise.resolve(); });
    const send = () => source.dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({ event: "message.part.updated", body: { type: "message.part.updated", sessionID: "ses-1", part: { sessionID: "ses-1", messageID: "msg-1", id: "part-1" } } }) }));
    send();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(100); await Promise.resolve(); });
    send();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { pending.resolve(); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(100); await Promise.resolve(); await Promise.resolve(); });
    expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(2);
    send();
    await act(async () => { for (let index = 0; index < 5; index += 1) await Promise.resolve(); vi.advanceTimersByTime(100); for (let index = 0; index < 5; index += 1) await Promise.resolve(); });
    expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(2);
    result.unmount();
  });
  it("skips the first open and coalesces repeated exact-directory refreshes while a reopen refresh is pending", async () => {
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result } = setupHook();
    const source = eventSources[0];
    const pendingRefresh = deferred<void>();
    refreshActiveProjectSessions.mockReturnValue(pendingRefresh.promise);
    activeDirectoryRef.current = "/workspace/code-mirror";

    act(() => source.onopen?.(new Event("open")));
		connectRelay(source);
		await act(async () => { await Promise.resolve(); });
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();

    act(() => {
      source.onopen?.(new Event("open"));
      source.onopen?.(new Event("open"));
    });
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();

    await act(async () => pendingRefresh.resolve());
    result.unmount();
  });

  it("contains a rejected reopen refresh and allows a later reopen to retry", async () => {
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result } = setupHook();
    activeDirectoryRef.current = "/workspace/code-mirror";
    refreshActiveProjectSessions.mockRejectedValueOnce(new Error("offline"));
    const source = eventSources[0];

    act(() => source.onopen?.(new Event("open")));
		connectRelay(source);
		await act(async () => { await Promise.resolve(); });
    act(() => source.onopen?.(new Event("open")));
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();
    result.unmount();
  });

  it("treats a same-source connected frame after an error as a native EventSource reconnect and refreshes once", async () => {
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result, setEventState } = setupHook();
    const source = eventSources[0];
    activeDirectoryRef.current = "/workspace/code-mirror";

    // Initial connection: the relay handoff opens the stream (live) but skips
    // the reopen session refresh.
    connectRelay(source);
    await act(async () => { await Promise.resolve(); });
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();

    // The browser reconnects the same EventSource: an error first, then a fresh
    // authenticated "connected" frame on the current active source without any
    // manual handoff.
    act(() => source.onerror?.(new Event("error")));
    connectRelay(source);
    await waitFor(() =>
      expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1),
    );
    expect(setEventState).toHaveBeenCalledWith("reconnecting");
    expect(setEventState).toHaveBeenCalledWith("live");

    // A duplicate connected frame without an intervening error must not
    // double-refresh the connection.
    connectRelay(source);
    await act(async () => { await Promise.resolve(); });
    expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1);
    result.unmount();
  });

  it("recovers missed messages from a fresh snapshot before a native reconnect goes live", async () => {
    vi.mocked(parseOpencodeEvent).mockImplementation((data) => Promise.resolve({ type: JSON.parse(data).body.type }));
    const { applyOpencodeEvent, eventSources, refreshSelectedSessionSnapshot, result, setEventState } = setupHook();
    const source = eventSources[0];
    connectRelay(source);
    await act(async () => { await Promise.resolve(); });
    expect(setEventState).toHaveBeenCalledWith("live");
    setEventState.mockClear();

    // The reconnect must wait on a fresh snapshot boundary, never go live
    // straight from the "connected" frame.
    const snapshot = deferred<typeof snapshotBoundary>();
    refreshSelectedSessionSnapshot.mockImplementationOnce(() => snapshot.promise);
    act(() => source.onerror?.(new Event("error")));
    expect(setEventState).toHaveBeenCalledWith("reconnecting");
    connectRelay(source);
    // A message arriving between the reconnect and the snapshot boundary is
    // buffered, not applied, until the boundary establishes the sequence floor.
    source.dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({ event: "message", epoch: "abcdefghijklmnop", sequence: 7, body: { type: "recovered" } }) }));
    await act(async () => { await Promise.resolve(); });
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
    expect(setEventState).not.toHaveBeenCalledWith("live");

    // The fresh boundary (sequence 6) recovers the state missed while
    // disconnected; buffered message 7 is replayed and the stream goes live.
    await act(async () => snapshot.resolve({ epoch: "abcdefghijklmnop", sequence: 6 }));
    await waitFor(() => expect(applyOpencodeEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "recovered" })));
    expect(setEventState).toHaveBeenCalledWith("live");
    result.unmount();
  });

  it("watchdog replacement source completes handoff and accelerates once", async () => {
    vi.useFakeTimers();
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, refreshSelectedSessionSnapshot, result, setEventState } = setupHook();
    activeDirectoryRef.current = "/workspace/code-mirror";
    const first = eventSources[0];
    connectRelay(first);
    await act(async () => { await Promise.resolve(); });
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();

    // The watchdog retires the stale source and starts a replacement as a
    // fresh relay candidate that must reconcile before going live.
    const snapshot = deferred<typeof snapshotBoundary>();
    refreshSelectedSessionSnapshot.mockImplementationOnce(() => snapshot.promise);
    act(() => vi.advanceTimersByTime(60_000));
    expect(first.readyState).toBe(2);
    expect(eventSources).toHaveLength(2);
    expect(setEventState).toHaveBeenCalledWith("reconnecting");
    setEventState.mockClear();

    const replacement = eventSources[1];
    connectRelay(replacement);
    await act(async () => { await Promise.resolve(); });
    expect(setEventState).not.toHaveBeenCalledWith("live");
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();

    await act(async () => snapshot.resolve(snapshotBoundary));
    expect(setEventState).toHaveBeenCalledWith("live");
    expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1);
    result.unmount();
  });

  it("ignores a stale old source connected frame after the watchdog replaced it", async () => {
    vi.useFakeTimers();
    const { activeDirectoryRef, eventSources, refreshActiveProjectSessions, result } = setupHook();
    activeDirectoryRef.current = "/workspace/code-mirror";
    const first = eventSources[0];
    connectRelay(first);
    await act(async () => { await Promise.resolve(); });
    expect(refreshActiveProjectSessions).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(60_000));
    expect(eventSources).toHaveLength(2);
    const replacement = eventSources[1];
    connectRelay(replacement);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1);

    // A stale connected frame from the retired source must not re-trigger the
    // handoff or accelerate again.
    connectRelay(first);
    await act(async () => { await Promise.resolve(); });
    expect(refreshActiveProjectSessions).toHaveBeenCalledTimes(1);
    result.unmount();
  });

  it("retires the WebSocket after decode fallback and ignores a later old-socket frame", async () => {
    vi.mocked(parseOpencodeEvent).mockImplementation((data) => Promise.resolve({ type: JSON.parse(data).body.type, sessionID: "session-1" }));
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
			connectRelay(eventSources[0]);
      eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: JSON.stringify({ event: "message", epoch: "abcdefghijklmnop", sequence: 4, body: { type: "active-sse" } }) }));
    });

    await waitFor(() => expect(applyOpencodeEvent).toHaveBeenCalledTimes(1));
    expect(applyOpencodeEvent.mock.calls.map(([event]) => event.type)).toEqual(["active-sse"]);
    expect(eventSources).toHaveLength(1);
    result.unmount();
  });

  it("ignores a rejected relay handoff decode after direct retires that socket", async () => {
    let direct!: Parameters<typeof subscribeDirectEventStream>[1];
    const decode = deferred<string>();
    vi.mocked(subscribeDirectEventStream).mockImplementation((_deviceId, options) => { direct = options; return vi.fn(); });
    vi.mocked(decodeOpencodeWSMessage).mockClear();
    vi.mocked(decodeOpencodeWSMessage).mockReturnValue(decode.promise);
    const { eventSources, result, setEventState, webSockets } = setupHook({ webSocket: true });
    const relay = webSockets[0];

    relay.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ event: "connected" }) }));
    await waitFor(() => expect(setEventState).toHaveBeenCalledWith("live"));
    direct.onOpen();
    const control = webSockets[1];
    relay.onmessage?.(new MessageEvent("message", { data: new ArrayBuffer(1) }));
    await waitFor(() => expect(decodeOpencodeWSMessage).toHaveBeenCalledTimes(1));

    control.onopen?.(new Event("open"));
    await waitFor(() => expect(relay.closed).toBe(true));
    await act(async () => decode.reject(new Error("stale decode failed")));

    expect(eventSources).toHaveLength(0);
    expect(control.closed).toBe(false);
    result.unmount();
  });

  it("serializes SSE parsing and keeps the effect-captured source device", async () => {
    const first = deferred<OpencodeEvent | null>();
    vi.mocked(parseOpencodeEvent).mockImplementation((data) => data === "frame-1"
      ? first.promise
      : Promise.resolve({ type: "frame-2", sessionID: "session-2" }));
    const { applyOpencodeEvent, eventSources, result, selectedDeviceIdRef, subAgentMessageListeners } = setupHook();
		connectRelay(eventSources[0]);
		await act(async () => { await Promise.resolve(); });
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
		connectRelay(eventSources[0]);
		await act(async () => { await Promise.resolve(); });

    eventSources[0].dispatchEvent(new MessageEvent("opencode", { data: "frame-1" }));
    await waitFor(() => expect(parseOpencodeEvent).toHaveBeenCalledTimes(1));
    result.unmount();

    await act(async () => first.resolve({ type: "frame-1", sessionID: "session-1" }));
    expect(applyOpencodeEvent).not.toHaveBeenCalled();
  });
});

describe("useRealtimeEventStream backend gating", () => {
  it("does not bootstrap OpenCode events for a pi-only device", () => {
    const { eventSources, webSockets } = setupHook({ backendKind: "pi" });
    expect(eventSources).toHaveLength(0);
    expect(webSockets).toHaveLength(0);
  });

  it("subscribes to Pi events, snapshots, and applies the next replacement", async () => {
    useWebStore.setState({
        currentUserId: "user-pi",
        devices: [{ id: "device-old", name: "Pi", backendKind: "pi", revoked: false, online: true, createdAt: "" }],
        selectedDeviceId: "device-old",
        selectedSessionId: "pis_1",
        messages: [],
    });
    const { eventSources, refreshSelectedSessionSnapshot, result, setSessionStatus } = setupHook({ backendKind: "pi", selectedSessionId: "pis_1" });
    expect(eventSources).toHaveLength(1);
    expect(String(eventSources[0].url)).toContain("/coding-agent/events?sessionId=pis_1");

    eventSources[0].dispatchEvent(new MessageEvent("connected", { data: "{}" }));
    await waitFor(() => expect(refreshSelectedSessionSnapshot).toHaveBeenCalledTimes(1));
    eventSources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.replaced",
      sessionId: "pis_1",
      epoch: snapshotBoundary.epoch,
      sequence: 4,
      status: "idle",
      messages: [{ id: "pim_1", role: "assistant", text: "streamed", createdAt: "2026-01-01T00:00:00Z" }],
    } }) }));

    await waitFor(() => expect(useWebStore.getState().messages[0]?.parts[0]?.text).toBe("streamed"));
    expect(useWebStore.getState().messagesBySessionKey["device-old:pis_1"]?.[0]?.parts[0]?.text).toBe("streamed");
    expect(setSessionStatus).toHaveBeenCalledWith("idle");
    result.unmount();
    useWebStore.getState().resetWorkspaceState();
  });

  it("bootstraps OpenCode events for a hybrid device", async () => {
    const { eventSources } = setupHook({ backendKind: "hybrid" });
    await act(async () => {});
    expect(eventSources).not.toHaveLength(0);
  });

  it("bootstraps OpenCode events for an opencode device", async () => {
    const { eventSources } = setupHook({ backendKind: "opencode" });
    await act(async () => {});
    expect(eventSources).not.toHaveLength(0);
  });

  it("keeps the device OpenCode stream when the selected OpenCode session changes", () => {
    const options: Parameters<typeof setupHook>[0] = { backendKind: "hybrid" };
    const { eventSources, result } = setupHook(options);
    expect(eventSources).toHaveLength(1);

    options.selectedSessionId = "ses_1";
    result.rerender();

    expect(eventSources).toHaveLength(1);
    expect(eventSources[0].readyState).toBe(1);
  });
});

describe("useRealtimeEventStream session_deleted", () => {
  beforeEach(() => {
    vi.mocked(parseOpencodeEvent).mockImplementation(
      async (data) => {
        try {
          const wrapper = JSON.parse(String(data));
          const body = wrapper.body || {};
          const payload = body.payload || body;
          if (payload.type === "session_deleted") {
            return {
              type: "session_deleted",
              cloudOrigin: wrapper.cloudOrigin === true,
              deviceId: payload.deviceId || body.deviceId,
              deletedSessionIDs: payload.deletedSessionIDs || [],
            };
          }
          return null;
        } catch {
          return null;
        }
      },
    );
  });
  afterEach(() => {
    vi.mocked(parseOpencodeEvent).mockReset();
  });

  it("purges each deleted session id when a Cloud-origin session_deleted event arrives", async () => {
    const purgeSessionData = vi.fn(() => Promise.resolve());
    const onSessionsDeleted = vi.fn();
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
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/repo" });
    renderHook(() =>
      useRealtimeEventStream({
        auth: "authenticated",
        selectedDeviceId: "dev_1",
        selectedSessionId: "",
        selectedDeviceIdRef: { current: "dev_1" },
        selectedSessionIdRef: { current: "" },
        activeDirectoryRef: { current: "/repo" },
        sseAuthCheckInFlightRef: { current: false },
        subAgentMessageListenersRef: { current: new Map() },
        setEventState: vi.fn(),
        setSessionStatus: vi.fn(),
        applyOpencodeEvent: vi.fn(() => true),
        scheduleIdleMessageRefresh: vi.fn(),
        scrollMessagesToEndIfNearBottom: vi.fn(),
        notifyTaskCompleted: vi.fn(),
        refreshSelectedSessionStatus: vi.fn(() => Promise.resolve()),
        refreshSelectedSessionSnapshot: vi.fn(() => Promise.resolve(snapshotBoundary)),
        markPendingSessionActivity: vi.fn(),
        refreshPendingPermissions: vi.fn(() => Promise.resolve(false)),
        refreshPendingQuestions: vi.fn(() => Promise.resolve(false)),
        refreshDevices: vi.fn(() => Promise.resolve()),
        refreshProjects: vi.fn(() => Promise.resolve()),
        refreshActiveProjectSessions: vi.fn(() => Promise.resolve()),
        refreshSessionPreferences: vi.fn(() => Promise.resolve()),
        refreshProjectResources: vi.fn(() => Promise.resolve()),
        refreshSessionResources: vi.fn(() => Promise.resolve()),
        refreshMyShares: vi.fn(() => Promise.resolve()),
        purgeSessionData,
        onSessionsDeleted,
        navigateHome: vi.fn(),
      }),
    );

    connectRelay(eventSources[0]);
    await act(async () => { await Promise.resolve(); });

    eventSources[0].dispatchEvent(new MessageEvent("opencode", {
      data: JSON.stringify({
        event: "opencode",
        cloudOrigin: true,
        body: {
          type: "session_deleted",
          deviceId: "dev_1",
          deletedSessionIDs: ["ses_a", "ses_b"],
        },
      }),
    }));

    await waitFor(() => expect(purgeSessionData).toHaveBeenCalledTimes(2));
    expect(purgeSessionData).toHaveBeenCalledWith("dev_1", "ses_a");
    expect(purgeSessionData).toHaveBeenCalledWith("dev_1", "ses_b");
    await waitFor(() => expect(onSessionsDeleted).toHaveBeenCalledWith("dev_1", ["ses_a", "ses_b"]));
    vi.unstubAllGlobals();
  });

  it("ignores session_deleted events that are not Cloud-origin", async () => {
    const purgeSessionData = vi.fn(() => Promise.resolve());
    const onSessionsDeleted = vi.fn();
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
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/repo" });
    renderHook(() =>
      useRealtimeEventStream({
        auth: "authenticated",
        selectedDeviceId: "dev_1",
        selectedSessionId: "",
        selectedDeviceIdRef: { current: "dev_1" },
        selectedSessionIdRef: { current: "" },
        activeDirectoryRef: { current: "/repo" },
        sseAuthCheckInFlightRef: { current: false },
        subAgentMessageListenersRef: { current: new Map() },
        setEventState: vi.fn(),
        setSessionStatus: vi.fn(),
        applyOpencodeEvent: vi.fn(() => true),
        scheduleIdleMessageRefresh: vi.fn(),
        scrollMessagesToEndIfNearBottom: vi.fn(),
        notifyTaskCompleted: vi.fn(),
        refreshSelectedSessionStatus: vi.fn(() => Promise.resolve()),
        refreshSelectedSessionSnapshot: vi.fn(() => Promise.resolve(snapshotBoundary)),
        markPendingSessionActivity: vi.fn(),
        refreshPendingPermissions: vi.fn(() => Promise.resolve(false)),
        refreshPendingQuestions: vi.fn(() => Promise.resolve(false)),
        refreshDevices: vi.fn(() => Promise.resolve()),
        refreshProjects: vi.fn(() => Promise.resolve()),
        refreshActiveProjectSessions: vi.fn(() => Promise.resolve()),
        refreshSessionPreferences: vi.fn(() => Promise.resolve()),
        refreshProjectResources: vi.fn(() => Promise.resolve()),
        refreshSessionResources: vi.fn(() => Promise.resolve()),
        refreshMyShares: vi.fn(() => Promise.resolve()),
        purgeSessionData,
        onSessionsDeleted,
        navigateHome: vi.fn(),
      }),
    );
    connectRelay(eventSources[0]);
    await act(async () => { await Promise.resolve(); });

    eventSources[0].dispatchEvent(new MessageEvent("opencode", {
      data: JSON.stringify({
        event: "opencode",
        cloudOrigin: false,
        body: {
          type: "session_deleted",
          deviceId: "dev_1",
          deletedSessionIDs: ["ses_a"],
        },
      }),
    }));

    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(purgeSessionData).not.toHaveBeenCalled();
    expect(onSessionsDeleted).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
