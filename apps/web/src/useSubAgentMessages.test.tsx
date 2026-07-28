import { renderHook, act } from "@testing-library/react";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import { cancelPendingMessageCacheAutoPrune, deleteCachedSessionMessages, flushPendingMessageCacheWrites, getCachedSessionMessages, setCachedSessionMessages } from "./messageCacheDb";
import { useWebStore } from "./store";
import { normalizeSubAgentMessages, SubAgentMessageListener, useSubAgentMessages } from "./useSubAgentMessages";

afterEach(() => {
  cancelPendingMessageCacheAutoPrune();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetStore();
});

describe("useSubAgentMessages", () => {
  it("anchors only from REST and reuses the runtime anchor across remounts", async () => {
    let resolveFirst: (() => void) | undefined;
    let listener: SubAgentMessageListener | undefined;
    useWebStore.setState({ messagesBySessionKey: { "dev_1:sub_1": [
      { info: { id: "opaque-z" }, parts: [] },
      { info: { id: "opaque-a" }, parts: [] },
    ] } });
    const fetchMock = mockFetch([
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/sub_1/message", delay: new Promise<void>((resolve) => { resolveFirst = resolve; }), body: { ok: true, status: 200, body: [
        { info: { id: "rest-older", time: { created: 10 } }, parts: [] },
        { info: { id: "rest-newer", time: { created: 20 } }, parts: [] },
      ] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/sub_1/message", body: { ok: true, status: 200, body: [], headers: { "X-Code-Mirror-Anchor-Found": "true" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/sub_1/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    const registerSubAgentMessageListener = vi.fn((_deviceId: string, _sessionId: string, next: SubAgentMessageListener) => {
      listener = next;
      return vi.fn();
    });
    const first = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_1", registerSubAgentMessageListener }));
    await vi.waitFor(() => expect(listener).toBeDefined());

    act(() => listener?.({ type: "message.updated", messageInfo: { id: "realtime-newest", time: { created: 30 } } }));
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:sub_1"]).toBeUndefined();
    resolveFirst?.();
    await vi.waitFor(() => expect(first.result.current.loading).toBe(false));
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:sub_1"]).toBe("rest-newer");
    first.unmount();

    const second = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_1" }));
    await vi.waitFor(() => expect(second.result.current.loading).toBe(false));
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:sub_1"]).toBe("rest-newer");
    second.unmount();

    const third = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_1" }));
    await vi.waitFor(() => expect(third.result.current.loading).toBe(false));
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:sub_1"]).toBeUndefined();

    const queries = fetchMock.mock.calls.flatMap(([, init]) => {
      const body = JSON.parse(String(init?.body || "{}"));
      return body.path === "/session/sub_1/message" ? [body.query] : [];
    });
    expect(queries).toEqual([
      "cmTail=30",
      "cmTail=30&cmAfter=rest-newer",
      "cmTail=30&cmAfter=rest-newer",
    ]);
  });

  it.each([
    ["empty", []],
    ["missing the anchor", [{ info: { id: "different" }, parts: [] }]],
  ])("clears an orphan anchor when the restored subagent baseline is %s", async (_label, baseline) => {
    let releaseMessages: (() => void) | undefined;
    useWebStore.setState({
      messagesBySessionKey: { "dev_1:sub_1": baseline },
      messageSyncAnchorBySessionKey: { "dev_1:sub_1": "orphan" },
    });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/sub_1/message",
      delay: new Promise<void>((resolve) => { releaseMessages = resolve; }),
      body: { ok: true, status: 200, body: [{ info: { id: "fresh-tail" }, parts: [{ id: "p2" }, { id: "p1" }] }] },
    }], { matchByPath: true });
    const hook = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_1" }));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:sub_1"]).toBeUndefined();
    const request = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}"))).find((body) => body.path === "/session/sub_1/message");
    expect(request?.query).toBe("cmTail=30");

    releaseMessages?.();
    await vi.waitFor(() => expect(hook.result.current.loading).toBe(false));

    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:sub_1"]).toBe("fresh-tail");
    expect(hook.result.current.messages[0]?.parts.map((part) => part.id)).toEqual(["p1", "p2"]);
  });

  it("hides orphan realtime parts and follows later canonical cache resolution", async () => {
    let listener: SubAgentMessageListener | undefined;
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/sub_1/message",
      body: { ok: true, status: 200, body: [] },
    }], { matchByPath: true });
    const registerSubAgentMessageListener = vi.fn((_deviceId: string, _sessionId: string, next: SubAgentMessageListener) => {
      listener = next;
      return vi.fn();
    });
    const hook = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_1", registerSubAgentMessageListener }));
    await vi.waitFor(() => expect(listener).toBeDefined());
    await vi.waitFor(() => expect(hook.result.current.loading).toBe(false));

    act(() => {
      listener?.({
        type: "message.part.updated",
        sessionID: "sub_1",
        messageID: "msg_orphan",
        partID: "part_1",
        part: { id: "part_1", messageID: "msg_orphan", sessionID: "sub_1", type: "text", text: "hidden" },
      });
    });

    expect(hook.result.current.messages.some((message) => message.info.id === "msg_orphan")).toBe(false);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:sub_1"]?.some((message) => message.info.id === "msg_orphan")).toBe(false);

    await act(async () => {
      useWebStore.getState().setSessionMessageCache("dev_1:sub_1", [
        { info: { id: "msg_new", createdTime: 20 }, parts: [{ id: "part_new", messageID: "msg_new", sessionID: "sub_1", text: "resolved" }] },
        { info: { id: "msg_old", createdTime: 10 }, parts: [] },
      ]);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(hook.result.current.messages.map((message) => message.info.id)).toEqual(["msg_old", "msg_new"]));
    expect(hook.result.current.messages[1]?.parts[0]?.text).toBe("resolved");
  });

  it("registers an empty runtime window so central resolution survives a pending first load", async () => {
    let releaseREST!: () => void;
    const restDelay = new Promise<void>((resolve) => { releaseREST = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/sub_1/message",
      delay: restDelay,
      body: { ok: true, status: 200, body: [] },
    }], { matchByPath: true });
    const hook = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_1" }));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(useWebStore.getState().messagesBySessionKey).toHaveProperty("dev_1:sub_1");
    await act(async () => {
      useWebStore.getState().setSessionMessageCache("dev_1:sub_1", [{
        info: { id: "msg_resolved", createdTime: 20 },
        parts: [{ id: "part_1", messageID: "msg_resolved", sessionID: "sub_1", text: "central snapshot" }],
      }]);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(hook.result.current.messages[0]?.info.id).toBe("msg_resolved"));

    releaseREST();
    await vi.waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.messages[0]?.parts[0]?.text).toBe("central snapshot");
    expect(useWebStore.getState().messagesBySessionKey["dev_1:sub_1"]?.[0]?.info.id).toBe("msg_resolved");
  });

  it("registers the runtime window without overwriting a persisted baseline", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const initialWrite = setCachedSessionMessages("dev_1:sub_disk", [{ info: { id: "msg_disk", createdTime: 10 }, parts: [] }]);
    await flushPendingMessageCacheWrites();
    await initialWrite;
    cancelPendingMessageCacheAutoPrune();
    expect((await getCachedSessionMessages("dev_1:sub_disk")).map((message) => message.info.id)).toEqual(["msg_disk"]);

    let releaseREST!: () => void;
    const restDelay = new Promise<void>((resolve) => { releaseREST = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/sub_disk/message",
      delay: restDelay,
      body: { ok: true, status: 200, body: [] },
    }], { matchByPath: true });
    const hook = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_disk" }));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await vi.waitFor(() => expect(hook.result.current.messages.map((message) => message.info.id)).toEqual(["msg_disk"]));
    expect(useWebStore.getState().messagesBySessionKey).toHaveProperty("dev_1:sub_disk");
    hook.unmount();
    releaseREST();
    await flushPendingMessageCacheWrites();

    expect((await getCachedSessionMessages("dev_1:sub_disk")).map((message) => message.info.id)).toEqual(["msg_disk"]);
    await deleteCachedSessionMessages("dev_1:sub_disk");
  });
});

describe("normalizeSubAgentMessages", () => {
  it("preserves completedTime extracted from raw info.time.completed", () => {
    const completed = new Date(2026, 0, 2, 18, 23, 41).getTime();
    const next = normalizeSubAgentMessages([
      { info: { id: "m1", role: "assistant", time: { completed } }, parts: [] },
    ]);

    expect(next[0]?.info.completedTime).toBe(completed);
    expect(next[0]?.info.id).toBe("m1");
  });

  it("preserves createdTime extracted from raw info.time.created", () => {
    const next = normalizeSubAgentMessages([
      { info: { id: "m1", role: "assistant", time: { created: 123 } }, parts: [] },
    ]);

    expect(next[0]?.info.createdTime).toBe(123);
  });

  it("omits completedTime when raw info.time.completed is absent", () => {
    const next = normalizeSubAgentMessages([
      { info: { id: "m1", role: "assistant", time: { created: 1 } }, parts: [] },
    ]);

    expect(next[0]?.info).not.toHaveProperty("completedTime");
  });

  it("omits completedTime when raw info.time.completed is invalid", () => {
    const next = normalizeSubAgentMessages([
      { info: { id: "m1", role: "assistant", time: { completed: NaN } }, parts: [] },
    ]);

    expect(next[0]?.info).not.toHaveProperty("completedTime");
  });

  it("canonicalizes parts before returning normalized subagent responses", () => {
    const next = normalizeSubAgentMessages([
      { info: { id: "m1" }, parts: [{ id: "p2" }, { text: "provisional-a" }, { id: "p1" }, { text: "provisional-b" }] },
    ]);

    expect(next[0]?.parts.map((part) => part.id || part.text)).toEqual(["p1", "p2", "provisional-a", "provisional-b"]);
  });
});
