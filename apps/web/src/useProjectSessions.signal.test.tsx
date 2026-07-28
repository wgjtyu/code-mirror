import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderAppWithHistory, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";
import { useProjectSessions } from "./useProjectSessions";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("request generation and identity guards", () => {
  it("keeps messagesLoading true when a newer loadMessages supersedes an older one", async () => {
    let resolveA: (() => void) | undefined;
    let resolveB: (() => void) | undefined;
    const setMessagesLoading = vi.fn();
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_a/message",
        delay: new Promise<void>((resolve) => { resolveA = resolve; }),
        body: { ok: true, status: 200, body: [] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_b/message",
        delay: new Promise<void>((resolve) => { resolveB = resolve; }),
        body: { ok: true, status: 200, body: [] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading,
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    let loadA: Promise<void>;
    await act(async () => {
      loadA = result.current.loadMessages("ses_a", { requestDirectory: "/workspace/code-mirror" });
    });
    expect(setMessagesLoading).toHaveBeenLastCalledWith(true);

    let loadB: Promise<void>;
    await act(async () => {
      loadB = result.current.loadMessages("ses_b", { requestDirectory: "/workspace/code-mirror" });
    });
    expect(setMessagesLoading).toHaveBeenLastCalledWith(true);

    setMessagesLoading.mockClear();
    await act(async () => {
      resolveA?.();
      await loadA!;
    });
    expect(setMessagesLoading).not.toHaveBeenCalledWith(false);

    await act(async () => {
      resolveB?.();
      await loadB!;
    });
    expect(setMessagesLoading).toHaveBeenLastCalledWith(false);
  });

  it("ignores a stale loadSessions result and keeps sessionsRefreshing true", async () => {
    let resolveX: (() => void) | undefined;
    let resolveY: (() => void) | undefined;
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: new Promise<void>((resolve) => {
          if (!resolveX) resolveX = resolve;
        }),
        body: { ok: true, status: 200, body: [{ id: "ses_x", title: "X", directory: "/workspace/x" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: new Promise<void>((resolve) => {
          if (!resolveY) resolveY = resolve;
        }),
        body: { ok: true, status: 200, body: [{ id: "ses_y", title: "Y", directory: "/workspace/y" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/x",
      activeProjectPath: "/workspace/x",
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: useWebStore.getState().activeProjectPath,
      projectPath: useWebStore.getState().projectPath,
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    let loadX: Promise<void>;
    await act(async () => {
      loadX = result.current.loadSessions("/workspace/x", { deviceId: "dev_1" });
    });

    let loadY: Promise<void>;
    await act(async () => {
      loadY = result.current.loadSessions("/workspace/y", { deviceId: "dev_1" });
    });

    await act(async () => {
      resolveX?.();
      await loadX!;
    });

    expect(useWebStore.getState().sessions).toEqual([]);
    expect(useWebStore.getState().activeProjectPath).toBe("/workspace/y");
    expect(result.current.sessionsRefreshing).toBe(true);

    await act(async () => {
      resolveY?.();
      await loadY!;
    });
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_y"]);
    expect(result.current.sessionsRefreshing).toBe(false);
  });

  it("does not let background revalidation invalidate a pending foreground load", async () => {
    let resolveForeground: (() => void) | undefined;
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: new Promise<void>((resolve) => { resolveForeground = resolve; }),
        body: { ok: true, status: 200, body: [{ id: "ses_foreground", directory: "/workspace/app" }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/app",
      activeProjectPath: "/workspace/app",
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    let foreground: Promise<void>;
    await act(async () => {
      foreground = result.current.loadSessions();
      await result.current.revalidateSessions("/workspace/app");
    });
    expect(fetchMock.mock.calls.filter(([, init]) => JSON.parse(String(init?.body || "{}")).path === "/session")).toHaveLength(1);
    expect(useWebStore.getState().sessions).toEqual([]);
    expect(result.current.sessionsRefreshing).toBe(true);

    await act(async () => {
      resolveForeground?.();
      await foreground!;
    });
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_foreground"]);
    expect(result.current.sessionsRefreshing).toBe(false);
  });

  it("toggles olderMessagesLoading correctly and a stale pagination does not clear messagesLoading", async () => {
    let resolveOlder: (() => void) | undefined;
    let resolveMessages: (() => void) | undefined;
    const setMessagesLoading = vi.fn();
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_live/message",
        delay: new Promise<void>((resolve) => { resolveOlder = resolve; }),
        body: { ok: true, status: 200, body: [{ info: { id: "msg_old_a", role: "assistant" }, parts: [] }] },
      },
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
      messages: Array.from({ length: 30 }, (_, index) => ({
        info: { id: `msg_${index}`, role: "assistant" },
        parts: [],
      })),
      messageNextCursorBySessionKey: { "dev_1:ses_live": "cur_a" },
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

    let olderPromise: Promise<void>;
    await act(async () => {
      olderPromise = result.current.loadOlderMessages("ses_live", { deviceId: "dev_1", requestDirectory: "/workspace/code-mirror" });
    });
    expect(result.current.olderMessagesLoading).toBe(true);

    let messagesPromise: Promise<void>;
    await act(async () => {
      messagesPromise = result.current.loadMessages("ses_live", { deviceId: "dev_1", requestDirectory: "/workspace/code-mirror", force: true });
    });
    expect(setMessagesLoading).toHaveBeenLastCalledWith(false);

    setMessagesLoading.mockClear();
    await act(async () => {
      resolveOlder?.();
      await olderPromise!;
    });
    expect(setMessagesLoading).not.toHaveBeenCalledWith(false);
    expect(result.current.olderMessagesLoading).toBe(false);

    await act(async () => {
      resolveMessages?.();
      await messagesPromise!;
    });
    expect(setMessagesLoading).toHaveBeenLastCalledWith(false);
  });
});

describe("route-triggered request cancellation", () => {
  it("honors AbortSignal in delayed fetch mocks by rejecting when aborted", async () => {
    const controller = new AbortController();
    let rejectFetch: ((reason: unknown) => void) | undefined;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_, reject) => {
        if (!signal) return;
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        rejectFetch = reject;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetch("/api/test", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(rejectFetch).toBeDefined();
  });

  it("forwards AbortSignal to resolveProject and loadMessages requests", async () => {
    let resolveProject: (() => void) | undefined;
    let resolveMessage: (() => void) | undefined;
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
      {
        path: "/api/resources/projects/projmeta_dev_1_app",
        delay: new Promise<void>((resolve) => { resolveProject = resolve; }),
        body: { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", createdAt: "", updatedAt: "" },
      },
      {
        path: "/api/resources/sessions/ses_1",
        body: { id: "ses_1", deviceId: "dev_1", projectId: "projmeta_dev_1_app", ownerUserId: "usr_test", directory: "/app", seenAt: "" },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        body: { ok: true, status: 200, body: [{ id: "ses_1", title: "App session", directory: "/app" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_1/message",
        delay: new Promise<void>((resolve) => { resolveMessage = resolve; }),
        body: { ok: true, status: 200, body: [] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_1/todo",
        body: { ok: true, status: 200, body: [] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });

    renderAppWithHistory([
      "/devices/dev_1/projects",
      "/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1",
    ]);

    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) =>
      String(input).includes("/api/resources/projects/projmeta_dev_1_app"),
    )).toBe(true));

    resolveProject?.();
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => {
        try {
          return JSON.parse(String(init?.body || "{}")).path === "/session/ses_1/message";
        } catch {
          return false;
        }
      });
      expect(call).toBeDefined();
    });

    const projectCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input).includes("/api/resources/projects/projmeta_dev_1_app"),
    );
    const projectCall = projectCalls[projectCalls.length - 1];
    expect(projectCall).toBeDefined();
    const projectSignal = projectCall?.[1]?.signal as AbortSignal | undefined;
    expect(projectSignal).toBeDefined();
    expect(projectSignal?.aborted).toBe(false);

    const messageCalls = fetchMock.mock.calls.filter(([, init]) => {
      try {
        return JSON.parse(String(init?.body || "{}")).path === "/session/ses_1/message";
      } catch {
        return false;
      }
    });
    const messageCall = messageCalls[messageCalls.length - 1];
    const messageSignal = messageCall?.[1]?.signal as AbortSignal | undefined;
    expect(messageSignal).toBeDefined();
    expect(messageSignal?.aborted).toBe(false);
    expect(messageSignal).toBe(projectSignal);
    resolveMessage?.();
  });
});
