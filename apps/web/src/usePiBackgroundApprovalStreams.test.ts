import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPiApprovals, listPiChatHistory, RequestError } from "./api";
import { usePiBackgroundApprovalStreams } from "./usePiBackgroundApprovalStreams";
import { acceptPiPromptSubmission, beginPiPromptSubmission, settlePiPromptSubmission } from "./piPromptTracking";
import { useWebStore } from "./store";
import { commitPiChatSnapshot, getPiChatCursor } from "./piChatCache";
import { SESSION_MESSAGE_CACHE_LIMIT } from "./messageCacheDb";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, listPiApprovals: vi.fn(), listPiChatHistory: vi.fn() };
});

const epoch = "abcdefghijklmnop";
const approval = {
  id: "pia_background",
  sessionId: "native_background",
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
    useWebStore.setState({ currentUserId: "user-a", devices: ["dev_1", "dev_old"].map((id) => ({ id, name: "Pi", backendKind: "pi", revoked: false, online: true, createdAt: "" })) });
    useWebStore.getState().addPendingTaskSession("native_background", { deviceId: "dev_1", projectPath: "/workspace/app" });
    vi.mocked(listPiApprovals).mockReset();
    vi.mocked(listPiChatHistory).mockReset().mockResolvedValue({ messages: [], cursor: { epoch, sequence: 1 }, status: "busy" });
    vi.stubGlobal("EventSource", TestEventSource);
  });

  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

    const finalMessages = [{ id: "final", role: "assistant" as const, text: "Finished after navigation", createdAt: "2026-09-09T00:00:00Z" }];

    function renderBackground() {
        const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
        return { ...renderHook(() => usePiBackgroundApprovalStreams({ auth: "authenticated", selectedDeviceId: "dev_1", selectedSessionId: "native_selected", notifyTaskCompleted })), notifyTaskCompleted };
    }

    it("retries immediately when the stream reopens during a retry backoff", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ messages: finalMessages, cursor: { epoch, sequence: 2 }, status: "idle" });
        renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        // 退避计时器尚未触发时事件流重新打开：新的连接必须立即重试，
        // 不能继续等到旧的退避结束。
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
    });

    it("keeps an in-flight authoritative fetch when a newer event arrives", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        let resolveHistory!: (value: unknown) => void;
        vi.mocked(listPiChatHistory).mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }) as never);
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        // 快照在途时到达一条基线缺失的事件。旧实现会作废在途快照，导致每次
        // 重试都被下一帧作废，形成 2 秒一次的 chat.history 循环。
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", {
            data: JSON.stringify({ body: {
                type: "chat.delta", sessionId: "native_background", epoch, sequence: 2, status: "idle",
                baseMessageId: "pim_missing", messages: [], contextUsage: null, eventId: 2, prevEventId: 1,
            } }),
        })));
        await act(async () => resolveHistory({
            messages: finalMessages, cursor: { epoch, sequence: 3 }, status: "idle",
            anchorFound: true, truncated: false, eventId: 3,
        }));
        expect(getPiChatCursor("user-a", "dev_1", "native_background")?.sequence).toBe(3);
        // 快照在需求到达前发出，因此还会再核对一次；核对结果来自刚提交的游标。
        await act(() => vi.advanceTimersByTimeAsync(300));
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
    });

    it("retries failed bootstrap without more frames and caches final history before retiring", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ messages: finalMessages, cursor: { epoch, sequence: 2 }, status: "idle" });
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
        expect(useWebStore.getState().messages).toEqual([]);
        expect(getPiChatCursor("user-a", "dev_1", "native_background")?.sequence).toBe(2);
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
    });

    it("merges a background chat.delta into the cached window", async () => {
        const at = (second: number) => `2026-09-09T00:00:0${second}Z`;
        const first = [
            { id: "m1", role: "user" as const, text: "hello", createdAt: at(1) },
            { id: "m2", role: "assistant" as const, text: "hi", createdAt: at(2) },
        ];
        commitPiChatSnapshot("user-a", "dev_1", "native_background", { epoch, sequence: 1, status: "busy", messages: first });
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockResolvedValue({ messages: first, cursor: { epoch, sequence: 1 }, status: "busy" });
        renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.delta", sessionId: "native_background", epoch, sequence: 2, status: "busy",
            baseMessageId: "m2", messages: [{ id: "m3", role: "assistant", text: "more", createdAt: at(3) }],
        } }) })));
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"].map((message) => message.info.id)).toEqual(["m1", "m2", "m3"]);
    });

    it("refetches history when a background chat.delta has an unknown base", async () => {
        const at = (second: number) => `2026-09-09T00:00:0${second}Z`;
        const first = [
            { id: "m1", role: "user" as const, text: "hello", createdAt: at(1) },
            { id: "m2", role: "assistant" as const, text: "hi", createdAt: at(2) },
        ];
        const complete = [...first, { id: "m3", role: "assistant" as const, text: "more", createdAt: at(3) }];
        commitPiChatSnapshot("user-a", "dev_1", "native_background", { epoch, sequence: 1, status: "busy", messages: first });
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockResolvedValueOnce({ messages: first, cursor: { epoch, sequence: 1 }, status: "busy" })
            .mockResolvedValue({ messages: complete, cursor: { epoch, sequence: 2 }, status: "busy" });
        renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.delta", sessionId: "native_background", epoch, sequence: 2, status: "busy",
            baseMessageId: "m_unknown", messages: [complete[2]],
        } }) })));
        await waitFor(() => expect(listPiChatHistory).toHaveBeenCalledTimes(2));
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"].map((message) => message.info.id)).toEqual(["m1", "m2", "m3"]);
    });

    it("waits for final resync content instead of closing on an idle hint", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        vi.mocked(listPiChatHistory).mockRejectedValueOnce(new Error("retry final")).mockResolvedValue({ messages: finalMessages, cursor: { epoch, sequence: 3 }, status: "idle" });
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.resync", sessionId: "native_background", epoch, sequence: 3, status: "idle", messages: [],
        } }) })));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        expect(sources[0].close).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
    });

    it("repairs when reused event ids carry newer content after a counter reset", async () => {
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockResolvedValue({ messages: [], cursor: { epoch, sequence: 1 }, status: "busy" });
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        // 会话关闭后 bridge 重置了每会话事件计数，但 epoch 不变：本地已应用过更大的编号。
        act(() => {
            commitPiChatSnapshot("user-a", "dev_1", "native_background", { epoch, sequence: 2, status: "busy", messages: [], eventId: 42 });
        });
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        vi.mocked(listPiChatHistory).mockReset().mockResolvedValue({ messages: finalMessages, cursor: { epoch, sequence: 3 }, status: "idle" });
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.delta", sessionId: "native_background", epoch, sequence: 3, status: "idle", messages: [], eventId: 1, prevEventId: 0,
        } }) })));
        await waitFor(() => expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text));
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
    });

    it("repairs same-cursor idle history before retiring a background task", async () => {
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockResolvedValueOnce({ messages: [], cursor: { epoch, sequence: 2 }, status: "busy" });
        let resolve!: (value: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.resync", sessionId: "native_background", epoch, sequence: 2, status: "idle", messages: [],
        } }) })));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        await act(() => resolve({ messages: finalMessages, cursor: { epoch, sequence: 2 }, status: "idle" }));
        expect(getPiChatCursor("user-a", "dev_1", "native_background")).toEqual({ epoch, sequence: 2, status: "idle" });
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
    });

    it("does not retire from an equal-cursor snapshot requested before resync", async () => {
        vi.useFakeTimers();
        commitPiChatSnapshot("user-a", "dev_1", "native_background", { epoch, sequence: 2, status: "idle", messages: [] });
        let resolve!: (value: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; }))
            .mockResolvedValue({ messages: finalMessages, cursor: { epoch, sequence: 2 }, status: "idle" });
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.resync", sessionId: "native_background", epoch, sequence: 2, status: "idle", messages: [],
        } }) })));
        await act(() => resolve({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" }));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        expect(sources[0].close).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
    });

    it("accepts a restarted history epoch after resync without polling an obsolete epoch", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        vi.mocked(listPiChatHistory).mockResolvedValue({ messages: finalMessages, cursor: { epoch: "qrstuvwxyzabcdef", sequence: 1 }, status: "idle" });
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.resync", sessionId: "native_background", epoch, sequence: 10, status: "idle", messages: [],
        } }) })));
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
    });

    it("caches a final replacement before pending-task removal and ignores late history", async () => {
        let resolve!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockReturnValue(new Promise((done) => { resolve = done; }));
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.replaced", sessionId: "native_background", epoch, sequence: 2, status: "idle", messages: finalMessages,
        } }) })));
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
        await act(() => resolve({ messages: [], cursor: { epoch, sequence: 1 }, status: "busy" }));
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
    });

    it("does not let old-epoch history replace a live background snapshot", async () => {
        let resolve!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockReturnValue(new Promise((done) => { resolve = done; }));
        renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.replaced", sessionId: "native_background", epoch: "qrstuvwxyzabcdef", sequence: 1, status: "busy", messages: finalMessages,
        } }) })));
        await act(() => resolve({ messages: [], cursor: { epoch, sequence: 99 }, status: "idle" }));
        expect(useWebStore.getState().pendingTaskSessionIds).toContain("native_background");
        expect(getPiChatCursor("user-a", "dev_1", "native_background")?.epoch).toBe("qrstuvwxyzabcdef");
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
    });

    it("continues the background stream after the session cache is evicted at capacity", async () => {
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        act(() => {
            for (let index = 0; index < SESSION_MESSAGE_CACHE_LIMIT; index++) {
                useWebStore.getState().setSessionMessageCache(`dev_1:native_other_${index}`, []);
            }
        });
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"]).toBeUndefined();
        expect(getPiChatCursor("user-a", "dev_1", "native_background")).toBeUndefined();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.replaced", sessionId: "native_background", epoch, sequence: 2, status: "idle", messages: finalMessages,
        } }) })));
        expect(sources).toHaveLength(1);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
    });

    it("retries rejected cross-epoch history after eviction without a resync hint or another frame", async () => {
        vi.useFakeTimers();
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        act(() => {
            for (let index = 0; index < SESSION_MESSAGE_CACHE_LIMIT; index++) {
                useWebStore.getState().setSessionMessageCache(`dev_1:native_other_${index}`, []);
            }
        });
        expect(getPiChatCursor("user-a", "dev_1", "native_background")).toBeUndefined();
        let resolve!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        const final = { messages: finalMessages, cursor: { epoch: "qrstuvwxyzabcdef", sequence: 1 }, status: "idle" as const };
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockResolvedValue(final);
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            type: "chat.replaced", sessionId: "native_background", epoch, sequence: 2, status: "busy", messages: [],
        } }) })));
        await act(() => resolve(final));
        expect(getPiChatCursor("user-a", "dev_1", "native_background")).toEqual({ epoch, sequence: 2, status: "busy" });
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        expect(sources[0].close).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(249));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(getPiChatCursor("user-a", "dev_1", "native_background")).toEqual({ ...final.cursor, status: "idle" });
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
        expect(notifyTaskCompleted).toHaveBeenCalledExactlyOnceWith("native_background");
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listPiChatHistory).toHaveBeenCalledTimes(3);
    });

    it.each(["history", "shared cache", "evicted cache"].flatMap((boundarySource) =>
        ["chat.replaced", "chat.resync"].map((type) => ({ boundarySource, type })),
    ))("validates cross-epoch $type against history when the boundary comes from $boundarySource", async ({ boundarySource, type }) => {
        const currentEpoch = "qrstuvwxyzabcdef";
        const current = { messages: finalMessages, cursor: { epoch: currentEpoch, sequence: 1 }, status: "busy" as const };
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockResolvedValue(boundarySource === "shared cache"
            ? { ...current, cursor: { epoch, sequence: 1 } } : current);
        const { notifyTaskCompleted } = renderBackground();
        await act(async () => sources[0].dispatchEvent(new MessageEvent("connected")));
        act(() => {
            if (boundarySource === "shared cache") {
                commitPiChatSnapshot("user-a", "dev_1", "native_background", { ...current.cursor, status: current.status, messages: current.messages });
            } else if (boundarySource === "evicted cache") {
                for (let index = 0; index < SESSION_MESSAGE_CACHE_LIMIT; index++) {
                    useWebStore.getState().setSessionMessageCache(`dev_1:native_other_${index}`, []);
                }
            }
        });
        const before = useWebStore.getState().messagesBySessionKey["dev_1:native_background"];
        let resolve!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
        const stale = { type, sessionId: "native_background", epoch, sequence: 99, status: "idle", messages: [] };
        await act(async () => {
            sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: stale }) }));
            sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: stale }) }));
        });
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"]).toBe(before);
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        expect(sources[0].close).not.toHaveBeenCalled();
        await act(() => resolve(current));
        expect(getPiChatCursor("user-a", "dev_1", "native_background")).toEqual({ ...current.cursor, status: "busy" });
        expect(notifyTaskCompleted).not.toHaveBeenCalled();

        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
        const restartedEpoch = "zyxwvutsrqponmlk";
        await act(async () => sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
            ...stale, epoch: restartedEpoch, sequence: 1,
        } }) })));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        await act(() => resolve({ messages: finalMessages, cursor: { epoch: restartedEpoch, sequence: 1 }, status: "idle" }));
        expect(getPiChatCursor("user-a", "dev_1", "native_background")?.epoch).toBe(restartedEpoch);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_background"][0].parts[0].text).toBe(finalMessages[0].text);
        expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
    });

    it("serializes reconnect history, rejects old generations and cancels retries on unmount", async () => {
        vi.useFakeTimers();
        let resolve!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listPiChatHistory).mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockRejectedValue(new Error("offline"));
        const { unmount, notifyTaskCompleted } = renderBackground();
        await act(async () => {
            sources[0].dispatchEvent(new MessageEvent("connected"));
            sources[0].dispatchEvent(new MessageEvent("connected"));
        });
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        await act(() => resolve({ messages: finalMessages, cursor: { epoch, sequence: 9 }, status: "idle" }));
        expect(notifyTaskCompleted).not.toHaveBeenCalled();
        expect(getPiChatCursor("user-a", "dev_1", "native_background")).toBeUndefined();
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        unmount();
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        expect(vi.mocked(listPiChatHistory).mock.calls[1][2]?.signal?.aborted).toBe(true);
    });

  it("discovers approvals after navigation and closes after the task becomes idle", async () => {
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [approval], cursor: { epoch, sequence: 1 } });
    const discovered = vi.fn();
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "native_selected",
      notifyTaskCompleted,
      onApprovalDiscovered: discovered,
    }));

    expect(sources).toHaveLength(1);
    expect(String(sources[0].url)).toContain("sessionId=native_background");
    sources[0].dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals.map((item) => item.id)).toEqual(["pia_background"]));
    expect(discovered).toHaveBeenCalledWith(expect.objectContaining({ id: "pia_background", projectPath: "/workspace/app" }));

    vi.mocked(listPiChatHistory).mockResolvedValue({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" });
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.resync",
      sessionId: "native_background",
      epoch,
      sequence: 2,
      status: "idle",
      messages: [],
    } }) }));
    await waitFor(() => expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("native_background"));
    expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background");
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
    await waitFor(() => expect(sources[0].close).toHaveBeenCalled());
  });

  it("keeps approval-only sessions subscribed and clears unsupported stale details", async () => {
    useWebStore.getState().removePendingTaskSession("native_background");
    useWebStore.getState().replacePendingPiApprovals("dev_1", "native_background", [{
      ...approval,
      deviceId: "dev_1",
      projectPath: "/workspace/app",
    }]);
    vi.mocked(listPiApprovals).mockRejectedValue(new RequestError("unsupported", 501, "approval_operation_unsupported"));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "native_selected",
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
      selectedSessionId: "native_selected",
      notifyTaskCompleted,
    }));

    sources[0].dispatchEvent(new MessageEvent("connected"));
    sources[0].dispatchEvent(new MessageEvent("pi", { data: JSON.stringify({ body: {
      type: "chat.replaced",
      sessionId: "native_background",
      epoch,
      sequence: 2,
      status: "idle",
      messages: [],
    } }) }));
    await act(() => resolveSnapshot({ approvals: [approval], cursor: { epoch, sequence: 1 } }));
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
  });

  it("keeps pending Pi tasks subscribed after switching devices", () => {
    useWebStore.getState().addPendingTaskSession("native_background", { deviceId: "dev_old", projectPath: "/workspace/app" });
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_current",
      selectedSessionId: "ses_current",
      notifyTaskCompleted: vi.fn(),
    }));

    expect(sources).toHaveLength(1);
    expect(String(sources[0].url)).toContain("/devices/dev_old/");
    expect(String(sources[0].url)).toContain("sessionId=native_background");
  });

  it("reconciles a missed idle event from history after reconnect", async () => {
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
    vi.mocked(listPiChatHistory).mockResolvedValue({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" });
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    expect(useWebStore.getState().pendingTaskSessions.native_background?.deviceId).toBe("dev_1");
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "native_selected",
      notifyTaskCompleted,
    }));

    await waitFor(() => expect(sources).toHaveLength(1));
    sources[0].dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(notifyTaskCompleted).toHaveBeenCalledWith("native_background"));
    expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("native_background");
  });

  it("completes from equal-cursor idle history after subscribers disconnect", async () => {
    useWebStore.setState({ currentUserId: "user-a" });
    useWebStore.getState().addPendingTaskSession("native_equal_cursor", { deviceId: "dev_1", projectPath: "/workspace/app" });
    const token = beginPiPromptSubmission("user-a", "dev_1", "native_equal_cursor");
    acceptPiPromptSubmission("user-a", "dev_1", "native_equal_cursor", token);
    settlePiPromptSubmission("user-a", "dev_1", "native_equal_cursor", token, { epoch, sequence: 2 });
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
    vi.mocked(listPiChatHistory).mockResolvedValue({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" });
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_current",
      selectedSessionId: "native_selected",
      notifyTaskCompleted,
    }));

    await waitFor(() => expect(sources.some((source) => String(source.url).includes("sessionId=native_equal_cursor"))).toBe(true));
    sources.find((source) => String(source.url).includes("sessionId=native_equal_cursor"))?.dispatchEvent(new MessageEvent("connected"));
    await waitFor(() => expect(notifyTaskCompleted).toHaveBeenCalledWith("native_equal_cursor"));
  });

  it("accepts authoritative idle after another path settles the captured token", async () => {
    useWebStore.setState({ currentUserId: "user-a" });
    useWebStore.getState().addPendingTaskSession("native_settlement_race", { deviceId: "dev_1", projectPath: "/workspace/app" });
    const token = beginPiPromptSubmission("user-a", "dev_1", "native_settlement_race");
    acceptPiPromptSubmission("user-a", "dev_1", "native_settlement_race", token);
    let resolveHistory!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
    vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
    vi.mocked(listPiChatHistory).mockReturnValue(new Promise((resolve) => { resolveHistory = resolve; }));
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_current",
      selectedSessionId: "native_selected",
      notifyTaskCompleted,
    }));

    await waitFor(() => expect(sources.some((source) => String(source.url).includes("sessionId=native_settlement_race"))).toBe(true));
    sources.find((source) => String(source.url).includes("sessionId=native_settlement_race"))?.dispatchEvent(new MessageEvent("connected"));
    settlePiPromptSubmission("user-a", "dev_1", "native_settlement_race", token, { epoch, sequence: 1 });
    await act(() => resolveHistory({ messages: [], cursor: { epoch, sequence: 2 }, status: "idle" }));
    await waitFor(() => expect(notifyTaskCompleted).toHaveBeenCalledWith("native_settlement_race"));
  });

  it("ignores snapshots from the previous authenticated user", async () => {
    useWebStore.setState({ currentUserId: "user-a" });
    let resolveSnapshot!: (value: Awaited<ReturnType<typeof listPiApprovals>>) => void;
    vi.mocked(listPiApprovals).mockReturnValue(new Promise((resolve) => { resolveSnapshot = resolve; }));
    renderHook(() => usePiBackgroundApprovalStreams({
      auth: "authenticated",
      selectedDeviceId: "dev_1",
      selectedSessionId: "native_selected",
      notifyTaskCompleted: vi.fn(),
    }));
    sources[0].dispatchEvent(new MessageEvent("connected"));

    act(() => useWebStore.setState({ currentUserId: "user-b", pendingPiApprovals: [] }));
    await act(() => resolveSnapshot({ approvals: [approval], cursor: { epoch, sequence: 1 } }));
    expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
  });

});
