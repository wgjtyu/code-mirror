import { renderHook, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import { useProjectSessions } from "./useProjectSessions";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("useProjectSessions cache handling", () => {
  it("keeps cached projects visible while refreshing and replaces them with fresh projects", async () => {
    let resolveProjects: (() => void) | undefined;
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/project",
        delay: new Promise<void>((resolve) => { resolveProjects = resolve; }),
        body: { ok: true, status: 200, body: [{ id: "proj_fresh", worktree: "/workspace/fresh", time: { created: 2 } }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      projectsByDeviceId: { dev_1: [{ id: "proj_cached", worktree: "/workspace/cached", time: { created: 1 } }] },
    });
    const { result } = renderHook(() => projectSessionsHook());

    let refresh: Promise<void>;
    await act(async () => {
      refresh = result.current.refreshProjects("dev_1");
    });

    expect(result.current.recentProjects.map((project) => project.worktree)).toEqual(["/workspace/cached"]);
    expect(result.current.projectsRefreshing).toBe(true);
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"message":"frontend projects cache checked"'))).toBe(true);

    await act(async () => {
      resolveProjects?.();
      await refresh!;
    });

    expect(useWebStore.getState().projectsByDeviceId.dev_1.map((project) => project.worktree)).toEqual(["/workspace/fresh"]);
    expect(result.current.projectsRefreshing).toBe(false);
  });

  it("refreshes sessions without auto-fetching messages", async () => {
    let resolveSessions: (() => void) | undefined;
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: new Promise<void>((resolve) => { resolveSessions = resolve; }),
        body: { ok: true, status: 200, body: [{ id: "ses_fresh", title: "Fresh", directory: "/workspace/code-mirror" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_fresh/message",
        body: { ok: true, status: 200, body: [{ info: { id: "msg_fresh" }, parts: [] }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      sessions: [{ id: "ses_cached", title: "Cached", directory: "/workspace/code-mirror" }],
      sessionsByProjectKey: { "dev_1:/workspace/code-mirror": [{ id: "ses_cached", title: "Cached", directory: "/workspace/code-mirror" }] },
      selectedSessionIdByProjectKey: { "dev_1:/workspace/code-mirror": "ses_cached" },
      selectedSessionId: "ses_cached",
      messagesBySessionKey: {
        "dev_1:ses_cached": [{ info: { id: "msg_cached" }, parts: [] }],
        "dev_1:ses_fresh": [{ info: { id: "msg_fresh_cached" }, parts: [] }],
      },
      messages: [{ info: { id: "msg_cached" }, parts: [] }],
    });
    const { result } = renderHook(() => projectSessionsHook());

    let loadSessionsPromise: Promise<void>;
    await act(async () => {
      loadSessionsPromise = result.current.loadSessions();
    });
    expect(result.current.sessionsRefreshing).toBe(true);
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_fresh/message"'))).toBe(false);
    resolveSessions?.();
    await act(async () => {
      await loadSessionsPromise!;
    });

    expect(result.current.sessionsRefreshing).toBe(false);
    expect(result.current.messagesRefreshing).toBe(false);
    expect(useWebStore.getState().selectedSessionId).toBe("ses_fresh");
    expect(useWebStore.getState().messages).toEqual([{ info: { id: "msg_fresh_cached" }, parts: [] }]);
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_fresh/message"'))).toBe(false);
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_cached/message"'))).toBe(false);
  });

  it("keeps cached projects when refresh fails", async () => {
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/project",
        body: { ok: false, status: 500, error: "agent unavailable", body: null },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      projectsByDeviceId: { dev_1: [{ id: "proj_cached", worktree: "/workspace/cached", time: { created: 1 } }] },
    });
    const { result } = renderHook(() => projectSessionsHook());

    await act(async () => {
      await result.current.refreshProjects("dev_1");
    });

    expect(useWebStore.getState().projectsByDeviceId.dev_1.map((project) => project.worktree)).toEqual(["/workspace/cached"]);
  });

  it("does not overwrite a project session cache from a message load when the active session list is not for that project", async () => {
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_jdp/message",
        body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [] }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      sessions: [],
      sessionsByProjectKey: {
        "dev_1:/workspace/jdp": [{ id: "ses_jdp", title: "JDP session", directory: "/workspace/jdp" }],
      },
      selectedSessionIdByProjectKey: { "dev_1:/workspace/jdp": "ses_jdp" },
      hasOlderSessionsByProjectKey: { "dev_1:/workspace/jdp": true },
    });
    const { result } = renderHook(() => projectSessionsHook());

    await act(async () => {
      await result.current.loadMessages("ses_jdp", { deviceId: "dev_1", requestDirectory: "/workspace/jdp", silent: true });
    });

    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/jdp"]).toEqual([
      { id: "ses_jdp", title: "JDP session", directory: "/workspace/jdp" },
    ]);
    expect(useWebStore.getState().hasOlderSessionsByProjectKey["dev_1:/workspace/jdp"]).toBe(true);
  });

  it("extracts completedTime into both active messages and the session cache", async () => {
    const completed = new Date(2026, 0, 2, 18, 23, 41).getTime();
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_completed/message",
        body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant", time: { created: 1, completed } }, parts: [] }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_completed",
    });
    const { result } = renderHook(() => projectSessionsHook("ses_completed"));

    await act(async () => {
      await result.current.loadMessages("ses_completed", { requestDirectory: "/workspace/code-mirror" });
    });

    expect(useWebStore.getState().messages[0]?.info.completedTime).toBe(completed);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_completed"][0]?.info.completedTime).toBe(completed);
  });

  it("does not show message loading for silent forced refreshes", async () => {
    const setMessagesLoading = vi.fn();
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_live/message",
        body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [] }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "msg_cached" }, parts: [] }] },
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading,
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    await act(async () => {
      await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", silent: true, force: true, scrollToEnd: false });
    });

    expect(setMessagesLoading).not.toHaveBeenCalledWith(true);
  });

  it("shows cached target messages during forced refreshes", async () => {
    let resolveMessages: (() => void) | undefined;
    const setMessagesLoading = vi.fn();
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_live/message",
        delay: new Promise<void>((resolve) => { resolveMessages = resolve; }),
        body: { ok: true, status: 200, body: [{ info: { id: "msg_fresh", role: "assistant" }, parts: [] }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "msg_cached" }, parts: [] }] },
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading,
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    let loadMessagesPromise: Promise<void>;
    await act(async () => {
      loadMessagesPromise = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", force: true, scrollToEnd: false });
    });

    expect(setMessagesLoading).not.toHaveBeenCalledWith(true);
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_cached"]);

    await act(async () => {
      resolveMessages?.();
      await loadMessagesPromise!;
    });

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_fresh"]);
  });

  it("merges stale message loads with live SSE updates", async () => {
    let resolveMessages: (() => void) | undefined;
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_live/message",
        delay: new Promise<void>((resolve) => { resolveMessages = resolve; }),
        body: { ok: true, status: 200, body: [
          { info: { id: "msg_1", role: "assistant" }, parts: [{ id: "part_1", type: "text", text: "" }] },
        ] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
    });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    let loadMessagesPromise: Promise<void>;
    await act(async () => {
      loadMessagesPromise = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror" });
    });
    useWebStore.getState().setSessionMessageCache("dev_1:ses_live", [
      { info: { id: "msg_1", role: "assistant" }, parts: [{ id: "part_1", type: "text", text: "live text" }] },
      { info: { id: "msg_2", role: "assistant" }, parts: [{ id: "part_2", type: "text", text: "sse only" }] },
    ]);
    useWebStore.getState().setMessages(useWebStore.getState().messagesBySessionKey["dev_1:ses_live"]);

    await act(async () => {
      resolveMessages?.();
      await loadMessagesPromise!;
    });

    const messages = useWebStore.getState().messages;
    expect(messages.map((message) => message.info.id)).toEqual(["msg_1", "msg_2"]);
    expect(messages[0]?.parts[0]?.text).toBe("live text");
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_live"]?.map((message) => message.info.id)).toEqual(["msg_1", "msg_2"]);
  });

  it("uses the full active runtime history as the refresh anchor", async () => {
    const activeMessages = Array.from({ length: 600 }, (_, index) => ({ info: { id: `msg_${index}` }, parts: [] }));
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_live", activeProjectPath: "/workspace/code-mirror", messages: activeMessages, messagesBySessionKey: { "dev_1:ses_live": activeMessages.slice(-500) } });
    const fetchMock = mockFetch([{ path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_600" }, parts: [] }], headers: { "X-Code-Mirror-Anchor-Found": "true" } } }], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", silent: true, scrollToEnd: false }); });

    const request = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/session/ses_live/message"));
    expect(JSON.parse(String(request?.[1]?.body)).query).toContain("cmAfter=msg_599");
    expect(useWebStore.getState().messages).toHaveLength(601);
    expect(useWebStore.getState().messages.at(-1)?.info.id).toBe("msg_600");
  });

  it("atomically clears the old project context before a cross-device load", async () => {
    let resolveSessions: (() => void) | undefined;
    mockFetch([{ path: "/api/devices/dev_2/opencode", requestBodyPath: "/session", delay: new Promise<void>((resolve) => { resolveSessions = resolve; }), body: { ok: true, status: 200, body: [] } }], { matchByPath: true });
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/old", selectedSessionId: "ses_old", sessions: [{ id: "ses_old" }], messages: [{ info: { id: "msg_old" }, parts: [] }] });
    const { result } = renderHook(() => projectSessionsHook("ses_old"));

    let loading: Promise<void>;
    await act(async () => { loading = result.current.loadSessions("/workspace/new", { deviceId: "dev_2" }); });
    expect(useWebStore.getState()).toMatchObject({ selectedDeviceId: "dev_2", activeProjectPath: "/workspace/new", selectedSessionId: "", sessions: [], messages: [] });
    resolveSessions?.();
    await act(async () => { await loading!; });
  });

  it("appends an anchor delta after live history in response order and preserves its cursor", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_live", activeProjectPath: "/workspace/code-mirror", messages: [{ info: { id: "opaque-z" }, parts: [] }, { info: { id: "opaque-a" }, parts: [] }], messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "opaque-z" }, parts: [] }, { info: { id: "opaque-a" }, parts: [] }] }, messageNextCursorBySessionKey: { "dev_1:ses_live": "keep" } });
    const fetchMock = mockFetch([{ path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [{ info: { id: "opaque-q" }, parts: [] }, { info: { id: "opaque-b" }, parts: [] }], headers: { "X-Code-Mirror-Anchor-Found": "true" } } }], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));
    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["opaque-z", "opaque-a", "opaque-q", "opaque-b"]);
    expect(useWebStore.getState().messageNextCursorBySessionKey["dev_1:ses_live"]).toBe("keep");
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/devices/dev_1/opencode"))).toBe(true);
  });

  it("rebases authoritative tails for both false and missing anchor headers", async () => {
    for (const headers of [{ "X-Code-Mirror-Anchor-Found": "false" }, {}]) {
      useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_live", activeProjectPath: "/workspace/code-mirror", messages: [{ info: { id: "current-only", role: "assistant" }, parts: [] }], messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "current-only", role: "user" }, parts: [] }] } });
      mockFetch([{ path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [{ info: { id: "authoritative" }, parts: [] }], headers } }], { matchByPath: true });
      const { result } = renderHook(() => projectSessionsHook("ses_live"));
      await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
      expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["authoritative"]);
    }
  });

  it("hides sub-agent sessions that have a parent_id", async () => {
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        body: { ok: true, status: 200, body: [
          { id: "ses_main", title: "Main", directory: "/workspace/code-mirror" },
          { id: "ses_sub", parent_id: "ses_main", title: "Sub", directory: "/workspace/code-mirror" },
        ] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_main/message",
        body: { ok: true, status: 200, body: [] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook());

    await act(async () => {
      await result.current.loadSessions();
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_main"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/code-mirror"].map((session) => session.id)).toEqual(["ses_main"]);
    expect(useWebStore.getState().sessionProjectIndex.ses_sub).toBeUndefined();
  });
});

function projectSessionsHook(selectedSessionId = "") {
  return useProjectSessions({
    activeProjectPath: "/workspace/code-mirror",
    projectPath: "/workspace/code-mirror",
    preserveMessagesScrollPosition: vi.fn(),
    scrollMessagesToEnd: vi.fn(),
    selectedDeviceId: "dev_1",
    selectedSessionId,
    setBusyAction: vi.fn(),
    setError: vi.fn(),
    setMessagesLoading: vi.fn(),
    setSessionStatus: vi.fn(),
    refreshPendingPermissions: vi.fn(),
  });
}
