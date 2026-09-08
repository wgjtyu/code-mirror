import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPiApprovals, listPiChatHistory } from "./api";
import { commitPiChatSnapshot, getPiChatCursor } from "./piChatCache";
import { useWebStore } from "./store";
import { useProjectSessions } from "./useProjectSessions";
import { usePiRealtimeEventStream } from "./usePiRealtimeEventStream";
import { SESSION_MESSAGE_CACHE_LIMIT } from "./messageCacheDb";

vi.mock("./api", async (importOriginal) => ({
    ...await importOriginal<typeof import("./api")>(),
    listPiChatHistory: vi.fn(), listPiApprovals: vi.fn(), logFrontend: vi.fn(),
}));
vi.mock("./messageCacheDb", async (importOriginal) => ({
    ...await importOriginal<typeof import("./messageCacheDb")>(), getCachedSessionMessages: vi.fn().mockResolvedValue([]),
}));

const epoch = "abcdefghijklmnop";
const history = (sequence: number, text: string, nextEpoch = epoch) => ({
    cursor: { epoch: nextEpoch, sequence }, status: "busy" as const,
    messages: [{ id: "m1", role: "assistant" as const, text, createdAt: "2026-09-09T00:00:00Z" }],
});
const directory = "pi-project:proj_1";
const loadOptions = { deviceId: "dev_1", requestDirectory: directory, realtimeSnapshot: true, silent: true, force: true };
const ordinaryLoadOptions = { deviceId: "dev_1", requestDirectory: directory, silent: true, force: true };
const setEventState = vi.fn();
const deviceRef = { current: "dev_1" };
const sessionRef = { current: "pis_1" };
const sources: TestSource[] = [];
class TestSource extends EventTarget {
    onerror: (() => void) | null = null;
    constructor() { super(); sources.push(this); }
    close() {}
}

function useSessions() {
    return useProjectSessions({
        activeProjectPath: directory, projectPath: directory, selectedDeviceId: "dev_1", selectedSessionId: "pis_1", currentUserId: "user-a",
        preserveMessagesScrollPosition: vi.fn(), scrollMessagesToEnd: vi.fn(), setBusyAction: vi.fn(), setError: vi.fn(),
        setMessagesLoading: vi.fn(), setSessionStatus: vi.fn(), refreshPendingPermissions: vi.fn().mockResolvedValue(true),
    });
}

beforeEach(() => {
    useWebStore.getState().resetWorkspaceState();
    useWebStore.setState({
        currentUserId: "user-a", selectedDeviceId: "dev_1", selectedSessionId: "pis_1", activeProjectPath: directory,
        devices: [{ id: "dev_1", name: "Pi", backendKind: "pi", revoked: false, online: true, createdAt: "" }],
    });
    vi.mocked(listPiChatHistory).mockReset();
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
    sources.length = 0;
    setEventState.mockClear();
    vi.stubGlobal("EventSource", TestSource);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Pi history ordering", () => {
    it("refreshes externally changed same-cursor history without an event subscriber", async () => {
        const { result } = renderHook(useSessions);
        vi.mocked(listPiChatHistory).mockResolvedValueOnce(history(2, "initial")).mockResolvedValueOnce(history(2, "external change"));
        await act(async () => { await result.current.loadMessages("pis_1", ordinaryLoadOptions); });
        await act(async () => { await result.current.loadMessages("pis_1", ordinaryLoadOptions); });
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")?.sequence).toBe(2);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("external change");
        expect(useWebStore.getState().messagesBySessionKey["dev_1:pis_1"][0].parts[0].text).toBe("external change");
    });

    it("rejects an equal-cursor HTTP response overtaken by live content", async () => {
        let resolve!: (value: ReturnType<typeof history>) => void;
        vi.mocked(listPiChatHistory).mockReturnValue(new Promise((done) => { resolve = done; }));
        const { result } = renderHook(useSessions);
        let pending!: Promise<unknown>;
        await act(async () => { pending = result.current.loadMessages("pis_1", ordinaryLoadOptions); });
        await act(async () => {
            const live = history(4, "live");
            commitPiChatSnapshot("user-a", "dev_1", "pis_1", { ...live.cursor, ...live }, { select: true });
            resolve(history(4, "late same-cursor history"));
            await pending;
        });
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("live");
    });

    it.each([false, true])("repairs same-cursor resync before completing (bootstrap still pending: %s)", async (pendingBootstrap) => {
        vi.useFakeTimers();
        const initial = history(2, "cached partial");
        commitPiChatSnapshot("user-a", "dev_1", "pis_1", { ...initial.cursor, ...initial }, { select: true });
        let resolve!: (value: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        const held = new Promise<Awaited<ReturnType<typeof listPiChatHistory>>>((done) => { resolve = done; });
        const final = { ...history(2, "final repaired content"), status: "idle" as const };
        if (pendingBootstrap) vi.mocked(listPiChatHistory).mockReturnValueOnce(held).mockResolvedValue(final);
        else vi.mocked(listPiChatHistory).mockResolvedValueOnce(initial).mockReturnValueOnce(held);
        const notifyTaskCompleted = vi.fn();
        renderHook(() => {
            const sessions = useSessions();
            usePiRealtimeEventStream({
                auth: "authenticated", backendKind: "pi", selectedDeviceId: "dev_1", selectedSessionId: "pis_1",
                selectedDeviceIdRef: deviceRef, selectedSessionIdRef: sessionRef, activeProjectPathRef: { current: directory },
                setEventState, setSessionStatus: vi.fn(), refreshSnapshot: () => sessions.loadMessages("pis_1", loadOptions),
                scrollMessagesToEndIfNearBottom: vi.fn(), notifyTaskCompleted,
            });
        });
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.resync", sessionId: "pis_1", epoch, sequence: 2, status: "idle", messages: [],
        } }) })));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        if (pendingBootstrap) {
            await act(() => resolve({ ...history(2, "obsolete pre-resync content"), status: "idle" }));
            expect(notifyTaskCompleted).not.toHaveBeenCalled();
            expect(useWebStore.getState().messages[0].parts[0].text).toBe("cached partial");
            await act(() => vi.advanceTimersByTimeAsync(250));
        } else {
            expect(listPiChatHistory).toHaveBeenCalledTimes(2);
            await act(() => resolve(final));
        }
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("final repaired content");
        expect(useWebStore.getState().messagesBySessionKey["dev_1:pis_1"][0].parts[0].text).toBe("final repaired content");
        expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
    });

    it.each([epoch, "qrstuvwxyzabcdef"])("does not overwrite newer SSE with late ordinary history (%s)", async (liveEpoch) => {
        let resolve!: (value: ReturnType<typeof history>) => void;
        vi.mocked(listPiChatHistory).mockReturnValue(new Promise((done) => { resolve = done; }));
        const { result } = renderHook(useSessions);
        let pending!: Promise<unknown>;
        await act(async () => { pending = result.current.loadMessages("pis_1", ordinaryLoadOptions); });
        await act(async () => {
            const live = history(4, "live", liveEpoch);
            commitPiChatSnapshot("user-a", "dev_1", "pis_1", { ...live.cursor, ...live }, { select: true });
            resolve(history(3, "stale"));
            await pending;
        });
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("live");
        expect(useWebStore.getState().messagesBySessionKey["dev_1:pis_1"][0].parts[0].text).toBe("live");
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")).toMatchObject({ epoch: liveEpoch, sequence: 4 });
    });

    it("returns the actual cache cursor after rejecting a snapshot", async () => {
        let resolve!: (value: ReturnType<typeof history>) => void;
        vi.mocked(listPiChatHistory).mockReturnValue(new Promise((done) => { resolve = done; }));
        const { result } = renderHook(useSessions);
        let pending!: ReturnType<typeof result.current.loadMessages>;
        await act(async () => { pending = result.current.loadMessages("pis_1", loadOptions); });
        await act(async () => {
            const live = history(5, "recent cache");
            commitPiChatSnapshot("user-a", "dev_1", "pis_1", { ...live.cursor, ...live });
            resolve(history(2, "old snapshot"));
            expect(await pending).toEqual({ epoch, sequence: 5, status: "busy" });
        });
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("recent cache");
    });

    it("autonomously retries bootstrap invalidated by a concurrent ordinary load", async () => {
        vi.useFakeTimers();
        let resolve!: (value: ReturnType<typeof history>) => void;
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockResolvedValue(history(2, "current"));
        const { result } = renderHook(() => {
            const sessions = useSessions();
            usePiRealtimeEventStream({
                auth: "authenticated", backendKind: "pi", selectedDeviceId: "dev_1", selectedSessionId: "pis_1",
                selectedDeviceIdRef: deviceRef, selectedSessionIdRef: sessionRef, activeProjectPathRef: { current: directory },
                setEventState, setSessionStatus: vi.fn(), refreshSnapshot: () => sessions.loadMessages("pis_1", loadOptions),
                scrollMessagesToEndIfNearBottom: vi.fn(), notifyTaskCompleted: vi.fn(),
            });
            return sessions;
        });
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        await act(async () => { await result.current.loadMessages("pis_1", ordinaryLoadOptions); });
        await act(() => resolve(history(1, "obsolete bootstrap")));
        expect(setEventState).not.toHaveBeenCalledWith("live");
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(listPiChatHistory).toHaveBeenCalledTimes(3);
        expect(setEventState).toHaveBeenLastCalledWith("live");
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("current");
    });

    it("retries a rejected cross-epoch bootstrap instead of treating the fallback cache as live", async () => {
        vi.useFakeTimers();
        const initial = history(1, "initial A");
        vi.mocked(listPiChatHistory).mockResolvedValueOnce(initial);
        const notifyTaskCompleted = vi.fn();
        renderHook(() => {
            const sessions = useSessions();
            usePiRealtimeEventStream({
                auth: "authenticated", backendKind: "pi", selectedDeviceId: "dev_1", selectedSessionId: "pis_1",
                selectedDeviceIdRef: deviceRef, selectedSessionIdRef: sessionRef, activeProjectPathRef: { current: directory },
                setEventState, setSessionStatus: vi.fn(), refreshSnapshot: () => sessions.loadMessages("pis_1", loadOptions),
                scrollMessagesToEndIfNearBottom: vi.fn(), notifyTaskCompleted,
            });
        });
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        act(() => {
            for (let index = 0; index < SESSION_MESSAGE_CACHE_LIMIT; index++) {
                useWebStore.getState().setSessionMessageCache(`dev_1:pis_other_${index}`, []);
            }
        });
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")).toBeUndefined();
        setEventState.mockClear();
        let resolve!: (value: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        const final = { ...history(1, "final B", "qrstuvwxyzabcdef"), status: "idle" as const };
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockResolvedValue(final);
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => {
            // Another live cache writer races the selected history request.
            const late = history(2, "late A");
            commitPiChatSnapshot("user-a", "dev_1", "pis_1", { ...late.cursor, ...late });
            resolve(final);
        });
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")?.epoch).toBe(epoch);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("late A");
        expect(setEventState).not.toHaveBeenCalledWith("live");
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")).toEqual({ ...final.cursor, status: "idle" });
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("final B");
        expect(setEventState).toHaveBeenLastCalledWith("live");
        expect(notifyTaskCompleted).toHaveBeenCalledExactlyOnceWith("pis_1");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listPiChatHistory).toHaveBeenCalledTimes(3);
    });

    it("does not commit an old connection's history before the callback returns", async () => {
        vi.useFakeTimers();
        let resolve!: (value: ReturnType<typeof history>) => void;
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockResolvedValue(history(1, "new connection", "qrstuvwxyzabcdef"));
        renderHook(() => {
            const sessions = useSessions();
            usePiRealtimeEventStream({
                auth: "authenticated", backendKind: "pi", selectedDeviceId: "dev_1", selectedSessionId: "pis_1",
                selectedDeviceIdRef: deviceRef, selectedSessionIdRef: sessionRef, activeProjectPathRef: { current: directory },
                setEventState, setSessionStatus: vi.fn(), refreshSnapshot: () => sessions.loadMessages("pis_1", loadOptions),
                scrollMessagesToEndIfNearBottom: vi.fn(), notifyTaskCompleted: vi.fn(),
            });
        });
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(() => resolve(history(99, "old connection")));
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")).toBeUndefined();
        expect(useWebStore.getState().messages).toEqual([]);
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("new connection");
    });

    it.each(["account ABA", "device scope loss"])("rejects late history after %s", async (change) => {
        let resolve!: (value: ReturnType<typeof history>) => void;
        vi.mocked(listPiChatHistory).mockReturnValue(new Promise((done) => { resolve = done; }));
        const { result } = renderHook(useSessions);
        let pending!: Promise<unknown>;
        await act(async () => { pending = result.current.loadMessages("pis_1", loadOptions); });
        await act(async () => {
            if (change === "account ABA") {
                useWebStore.setState({ currentUserId: "user-b" });
                useWebStore.setState({ currentUserId: "user-a" });
            } else {
                const devices = useWebStore.getState().devices;
                useWebStore.setState({ devices: [] });
                useWebStore.setState({ devices });
            }
            resolve(history(99, "old account"));
            await pending;
        });
        expect(useWebStore.getState().messages).toEqual([]);
        expect(getPiChatCursor("user-a", "dev_1", "pis_1")).toBeUndefined();
    });
});
