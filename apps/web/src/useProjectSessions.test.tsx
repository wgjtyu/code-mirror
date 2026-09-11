import { renderHook, act, waitFor } from "@testing-library/react";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import * as messageCacheDb from "./messageCacheDb";
import { cancelPendingMessageCacheAutoPrune, deleteCachedSessionMessages, flushPendingMessageCacheWrites, setCachedSessionMessages } from "./messageCacheDb";
import { acceptsSessionPreferenceRevision, useProjectSessions } from "./useProjectSessions";

describe("acceptsSessionPreferenceRevision", () => {
  it("rejects duplicate and stale revisions independently per project and device", () => {
    const revisions = new Map<string, number>();

    expect(acceptsSessionPreferenceRevision(revisions, "dev_1", "proj_1", 2)).toBe(true);
    expect(acceptsSessionPreferenceRevision(revisions, "dev_1", "proj_1", 2)).toBe(false);
    expect(acceptsSessionPreferenceRevision(revisions, "dev_1", "proj_1", 1)).toBe(false);
    expect(acceptsSessionPreferenceRevision(revisions, "dev_1", "proj_1", 3)).toBe(true);
    expect(acceptsSessionPreferenceRevision(revisions, "dev_2", "proj_1", 1)).toBe(true);
    expect(acceptsSessionPreferenceRevision(revisions, "dev_1", "proj_2", 1)).toBe(true);
  });

  it("compares revisions above the JavaScript safe integer range exactly", () => {
    const revisions = new Map<string, string | number>();
    expect(acceptsSessionPreferenceRevision(revisions, "dev", "proj", "9007199254740993")).toBe(true);
    expect(acceptsSessionPreferenceRevision(revisions, "dev", "proj", "9007199254740992")).toBe(false);
    expect(acceptsSessionPreferenceRevision(revisions, "dev", "proj", 9007199254740992)).toBe(false);
  });
});
import { useWebStore } from "./store";

afterEach(() => {
  cancelPendingMessageCacheAutoPrune();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetStore();
});

describe("useProjectSessions cache handling", () => {
  it("loads Pi project cards from the coding-agent catalog", async () => {
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/coding-agent",
        body: {
          projects: [
            { id: "pi_project", deviceId: "dev_1", title: "Pi" },
          ],
        },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      devices: [{ id: "dev_1", name: "Pi", backendKind: "pi", revoked: false, online: true, createdAt: "" }],
    });
    const { result } = renderHook(() => projectSessionsHook());

    await act(async () => {
      await result.current.refreshProjects("dev_1");
    });

    expect(result.current.recentProjects).toEqual([
      expect.objectContaining({ id: "pi_project", worktree: "pi-project:pi_project" }),
    ]);
    expect(fetchMock.mock.calls.some(([, init]) => JSON.parse(String(init?.body || "{}")).path === "/project")).toBe(false);
    const request = fetchMock.mock.calls.find(([input]) =>
      new URL(String(input), window.location.origin).pathname.endsWith("/coding-agent"),
    );
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({ operation: "project.list" });
  });

  it("keeps OpenCode projects when Pi discovery fails on a hybrid device", async () => {
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/project",
        body: { ok: true, status: 200, body: [{ id: "proj_open", worktree: "/workspace/open" }] },
      },
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "project.list",
        status: 503,
        body: { error: { message: "Pi unavailable" } },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      devices: [{ id: "dev_1", name: "Hybrid", backendKind: "hybrid", revoked: false, online: true, createdAt: "" }],
    });
    const { result } = renderHook(() => projectSessionsHook());

    await act(async () => {
      await result.current.refreshProjects("dev_1");
    });

    expect(result.current.recentProjects).toEqual([
      expect.objectContaining({ id: "proj_open", worktree: "/workspace/open" }),
    ]);
  });

  it("does not request the direct Pi list after loading the project catalog", async () => {
    const directory = "pi-project:pip_current";
    const fetchMock = mockFetch([{
      path: "/api/resources/projects/pip_current/sessions",
      body: { items: [], preferenceRevision: 1, archivedCount: 0 },
    }], { matchByPath: true });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: directory,
      projectPath: directory,
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "pip_current",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
      currentUserId: "user_1",
    }));

    await act(async () => {
      await result.current.loadSessions(directory, { deviceId: "dev_1", piProjectId: "pip_current" });
    });

    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/api/resources/projects/pip_current/sessions"))).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/coding-agent"))).toBe(false);
  });

  it("does not use OpenCode project services when a hybrid device opens a Pi project", async () => {
    const refreshPendingPermissions = vi.fn();
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/coding-agent",
        body: {
          sessions: [
            {
              id: "pis_session",
              projectId: "pip_project",
              accessRole: "operator",
              title: "Pi session",
              createdAt: "2026-08-20T00:00:00Z",
              modifiedAt: "2026-08-20T00:00:00Z",
            },
          ],
        },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      devices: [{ id: "dev_1", name: "Hybrid", backendKind: "hybrid", revoked: false, online: true, createdAt: "" }],
      selectedDeviceId: "dev_1",
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/pi",
      projectPath: "/workspace/pi",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions,
      currentUserId: "user_1",
    }));

    await act(async () => {
      await result.current.loadSessions("/workspace/pi", { piProjectId: "pip_project" });
    });

    expect(useWebStore.getState().selectedSessionId).toBe("pis_session");
    expect(useWebStore.getState().sessions[0]?.accessRole).toBe("operator");
    expect(refreshPendingPermissions).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([, init]) => {
      const body = JSON.parse(String(init?.body || "{}"));
      return typeof body.path === "string";
    })).toBe(false);
  });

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

  it("keeps current session metadata active when background revalidation omits it", async () => {
    const directory = "/workspace/code-mirror";
    const currentSessions = [
      { id: "ses_a", title: "Session A", directory },
      { id: "ses_selected", title: "Selected session", directory },
    ];
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        body: { ok: true, status: 200, body: [
          { id: "ses_a", title: "Fresh A", directory },
          { id: "ses_c", title: "Fresh C", directory },
        ] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: directory,
      activeProjectPath: directory,
      selectedSessionId: "ses_selected",
      sessions: currentSessions,
      sessionsByProjectKey: { [`dev_1:${directory}`]: currentSessions },
      selectedSessionIdByProjectKey: { [`dev_1:${directory}`]: "ses_selected" },
    });
    const { result } = renderHook(() => projectSessionsHook("ses_selected"));

    await act(async () => {
      await result.current.revalidateSessions(directory);
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_a", "ses_selected"]);
    expect(useWebStore.getState().sessions.find((session) => session.id === "ses_selected")?.title).toBe("Selected session");
    expect(useWebStore.getState().sessionsByProjectKey[`dev_1:${directory}`].map((session) => session.id)).toEqual(["ses_a", "ses_c"]);
  });

  it("skips a recorded revision and refreshes both catalogs for a higher revision without collapsing expanded archives", async () => {
    const fetchMock = mockFetch([], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/code-mirror",
      activeProjectPath: "/workspace/code-mirror",
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
      currentUserId: "user_1",
    }));

    await act(async () => {
      await result.current.toggleArchived();
    });
    await act(async () => {
      await result.current.refreshSessionPreferences("dev_1", "proj_current", 1);
    });

    const sameRevisionRequests = fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.includes("/api/resources/projects/proj_current/sessions"));
    expect(sameRevisionRequests.filter((url) => url.includes("section=active"))).toHaveLength(1);

    await act(async () => {
      await result.current.refreshSessionPreferences("dev_1", "proj_current", 2);
    });

    expect(result.current.archivedExpanded).toBe(true);
    const catalogRequests = fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.includes("/api/resources/projects/proj_current/sessions"));
    expect(catalogRequests.filter((url) => url.includes("section=archived"))).toHaveLength(2);
    expect(catalogRequests.filter((url) => url.includes("section=active"))).toHaveLength(2);
  });

  it("queues a preference refresh during a foreground catalog load and consumes the event after the follow-up", async () => {
    let releaseForeground!: () => void;
    const foreground = new Promise<void>((resolve) => { releaseForeground = resolve; });
    let activeRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        const section = url.searchParams.get("section") || "active";
        if (section === "active") {
          activeRequests++;
          if (activeRequests === 1) await foreground;
          return new Response(JSON.stringify({
            items: [{ id: activeRequests === 1 ? "ses_stale" : "ses_revision_2", directory: "/workspace/code-mirror" }],
            preferenceRevision: activeRequests === 1 ? 1 : 2,
            archivedCount: 0,
          }), { status: 200 });
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadSessions(); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    expect(activeRequests).toBe(1);

    await act(async () => { releaseForeground(); await loading; });
    await waitFor(() => expect(activeRequests).toBe(2));
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_revision_2"]);

    const beforeSameRevision = activeRequests;
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    expect(activeRequests).toBe(beforeSameRevision);
  });

  it("refreshes the latest user after an old identity foreground load finishes", async () => {
    let releaseForeground!: () => void;
    const foreground = new Promise<void>((resolve) => { releaseForeground = resolve; });
    let activeRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        activeRequests++;
        if (activeRequests === 1) await foreground;
        return new Response(JSON.stringify({
          items: [{ id: activeRequests === 1 ? "ses_old_response" : "ses_new_user" }],
          preferenceRevision: activeRequests === 1 ? 1 : 2,
          archivedCount: 0,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(
      ({ userId }) => catalogHook("proj_current", vi.fn(), [], userId),
      { initialProps: { userId: "user_old" } },
    );

    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadSessions(); });
    rerender({ userId: "user_new" });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    expect(activeRequests).toBe(1);

    await act(async () => { releaseForeground(); await loading; });
    await waitFor(() => expect(activeRequests).toBe(2));
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_new_user"]);
    expect(useWebStore.getState().sessions.some((session) => session.id === "ses_old_response")).toBe(false);
  });

  it("does not append stale active pagination after catalog revalidation", async () => {
    let releasePagination!: () => void;
    const pagination = new Promise<void>((resolve) => { releasePagination = resolve; });
    let baseRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        const section = url.searchParams.get("section") || "active";
        const cursor = url.searchParams.get("cursor");
        if (section === "active" && cursor === "page-1") {
          await pagination;
          return new Response(JSON.stringify({ items: [{ id: "ses_stale_page" }], nextCursor: "page-2", preferenceRevision: 1 }), { status: 200 });
        }
        if (section === "active" && cursor === "fresh-page")
          return new Response(JSON.stringify({ items: [{ id: "ses_new_base" }], nextCursor: "fresh-page-2", preferenceRevision: 2 }), { status: 200 });
        baseRequests++;
        return new Response(JSON.stringify({ items: [{ id: baseRequests === 1 ? "ses_base" : "ses_new_base" }], nextCursor: baseRequests === 1 ? "page-1" : "fresh-page-2", preferenceRevision: baseRequests === 1 ? 1 : 2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    let loadingMore!: Promise<void>;
    await act(async () => { loadingMore = result.current.loadMoreSessions(); });
    await act(async () => { await result.current.revalidateSessions("/workspace/code-mirror"); });
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_new_base"]);

    await act(async () => { releasePagination(); await loadingMore; });
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_new_base"]);
    expect(result.current.olderSessionsLoading).toBe(false);
  });

  it("coordinates an archived revision initiated by toggle before skipping its SSE", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        const section = url.searchParams.get("section") || "active";
        calls.push(section);
        return new Response(JSON.stringify({
          items: section === "archived"
            ? [{ id: "ses_archived", directory: "/workspace/code-mirror", preferenceState: "archived" }]
            : [{ id: "ses_active", directory: "/workspace/code-mirror", preferenceState: "normal" }],
          preferenceRevision: 2,
          archivedCount: section === "archived" ? 1 : 1,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());
    await act(async () => { await result.current.toggleArchived(); });
    expect(useWebStore.getState().sessions.map((item) => item.id)).toEqual(["ses_active"]);
    expect(result.current.archivedSessions.map((item) => item.id)).toEqual(["ses_archived"]);
    expect(calls).toEqual(["archived", "active"]);
    const before = calls.length;
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    expect(calls).toHaveLength(before);
  });

  it("does not consume a revision when its archived counterpart refresh fails", async () => {
    const calls: string[] = [];
    let failArchived = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        const section = url.searchParams.get("section") || "active";
        calls.push(section);
        if (section === "archived" && failArchived)
          return new Response("unavailable", { status: 500 });
        return new Response(JSON.stringify({
          items: section === "archived"
            ? [{ id: "ses_archived", directory: "/workspace/code-mirror", preferenceState: "archived" }]
            : [{ id: "ses_active", directory: "/workspace/code-mirror", preferenceState: "normal" }],
          preferenceRevision: 1,
          archivedCount: 1,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());
    await act(async () => { await result.current.toggleArchived(); });
    calls.length = 0;
    failArchived = true;
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 3); });
    expect(calls).toEqual(["active", "archived"]);
    failArchived = false;
    calls.length = 0;
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 3); });
    expect(calls).toEqual(["active", "archived"]);
    expect(useWebStore.getState().sessions.map((item) => item.id)).toEqual(["ses_active"]);
    expect(result.current.archivedSessions.map((item) => item.id)).toEqual(["ses_archived"]);
  });

  it("ignores an initial catalog response after the user changes", async () => {
    let resolveActive!: () => void;
    const pending = new Promise<void>((resolve) => { resolveActive = resolve; });
    let activeRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        activeRequests++;
        if (activeRequests === 1) {
          await pending;
          return new Response(JSON.stringify({ items: [{ id: "ses_old" }], preferenceRevision: 4, archivedCount: 7 }), { status: 200 });
        }
        return new Response(JSON.stringify({ items: [{ id: "ses_user_2" }], preferenceRevision: 4, archivedCount: 2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ userId }) => catalogHook("proj_current", vi.fn(), [], userId), { initialProps: { userId: "user_1" } });
    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadSessions(); });
    rerender({ userId: "user_2" });
    resolveActive();
    await act(async () => { await loading; });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 4); });
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("section=active"))).toHaveLength(2);
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_user_2"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/code-mirror"].map((session) => session.id)).toEqual(["ses_user_2"]);
    expect(result.current.archivedCount).toBe(2);
  });

  it("ignores an archived response after the user changes and skips coordination", async () => {
    let resolveArchived!: () => void;
    const pending = new Promise<void>((resolve) => { resolveArchived = resolve; });
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        const section = url.searchParams.get("section") || "active";
        calls.push(section);
        if (section === "archived") await pending;
        return new Response(JSON.stringify({ items: [{ id: section === "archived" ? "ses_old_archived" : "ses_active" }], preferenceRevision: 5, archivedCount: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ userId }) => catalogHook("proj_current", vi.fn(), [], userId), { initialProps: { userId: "user_1" } });
    let loading!: Promise<void>;
    await act(async () => { loading = result.current.toggleArchived(); });
    rerender({ userId: "user_2" });
    resolveArchived();
    await act(async () => { await loading; });
    expect(result.current.archivedSessions).toEqual([]);
    expect(result.current.archivedCount).toBe(0);
    expect(calls).toEqual(["archived"]);
  });

  it("replays a revision through its scheduled retry after the refresh fails, then rejects the committed duplicate", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/resources/projects/proj_current/sessions")) {
        attempts++;
        if (attempts === 1) return new Response("unavailable", { status: 500 });
        return catalogResponse([{ id: "ses_fresh", directory: "/workspace/code-mirror" }]);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    expect(attempts).toBe(1);

    // Duplicate revision events coalesce into the pending replay instead of
    // firing extra attempts: only the scheduled retry drives the next request.
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    expect(attempts).toBe(1);

    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2), { timeout: 10000 });
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_fresh"]);

    const settled = attempts;
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(attempts).toBe(settled);
  });

  it("ignores an out-of-order catalog refresh response", async () => {
    let resolveFirst!: () => void;
    const first = new Promise<void>((resolve) => { resolveFirst = resolve; });
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes("/api/resources/projects/proj_current/sessions"))
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      requests++;
      if (requests === 1) await first;
      return catalogResponse([{ id: requests === 1 ? "ses_old" : "ses_new", directory: "/workspace/code-mirror" }]);
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    let oldRefresh!: Promise<void>;
    await act(async () => { oldRefresh = result.current.revalidateSessions("/workspace/code-mirror"); });
    await act(async () => { await result.current.revalidateSessions("/workspace/code-mirror"); });
    await act(async () => { resolveFirst(); await oldRefresh; });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_new"]);
  });

  it("preserves Cloud catalog preference, cache, and activity fields", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/resources/projects/proj_current/sessions"))
        return catalogResponse([
          { id: "ses_starred", directory: "/workspace/code-mirror", preferenceState: "starred", cached: true, lastActivityTime: 200 },
          { id: "ses_normal", directory: "/workspace/code-mirror", lastActivityTime: 100 },
        ]);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });

    expect(useWebStore.getState().sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "ses_starred", preferenceState: "starred", cached: true, lastActivityTime: 200 }),
    ]));
  });

  it("does not rebind the originating project after a successful preference update", async () => {
    let resolveUpdate!: () => void;
    const update = new Promise<void>((resolve) => { resolveUpdate = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/sessions/ses_one/preference")) {
        await update;
        return new Response(JSON.stringify({ revision: "1" }), { status: 200 });
      }
      return catalogResponse([]);
    }));
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const };
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror", sessions: [session] });
    const { result, rerender } = renderHook(({ projectId }) => catalogHook(projectId), { initialProps: { projectId: "proj_current" } });

    let mutation!: Promise<void>;
    await act(async () => { mutation = result.current.setSessionPreference(session, "starred"); });
    useWebStore.setState({ activeProjectPath: "/workspace/other", sessions: [{ id: "ses_other" }] });
    rerender({ projectId: "proj_other" });
    await act(async () => { resolveUpdate(); await mutation; });

    expect(useWebStore.getState()).toMatchObject({ activeProjectPath: "/workspace/other", sessions: [{ id: "ses_other" }] });
  });

  it("clears the archived count when an active catalog reports zero", async () => {
    let section = "";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.includes("/api/resources/projects/proj_current/sessions")) {
        section = url.searchParams.get("section") || "";
        return new Response(JSON.stringify(section === "archived"
          ? { items: [], archivedCount: 4 }
          : { items: [], archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.toggleArchived(); });
    await act(async () => { await result.current.revalidateSessions("/workspace/code-mirror"); });

    expect(section).toBe("active");
    expect(result.current.archivedCount).toBe(0);
    expect(result.current.archivedExpanded).toBe(true);
  });

  it("does not roll back a later successful preference mutation", async () => {
    let rejectFirst!: () => void;
    const first = new Promise<void>((resolve) => { rejectFirst = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_one/preference")) {
        await first;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/sessions/ses_two/preference"))
        return new Response(JSON.stringify({ preference: { state: "starred" }, revision: "2" }), { status: 200 });
      if (url.includes("/api/resources/projects/proj_current/sessions"))
        return catalogResponse([{ id: "ses_two", preferenceState: "starred", directory: "/workspace/code-mirror" }]);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const sessions = [
      { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const },
      { id: "ses_two", directory: "/workspace/code-mirror", preferenceState: "normal" as const },
    ];
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror", sessions });
    const { result } = renderHook(() => catalogHook());

    let firstMutation!: Promise<void>;
    await act(async () => { firstMutation = result.current.setSessionPreference(sessions[0], "archived"); });
    await act(async () => { await result.current.setSessionPreference(sessions[1], "starred"); });
    await act(async () => { rejectFirst(); await firstMutation; });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_two"]);
  });

  it("does not restore a failed preference mutation after project navigation", async () => {
    let rejectMutation!: () => void;
    const pending = new Promise<void>((resolve) => { rejectMutation = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/sessions/ses_one/preference")) {
        await pending;
        return new Response("failed", { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const };
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror", sessions: [session] });
    const { result, rerender } = renderHook(({ projectId }) => catalogHook(projectId), { initialProps: { projectId: "proj_current" } });

    let mutation!: Promise<void>;
    await act(async () => { mutation = result.current.setSessionPreference(session, "archived"); });
    useWebStore.setState({ sessions: [{ id: "ses_other", directory: "/workspace/code-mirror" }] });
    rerender({ projectId: "proj_other" });
    await act(async () => { rejectMutation(); await mutation; });

    expect(useWebStore.getState().sessions.map((item) => item.id)).toEqual(["ses_other"]);
  });

  it("keeps an optimistic preference after the committed mutation cannot revalidate", async () => {
    const setError = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_one/preference"))
        return new Response(JSON.stringify({ revision: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/api/resources/projects/proj_current/sessions"))
        return new Response("unavailable", { status: 500 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const };
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror", sessions: [session] });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError,
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    await act(async () => { await result.current.setSessionPreference(session, "archived"); });

    expect(useWebStore.getState().sessions).toEqual([]);
    expect(nonEmptyErrors(setError)).toEqual([]);
  });

  it("keeps project refresh best-effort by default and rejects in strict mode", async () => {
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/project",
        body: { ok: false, status: 500, error: "agent unavailable", body: null },
      },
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

    let strictError: unknown;
    await act(async () => {
      try {
        await result.current.refreshProjects("dev_1", { throwOnError: true });
      } catch (err) {
        strictError = err;
      }
    });
    expect(strictError).toEqual(expect.objectContaining({ message: expect.stringContaining("agent unavailable") }));
  });

  it("keeps Session loading best-effort by default and rejects in strict mode", async () => {
    mockFetch([
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: false, status: 503, error: "sessions unavailable", body: null } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: false, status: 503, error: "sessions unavailable", body: null } },
    ], { matchByPath: true });
    const setError = vi.fn();
    const { result } = renderHook(() => projectSessionsHook("", setError));

    await act(async () => {
      await result.current.loadSessions();
    });
    expect(setError).toHaveBeenCalledWith(expect.stringContaining("sessions unavailable"));
    expect(nonEmptyErrors(setError)).toHaveLength(1);

    let strictError: unknown;
    await act(async () => {
      try {
        await result.current.loadSessions(undefined, { throwOnError: true });
      } catch (err) {
        strictError = err;
      }
    });
    expect(strictError).toEqual(expect.objectContaining({ message: expect.stringContaining("sessions unavailable") }));
    expect(nonEmptyErrors(setError)).toHaveLength(1);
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

  it("extracts createdTime and completedTime into active messages and the session cache", async () => {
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
    expect(useWebStore.getState().messages[0]?.info.createdTime).toBe(1);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_completed"][0]?.info.completedTime).toBe(completed);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_completed"][0]?.info.createdTime).toBe(1);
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

  it("keeps a 600-message active projection and its anchor while revalidating", async () => {
    const messages = Array.from({ length: 600 }, (_, index) => ({ info: { id: `msg_${index}`, createdTime: index }, parts: [] }));
    let resolveMessages!: () => void;
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/message",
      delay: new Promise<void>((resolve) => { resolveMessages = resolve; }),
      body: { ok: true, status: 200, body: [], headers: { "X-Code-Mirror-Anchor-Found": "true" } },
    }], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      messages,
      messageSyncAnchorBySessionKey: { "dev_1:ses_live": "msg_599" },
    });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    expect(useWebStore.getState().messages).toHaveLength(600);
    const request = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}"))).find((body) => body.path === "/session/ses_live/message");
    expect(request?.query).toBe("cmTail=30&cmAfter=msg_599");

    await act(async () => {
      resolveMessages();
      await loading;
    });
    expect(useWebStore.getState().messages).toHaveLength(600);
  });

  it("restores disk messages into the active and keyed caches before revalidating", async () => {
    const key = "dev_1:ses_disk";
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const write = setCachedSessionMessages(key, [{ info: { id: "msg_disk", createdTime: 10 }, parts: [] }]);
    await flushPendingMessageCacheWrites();
    await write;
    cancelPendingMessageCacheAutoPrune();

    let resolveMessages!: () => void;
    const setMessagesLoading = vi.fn();
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_disk/message",
      delay: new Promise<void>((resolve) => { resolveMessages = resolve; }),
      body: { ok: true, status: 200, body: [{ info: { id: "msg_fresh", time: { created: 20 } }, parts: [] }] },
    }], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_disk",
      messages: [],
    });
    const { result } = renderHook(() => projectSessionsHook("ses_disk", vi.fn(), setMessagesLoading));

    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadMessages("ses_disk", { requestDirectory: "/workspace/code-mirror", force: true, scrollToEnd: false }); });
    await vi.waitFor(() => expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_disk"]));
    expect(useWebStore.getState().messagesBySessionKey[key]?.map((message) => message.info.id)).toEqual(["msg_disk"]);
    expect(setMessagesLoading).not.toHaveBeenCalledWith(true);

    await act(async () => {
      resolveMessages();
      await loading;
    });
    await flushPendingMessageCacheWrites();
    await deleteCachedSessionMessages(key);
    cancelPendingMessageCacheAutoPrune();
  });

  it("treats an explicit empty runtime cache as newer than disk", async () => {
    const key = "dev_1:ses_empty";
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const write = setCachedSessionMessages(key, [{ info: { id: "msg_disk", createdTime: 10 }, parts: [] }]);
    await flushPendingMessageCacheWrites();
    await write;
    cancelPendingMessageCacheAutoPrune();
    const read = vi.spyOn(messageCacheDb, "getCachedSessionMessages");

    let resolveMessages!: () => void;
    const setMessagesLoading = vi.fn();
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_empty/message",
      delay: new Promise<void>((resolve) => { resolveMessages = resolve; }),
      body: { ok: true, status: 200, body: [] },
    }], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_empty",
      messages: [],
      messagesBySessionKey: { [key]: [] },
    });
    const { result } = renderHook(() => projectSessionsHook("ses_empty", vi.fn(), setMessagesLoading));

    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadMessages("ses_empty", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    expect(useWebStore.getState().messages).toEqual([]);
    expect(setMessagesLoading).toHaveBeenCalledWith(true);
    expect(read).not.toHaveBeenCalled();

    await act(async () => {
      resolveMessages();
      await loading;
    });
    await flushPendingMessageCacheWrites();
    await deleteCachedSessionMessages(key);
    cancelPendingMessageCacheAutoPrune();
  });

  it("merges disk history with SSE updates that arrive while IndexedDB restores", async () => {
    const key = "dev_1:ses_restore_race";
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const write = setCachedSessionMessages(key, [{ info: { id: "msg_disk", createdTime: 10 }, parts: [{ id: "part_disk", type: "text", text: "disk" }] }]);
    await flushPendingMessageCacheWrites();
    await write;
    cancelPendingMessageCacheAutoPrune();
    const originalRead = messageCacheDb.getCachedSessionMessages;
    const read = vi.spyOn(messageCacheDb, "getCachedSessionMessages");
    let releaseRead!: () => void;
    const readDelay = new Promise<void>((resolve) => { releaseRead = resolve; });
    read.mockImplementation(async (cacheKey) => {
      const reading = originalRead(cacheKey);
      await readDelay;
      return reading;
    });

    let resolveMessages!: () => void;
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_restore_race/message",
      delay: new Promise<void>((resolve) => { resolveMessages = resolve; }),
      body: { ok: true, status: 200, body: [{ info: { id: "msg_disk", time: { created: 10 } }, parts: [{ id: "part_disk", type: "text", text: "disk" }] }] },
    }], { matchByPath: true });
    useWebStore.setState({ activeProjectPath: "/workspace/code-mirror", selectedDeviceId: "dev_1", selectedSessionId: "ses_restore_race", messages: [] });
    const { result } = renderHook(() => projectSessionsHook("ses_restore_race"));

    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadMessages("ses_restore_race", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    act(() => {
      useWebStore.getState().setSessionMessageCache(key, [
        { info: { id: "msg_disk", createdTime: 10, role: "assistant" }, parts: [{ id: "part_disk", type: "text", text: "disk" }, { id: "part_sse", type: "text", text: "sse" }] },
        { info: { id: "msg_sse", createdTime: 20 }, parts: [] },
      ]);
      useWebStore.getState().setMessages(useWebStore.getState().messagesBySessionKey[key]);
      releaseRead();
    });
    await vi.waitFor(() => expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_disk", "msg_sse"]));

    await act(async () => {
      resolveMessages();
      await loading;
    });
    expect(useWebStore.getState().messagesBySessionKey[key]?.map((message) => message.info.id)).toEqual(["msg_disk", "msg_sse"]);
    expect(useWebStore.getState().messagesBySessionKey[key]?.[0]?.info.role).toBe("assistant");
    expect(useWebStore.getState().messagesBySessionKey[key]?.[0]?.parts.some((part) => part.id === "part_sse" && part.text === "sse")).toBe(true);
    await flushPendingMessageCacheWrites();
    await deleteCachedSessionMessages(key);
    cancelPendingMessageCacheAutoPrune();
  });

  it("applies disk history merged with SSE updates after switching to a non-active session", async () => {
    const key = "dev_1:ses_switched";
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const write = setCachedSessionMessages(key, [{ info: { id: "msg_disk", createdTime: 10 }, parts: [] }]);
    await flushPendingMessageCacheWrites();
    await write;
    cancelPendingMessageCacheAutoPrune();
    const originalRead = messageCacheDb.getCachedSessionMessages;
    const read = vi.spyOn(messageCacheDb, "getCachedSessionMessages");
    let releaseRead!: () => void;
    const readDelay = new Promise<void>((resolve) => { releaseRead = resolve; });
    read.mockImplementation(async (cacheKey) => {
      const reading = originalRead(cacheKey);
      await readDelay;
      return reading;
    });

    let resolveMessages!: () => void;
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_switched/message",
      delay: new Promise<void>((resolve) => { resolveMessages = resolve; }),
      body: { ok: true, status: 200, body: [{ info: { id: "msg_disk", time: { created: 10 } }, parts: [] }] },
    }], { matchByPath: true });
    useWebStore.setState({ activeProjectPath: "/workspace/code-mirror", selectedDeviceId: "dev_1", selectedSessionId: "ses_other", messages: [{ info: { id: "other", createdTime: 1 }, parts: [] }] });
    const { result } = renderHook(() => projectSessionsHook("ses_other"));

    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadMessages("ses_switched", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    act(() => {
      useWebStore.getState().setSessionMessageCache(key, [{ info: { id: "msg_sse", createdTime: 20 }, parts: [] }]);
      releaseRead();
    });
    await vi.waitFor(() => expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_disk", "msg_sse"]));
    expect(useWebStore.getState().messagesBySessionKey[key]?.map((message) => message.info.id)).toEqual(["msg_disk", "msg_sse"]);

    await act(async () => {
      resolveMessages();
      await loading;
    });
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_disk", "msg_sse"]);
    expect(useWebStore.getState().messagesBySessionKey[key]?.map((message) => message.info.id)).toEqual(["msg_disk", "msg_sse"]);
    await flushPendingMessageCacheWrites();
    await deleteCachedSessionMessages(key);
    cancelPendingMessageCacheAutoPrune();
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

  it("uses only a REST-confirmed anchor, not cached or realtime messages", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_other",
      activeProjectPath: "/workspace/code-mirror",
      messages: [{ info: { id: "other-session" }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_live": [
        { info: { id: "cached-newest", createdTime: 20 }, parts: [] },
        { info: { id: "realtime-newest", createdTime: 30 }, parts: [] },
      ] },
    });
    const fetchMock = mockFetch([
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [
        { info: { id: "opaque-z", time: { created: 10 } }, parts: [] },
        { info: { id: "opaque-a", time: { created: 20 } }, parts: [] },
      ] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [], headers: { "X-Code-Mirror-Anchor-Found": "true" } } },
    ], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", silent: true, scrollToEnd: false }); });
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBe("opaque-a");
    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", silent: true, scrollToEnd: false }); });

    const queries = fetchMock.mock.calls.flatMap(([, init]) => {
      const body = JSON.parse(String(init?.body || "{}"));
      return body.path === "/session/ses_live/message" ? [body.query] : [];
    });
    expect(queries).toEqual(["cmTail=30", "cmTail=30&cmAfter=opaque-a"]);
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBe("opaque-a");
  });

  it("retains an anchor for a true empty delta and clears it for an authoritative empty tail", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
      messages: [{ info: { id: "confirmed" }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "confirmed" }, parts: [] }] },
      messageSyncAnchorBySessionKey: { "dev_1:ses_live": "confirmed", "dev_1:ses_other": "other-confirmed" },
    });
    mockFetch([
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [], headers: { "X-Code-Mirror-Anchor-Found": "true" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [], headers: { "X-Code-Mirror-Anchor-Found": "false" } } },
    ], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBe("confirmed");

    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBeUndefined();
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_other"]).toBe("other-confirmed");
  });

  it("retains the sync anchor when the REST request fails", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
      messages: [{ info: { id: "confirmed" }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "confirmed" }, parts: [] }] },
      messageSyncAnchorBySessionKey: { "dev_1:ses_live": "confirmed" },
    });
    mockFetch([
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: false, status: 500, body: null, error: "failed" } },
    ], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });

    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBe("confirmed");
  });

  it.each([
    ["empty", []],
    ["missing the anchor", [{ info: { id: "different" }, parts: [] }]],
  ])("clears an orphan anchor when the restored main-session baseline is %s", async (_label, baseline) => {
    let releaseMessages: (() => void) | undefined;
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
      messages: baseline,
      messagesBySessionKey: { "dev_1:ses_live": baseline },
      messageSyncAnchorBySessionKey: { "dev_1:ses_live": "orphan" },
    });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/message",
      delay: new Promise<void>((resolve) => { releaseMessages = resolve; }),
      body: { ok: true, status: 200, body: [{ info: { id: "fresh-tail" }, parts: [{ id: "p2" }, { id: "p1" }] }] },
    }], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    let loading: Promise<void>;
    await act(async () => {
      loading = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false });
    });

    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBeUndefined();
    const request = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}"))).find((body) => body.path === "/session/ses_live/message");
    expect(request?.query).toBe("cmTail=30");

    await act(async () => {
      releaseMessages?.();
      await loading!;
    });

    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBe("fresh-tail");
    expect(useWebStore.getState().messages[0]?.parts.map((part) => part.id)).toEqual(["p1", "p2"]);
  });

  it("does not change the latest-sync anchor when loading older messages", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
      messages: [{ info: { id: "current", createdTime: 20 }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "current", createdTime: 20 }, parts: [] }] },
      messageSyncAnchorBySessionKey: { "dev_1:ses_live": "confirmed" },
      messageNextCursorBySessionKey: { "dev_1:ses_live": "older-cursor" },
    });
    mockFetch([
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [{ info: { id: "older", time: { created: 10 } }, parts: [] }] } },
    ], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));

    await act(async () => { await result.current.loadOlderMessages("ses_live", { requestDirectory: "/workspace/code-mirror" }); });

    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBe("confirmed");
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
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_live", activeProjectPath: "/workspace/code-mirror", messages: [{ info: { id: "opaque-z" }, parts: [] }, { info: { id: "opaque-a" }, parts: [] }], messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "opaque-z" }, parts: [] }, { info: { id: "opaque-a" }, parts: [] }] }, messageSyncAnchorBySessionKey: { "dev_1:ses_live": "opaque-a" }, messageNextCursorBySessionKey: { "dev_1:ses_live": "keep" } });
    const fetchMock = mockFetch([{ path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_live/message", body: { ok: true, status: 200, body: [{ info: { id: "opaque-q" }, parts: [] }, { info: { id: "opaque-b" }, parts: [] }], headers: { "X-Code-Mirror-Anchor-Found": "true" } } }], { matchByPath: true });
    const { result } = renderHook(() => projectSessionsHook("ses_live"));
    await act(async () => { await result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["opaque-z", "opaque-a", "opaque-q", "opaque-b"]);
    expect(useWebStore.getState().messageSyncAnchorBySessionKey["dev_1:ses_live"]).toBe("opaque-b");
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

function projectSessionsHook(selectedSessionId = "", setError = vi.fn(), setMessagesLoading = vi.fn()) {
  return useProjectSessions({
    activeProjectPath: "/workspace/code-mirror",
    projectPath: "/workspace/code-mirror",
    preserveMessagesScrollPosition: vi.fn(),
    scrollMessagesToEnd: vi.fn(),
    selectedDeviceId: "dev_1",
    selectedSessionId,
    setBusyAction: vi.fn(),
    setError,
    setMessagesLoading,
    setSessionStatus: vi.fn(),
    refreshPendingPermissions: vi.fn(),
    currentUserId: "user_1",
  });
}

function catalogHook(projectResourceId = "proj_current", setError = vi.fn(), sessionResources: { id: string; deviceId: string }[] = [], currentUserId = "user_1") {
  return useProjectSessions({
    activeProjectPath: "/workspace/code-mirror",
    projectPath: "/workspace/code-mirror",
    preserveMessagesScrollPosition: vi.fn(),
    scrollMessagesToEnd: vi.fn(),
    selectedDeviceId: "dev_1",
    selectedSessionId: "",
    projectResourceId,
    setBusyAction: vi.fn(),
    setError,
    setMessagesLoading: vi.fn(),
    setSessionStatus: vi.fn(),
    refreshPendingPermissions: vi.fn(),
    currentUserId,
    sessionResources,
  });
}

function catalogResponse(items: unknown[]) {
  return new Response(
    JSON.stringify({ items, catalogRevision: "catalog", preferenceRevision: 1, archivedCount: 0, truncated: false }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function nonEmptyErrors(setError: ReturnType<typeof vi.fn>) {
  return setError.mock.calls.filter(([message]) => message);
}

describe("session preference catalog snapshot and replay", () => {
  it("restores active and archived lists, cursors, hasMore, and loading when the mutation fails", async () => {
    let rejectMutation!: (reason?: unknown) => void;
    const pending = new Promise<void>((resolve, reject) => {
      rejectMutation = reject;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_one/preference")) {
        await pending;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const originalSessions = [
      { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 },
      { id: "ses_two", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 90 },
    ];
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: originalSessions,
      sessionsByProjectKey: { "dev_1:/workspace/code-mirror": originalSessions },
      hasOlderSessionsByProjectKey: { "dev_1:/workspace/code-mirror": true },
    });
    const setError = vi.fn();
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError,
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const };

    let mutation!: Promise<void>;
    await act(async () => {
      mutation = result.current.setSessionPreference(session, "starred");
    });
    const optimistic = useWebStore.getState().sessions;
    expect(optimistic.find((s) => s.id === "ses_one")?.preferenceState).toBe("starred");
    expect(result.current.archivedSessions).toEqual([]);
    expect(result.current.archivedCount).toBe(0);

    await act(async () => {
      rejectMutation(new Error("boom"));
      await mutation.catch(() => undefined);
    });

    const restored = useWebStore.getState().sessions;
    expect(restored.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:normal", "ses_two:normal"]);
    expect(result.current.archivedSessions).toEqual([]);
    expect(result.current.archivedCount).toBe(0);
    expect(result.current.hasOlderSessions).toBe(false);
    expect(result.current.hasOlderArchivedSessions).toBe(false);
    expect(result.current.olderSessionsLoading).toBe(false);
    expect(result.current.archivedLoading).toBe(false);
    expect(nonEmptyErrors(setError)).toHaveLength(1);
  });

  it("restores a populated pagination snapshot when a load more fails before the next page", async () => {
    let resolveLoadMore!: (response: Response) => void;
    let loadMoreStarted = false;
    const initialSessions = Array.from({ length: 30 }, (_, index) => ({
      id: `ses_${index.toString().padStart(2, "0")}`,
      directory: "/workspace/code-mirror",
      preferenceState: "normal" as const,
      lastActivityTime: 1000 - index,
    }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active") && !url.includes("cursor=")) {
        return new Response(JSON.stringify({ items: initialSessions, nextCursor: "more-1", preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("cursor=more-1")) {
        loadMoreStarted = true;
        return new Promise<Response>((resolve) => { resolveLoadMore = resolve; });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: initialSessions,
      sessionsByProjectKey: { "dev_1:/workspace/code-mirror": initialSessions },
      hasOlderSessionsByProjectKey: { "dev_1:/workspace/code-mirror": true },
    });
    const setError = vi.fn();
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError,
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.hasOlderSessions).toBe(true);
    expect(useWebStore.getState().sessions).toHaveLength(30);

    let loadMore: Promise<void>;
    await act(async () => {
      loadMore = result.current.loadMoreSessions();
    });
    await vi.waitFor(() => expect(loadMoreStarted).toBe(true));
    expect(result.current.olderSessionsLoading).toBe(true);

    await act(async () => {
      resolveLoadMore(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
      await loadMore!;
    });

    expect(result.current.olderSessionsLoading).toBe(false);
    expect(result.current.hasOlderSessions).toBe(true);
    expect(useWebStore.getState().sessions).toHaveLength(30);
    expect(useWebStore.getState().sessions[0]?.id).toBe("ses_00");
    expect(nonEmptyErrors(setError)).toHaveLength(1);
  });

  it("commits the queued revision only when both active and archived responses report at least R", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions")) {
        const callCount = fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/resources/projects/proj_current/sessions")).length;
        const preferenceRevision = callCount <= 2 ? 1 : 2;
        const body = JSON.stringify({ items: [], preferenceRevision, archivedCount: 0 });
        return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.toggleArchived(); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });

    await vi.waitFor(() => {
      const urls = fetchMock.mock.calls.map(([input]) => String(input));
      const catalogUrls = urls.filter((url) => url.includes("/api/resources/projects/proj_current/sessions"));
      const activeCalls = catalogUrls.filter((url) => url.includes("section=active"));
      const archivedCalls = catalogUrls.filter((url) => url.includes("section=archived"));
      expect(activeCalls.length).toBeGreaterThanOrEqual(2);
      expect(archivedCalls.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 10000 });
  });

  it("exhausts replay at the maximum attempts and then resets on a newer revision", { timeout: 20000 }, async () => {
    let attempts = 0;
    let activeAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        attempts++;
        activeAttempts++;
        return new Response(JSON.stringify({ items: [], preferenceRevision: 0, archivedCount: 0 }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await vi.waitFor(() => expect(activeAttempts).toBe(5), { timeout: 15000 });
    const exhaustedAttempts = activeAttempts;

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        attempts++;
        activeAttempts++;
        return new Response(JSON.stringify({ items: [], preferenceRevision: 2, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    await vi.waitFor(() => expect(activeAttempts).toBeGreaterThan(exhaustedAttempts), { timeout: 15000 });
  });

  it("invalidates active and pagination request IDs and guards catch/finally paths when the scope changes", async () => {
    let resolveMore!: (response: Response) => void;
    let moreStarted = false;
    const morePending = new Promise<Response>((resolve) => { moreStarted = true; resolveMore = resolve; });
    const initialSessions = Array.from({ length: 30 }, (_, index) => ({
      id: `init_${index.toString().padStart(2, "0")}`,
      directory: "/workspace/code-mirror",
      preferenceState: "normal" as const,
      lastActivityTime: 1000 - index,
    }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active") && !url.includes("cursor=")) {
        return new Response(JSON.stringify({ items: initialSessions, nextCursor: "more-1", preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("cursor=more-1")) {
        return morePending;
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: initialSessions,
      sessionsByProjectKey: { "dev_1:/workspace/code-mirror": initialSessions },
      hasOlderSessionsByProjectKey: { "dev_1:/workspace/code-mirror": true },
    });
    const { result, rerender } = renderHook(({ projectId }) => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: projectId,
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }), { initialProps: { projectId: "proj_current" } });

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.hasOlderSessions).toBe(true);
    expect(useWebStore.getState().sessions).toHaveLength(30);

    await act(async () => {
      rerender({ projectId: "proj_other" });
    });

    let loadMore: Promise<void>;
    await act(async () => {
      loadMore = result.current.loadMoreSessions();
    });
    await vi.waitFor(() => expect(moreStarted).toBe(true));

    await act(async () => {
      resolveMore(new Response(JSON.stringify({ items: [], nextCursor: "" }), { status: 200, headers: { "Content-Type": "application/json" } }));
      await loadMore!;
    });
    expect(result.current.olderSessionsLoading).toBe(false);
    expect(useWebStore.getState().sessions).toHaveLength(30);
    expect(result.current.sessionsRefreshing).toBe(false);
  });

  it("does not clear pending revision R when active reports R but archived reports R-1", async () => {
    let activeCalls = 0;
    let archivedCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeCalls++;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_a", directory: "/workspace/code-mirror" }], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        archivedCalls++;
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.toggleArchived(); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });

    await vi.waitFor(() => expect(activeCalls).toBeGreaterThanOrEqual(2), { timeout: 10000 });

    const catalogUrls = fetchMock.mock.calls.map(([input]) => String(input));
    const activeCatalogUrls = catalogUrls.filter((url) => url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active"));
    expect(activeCatalogUrls.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps pending R alive while active=R but archived=R-1, then clears it once archived reaches R", { timeout: 40000 }, async () => {
    let archivedRevision = 1;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response(
          JSON.stringify({ items: [{ id: "ses_a", directory: "/workspace/code-mirror" }], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: archivedRevision, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.toggleArchived(); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });

    const activeCatalogCount = () =>
      fetchMock.mock.calls.filter(([input]) => {
        const url = String(input);
        return url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active");
      }).length;

    await vi.waitFor(() => expect(activeCatalogCount()).toBeGreaterThanOrEqual(2), { timeout: 10000 });

    const beforeRedundant = activeCatalogCount();
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    await vi.waitFor(() => expect(activeCatalogCount()).toBeGreaterThan(beforeRedundant), { timeout: 10000 });

    archivedRevision = 2;
    await vi.waitFor(() => expect(activeCatalogCount()).toBeGreaterThan(beforeRedundant + 1), { timeout: 15000 });

    let stable = false;
    let lastCount = activeCatalogCount();
    for (let i = 0; i < 6 && !stable; i++) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      const next = activeCatalogCount();
      stable = next === lastCount;
      lastCount = next;
    }
    expect(stable).toBe(true);

    const settled = activeCatalogCount();
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(activeCatalogCount()).toBe(settled);
  });

  it("does not apply a catalog-backed session response after a user switch on the same device and project", async () => {
    let resolveFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => { resolveFirst = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        await firstPending;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_user_a", directory: "/workspace/code-mirror" }], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ userId }) => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
      preferenceUserId: userId,
    }), { initialProps: { userId: "user_a" } });

    let firstLoad: Promise<void>;
    await act(async () => { firstLoad = result.current.loadSessions(); });
    rerender({ userId: "user_b" });
    await act(async () => { resolveFirst(); await firstLoad!; });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual([]);
  });

  it("retains a non-catalog session response when hydration resolves projectResourceId after the response", async () => {
    let resolveSessions!: () => void;
    const sessionsPending = new Promise<void>((resolve) => { resolveSessions = resolve; });
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: sessionsPending,
        body: { ok: true, status: 200, body: [{ id: "ses_dir", title: "Dir session", directory: "/workspace/code-mirror" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ resourceId }) => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: resourceId,
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }), { initialProps: { resourceId: undefined as string | undefined } });

    let load: Promise<void>;
    await act(async () => { load = result.current.loadSessions(); });
    rerender({ resourceId: "proj_resolved" });
    await act(async () => { resolveSessions(); await load!; });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_dir"]);
  });

  it("releases only its own running ownership and schedules the newer pending revision when an older replay completes", { timeout: 20000 }, async () => {
    let resolveFirst!: (response: Response) => void;
    const firstPending = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    let activeCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeCalls++;
        if (activeCalls === 1) return firstPending;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_r2", directory: "/workspace/code-mirror" }], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    expect(activeCalls).toBe(1);

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });

    await act(async () => {
      resolveFirst(new Response(
        JSON.stringify({ items: [{ id: "ses_r1", directory: "/workspace/code-mirror" }], preferenceRevision: 1, archivedCount: 0 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ));
    });

    await vi.waitFor(() => expect(activeCalls).toBeGreaterThanOrEqual(2), { timeout: 10000 });
    await vi.waitFor(() => expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_r2"]), { timeout: 10000 });
  });

  it("re-fetches toward the active committed revision when archives expand and lag behind it", { timeout: 20000 }, async () => {
    let activeRevision = 2;
    let archivedRevision = 1;
    let activeCalls = 0;
    let archivedCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeCalls++;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_a", directory: "/workspace/code-mirror" }], preferenceRevision: activeRevision, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        archivedCalls++;
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: archivedRevision, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });

    let stable = false;
    let lastActive = activeCalls;
    for (let i = 0; i < 8 && !stable; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const next = activeCalls;
      stable = next === lastActive;
      lastActive = next;
    }
    expect(stable).toBe(true);
    const collapsedActiveCalls = activeCalls;

    await act(async () => { await result.current.toggleArchived(); });
    await vi.waitFor(() => expect(archivedCalls).toBeGreaterThanOrEqual(1), { timeout: 10000 });

    archivedRevision = 2;
    await vi.waitFor(() => expect(activeCalls).toBeGreaterThan(collapsedActiveCalls), { timeout: 15000 });

    let settled = false;
    let last = activeCalls;
    for (let i = 0; i < 8 && !settled; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const next = activeCalls;
      settled = next === last;
      last = next;
    }
    expect(settled).toBe(true);
  });

  it("does not restore invalidated request IDs or loading=true when a preference mutation rolls back", async () => {
    let rejectMutation!: (reason?: unknown) => void;
    const pending = new Promise<void>((_resolve, reject) => { rejectMutation = reject; });
    const initialSessions = Array.from({ length: 30 }, (_, index) => ({
      id: `ses_${index.toString().padStart(2, "0")}`,
      directory: "/workspace/code-mirror",
      preferenceState: "normal" as const,
      lastActivityTime: 1000 - index,
    }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_00/preference")) {
        await pending;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response(JSON.stringify({ items: initialSessions, nextCursor: "more-1", preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.hasOlderSessions).toBe(true);

    const session = { id: "ses_00", directory: "/workspace/code-mirror", preferenceState: "normal" as const };
    let mutation!: Promise<void>;
    await act(async () => {
      mutation = result.current.setSessionPreference(session, "starred");
    });
    expect(result.current.olderSessionsLoading).toBe(false);

    await act(async () => {
      rejectMutation(new Error("boom"));
      await mutation.catch(() => undefined);
    });

    expect(result.current.olderSessionsLoading).toBe(false);
    expect(result.current.archivedLoading).toBe(false);
    expect(result.current.hasOlderSessions).toBe(true);
    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(
      initialSessions.map((s) => `${s.id}:normal`),
    );
  });

  it("ignores a non-catalog session response captured under a different preferenceUserId on the same device and directory", async () => {
    let resolveSessions!: () => void;
    const sessionsPending = new Promise<void>((resolve) => { resolveSessions = resolve; });
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: sessionsPending,
        body: { ok: true, status: 200, body: [{ id: "ses_user_a", title: "A", directory: "/workspace/code-mirror" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ userId }) => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
      preferenceUserId: userId,
    }), { initialProps: { userId: "user_a" as string | undefined } });

    let load: Promise<void>;
    await act(async () => { load = result.current.loadSessions(); });
    rerender({ userId: "user_b" });
    await act(async () => { resolveSessions(); await load!; });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual([]);
  });

  it("records an exhausted revision high-water mark and only a strictly newer revision starts another batch", { timeout: 30000 }, async () => {
    let activeAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeAttempts++;
        return new Response(JSON.stringify({ items: [], preferenceRevision: 0, archivedCount: 0 }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await vi.waitFor(() => expect(activeAttempts).toBe(5), { timeout: 15000 });
    const exhausted = activeAttempts;

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(activeAttempts).toBe(exhausted);

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeAttempts++;
        return new Response(JSON.stringify({ items: [{ id: "ses_r2", directory: "/workspace/code-mirror" }], preferenceRevision: 2, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    await vi.waitFor(() => expect(activeAttempts).toBeGreaterThan(exhausted), { timeout: 15000 });
    await vi.waitFor(() => expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_r2"]), { timeout: 10000 });
  });
});

describe("preference replay backoff with fake timers", () => {
  function failingThenRecoveringCatalogHook(successAfter: number) {
    let activeAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeAttempts++;
        if (activeAttempts <= successAfter) {
          return new Response("unavailable", { status: 500 });
        }
        return new Response(
          JSON.stringify({ items: [{ id: "ses_recovered", directory: "/workspace/code-mirror" }], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const hook = renderHook(() => catalogHook());
    return {
      activeAttempts: () => activeAttempts,
      fetchMock,
      hook,
    };
  }

  it("keeps replaying past five failures and commits once the catalog recovers", async () => {
    vi.useFakeTimers();
    const { activeAttempts, hook } = failingThenRecoveringCatalogHook(6);
    const { result } = hook;

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 2); });
    await act(async () => { await Promise.resolve(); });
    expect(activeAttempts()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(activeAttempts()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(activeAttempts()).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(activeAttempts()).toBe(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(activeAttempts()).toBe(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(activeAttempts()).toBe(6);
    await act(async () => { await vi.advanceTimersByTimeAsync(3200); });
    await act(async () => { await Promise.resolve(); });
    expect(activeAttempts()).toBe(7);
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_recovered"]);
  });

  it("does not hot-loop: failures are spaced by capped exponential backoff", async () => {
    vi.useFakeTimers();
    const { activeAttempts, hook } = failingThenRecoveringCatalogHook(Number.MAX_SAFE_INTEGER);
    const { result } = hook;

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await act(async () => { await Promise.resolve(); });
    expect(activeAttempts()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(99); });
    expect(activeAttempts()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(activeAttempts()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    expect(activeAttempts()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(activeAttempts()).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(399); });
    expect(activeAttempts()).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(activeAttempts()).toBe(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(799); });
    expect(activeAttempts()).toBe(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(activeAttempts()).toBe(5);
  });

  it("a newer revision resets the backoff and replays immediately", async () => {
    vi.useFakeTimers();
    let activeAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeAttempts++;
        if (activeAttempts < 3) {
          return new Response("unavailable", { status: 500 });
        }
        return new Response(
          JSON.stringify({ items: [{ id: "ses_r3", directory: "/workspace/code-mirror" }], preferenceRevision: 3, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await act(async () => { await Promise.resolve(); });
    expect(activeAttempts).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(activeAttempts).toBe(2);

    // A newer revision arriving while backed off clears the pending timer and
    // replays immediately instead of waiting out the exponential backoff.
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 3); });
    await act(async () => { await Promise.resolve(); });
    expect(activeAttempts).toBe(3);
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_r3"]);
  });

  it("stops replaying on scope change and ignores revisions for other devices", async () => {
    vi.useFakeTimers();
    let activeAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeAttempts++;
        return new Response("unavailable", { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ projectId }) => catalogHook(projectId), { initialProps: { projectId: "proj_current" } });

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_9", "proj_current", 1); });
    await act(async () => { await Promise.resolve(); });
    expect(activeAttempts).toBe(1);

    rerender({ projectId: "proj_other" });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(activeAttempts).toBe(1);
  });

  it("stops replaying after unmount and does not issue further requests", async () => {
    vi.useFakeTimers();
    const { activeAttempts, hook } = failingThenRecoveringCatalogHook(Number.MAX_SAFE_INTEGER);
    const { result } = hook;

    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await act(async () => { await Promise.resolve(); });
    expect(activeAttempts()).toBe(1);

    hook.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(activeAttempts()).toBe(1);
  });
});

describe("useProjectSessions archive expansion, mutation revalidation, user guards, and unmount", () => {
  it("reloads archives when an expanded archive panel collapses before the active refresh resolves", async () => {
    let resolveActive!: () => void;
    const activePending = new Promise<void>((resolve) => { resolveActive = resolve; });
    let activeCalls = 0;
    let archivedCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeCalls++;
        if (activeCalls === 1) await activePending;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_a", directory: "/workspace/code-mirror" }], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        archivedCalls++;
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.toggleArchived(); });
    expect(result.current.archivedExpanded).toBe(true);

    await act(async () => {
      void result.current.refreshSessionPreferences("dev_1", "proj_current", 2);
    });
    await act(async () => {
      result.current.toggleArchived();
    });
    expect(result.current.archivedExpanded).toBe(false);

    await act(async () => { resolveActive(); });
    await vi.waitFor(() => expect(activeCalls).toBeGreaterThanOrEqual(1), { timeout: 5000 });

    const archivedAfterCollapse = archivedCalls;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(archivedAfterCollapse).toBe(archivedCalls);
  });

  it("does not fetch archives or block the active apply when the archive panel collapses during a session load", async () => {
    let resolveActive!: () => void;
    const activePending = new Promise<void>((resolve) => { resolveActive = resolve; });
    let activeCalls = 0;
    let archivedCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeCalls++;
        if (activeCalls === 2) await activePending;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_active", directory: "/workspace/code-mirror" }], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        archivedCalls++;
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.archivedExpanded).toBe(false);

    await act(async () => { await result.current.toggleArchived(); });
    expect(result.current.archivedExpanded).toBe(true);
    const archivedCallsAfterExpand = archivedCalls;

    let load!: Promise<void>;
    await act(async () => { load = result.current.loadSessions(); });
    await act(async () => { result.current.toggleArchived(); });
    expect(result.current.archivedExpanded).toBe(false);

    await act(async () => { resolveActive(); await load; });

    expect(useWebStore.getState().sessions.map((s) => s.id)).toEqual(["ses_active"]);
    expect(archivedCalls).toBe(archivedCallsAfterExpand);
  });

  it("does not restore a stale project cache over a committed optimistic preference during revalidation", async () => {
    let resolveCatalog!: () => void;
    const catalogPending = new Promise<void>((resolve) => { resolveCatalog = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_one/preference")) {
        return new Response(JSON.stringify({ revision: 2 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        await catalogPending;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_two", directory: "/workspace/code-mirror" }], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const };
    const staleCache = [{ id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const }];
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: [session],
      sessionsByProjectKey: { "dev_1:/workspace/code-mirror": staleCache },
      selectedSessionIdByProjectKey: { "dev_1:/workspace/code-mirror": "ses_one" },
      selectedSessionId: "ses_one",
    });
    const { result } = renderHook(() => catalogHook());

    let mutation!: Promise<void>;
    await act(async () => { mutation = result.current.setSessionPreference(session, "starred"); });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:starred"]);

    await act(async () => { resolveCatalog(); await mutation; });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_two:normal"]);
    const calls = fetchMock.mock.calls as unknown as Array<[unknown, RequestInit | undefined]>;
    const cacheRestoreLogs = calls.some(([, init]) =>
      String(init?.body || "").includes("frontend project sessions cache restored"),
    );
    expect(cacheRestoreLogs).toBe(false);
  });

  it("keeps committed optimistic state and queues a replay retry when post-mutation revalidation fails", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_one/preference")) {
        return new Response(JSON.stringify({ revision: 2 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        attempts++;
        if (attempts === 1) return new Response("unavailable", { status: 500 });
        return new Response(
          JSON.stringify({ items: [{ id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "starred" }], preferenceRevision: 2, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const };
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror", sessions: [session] });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.setSessionPreference(session, "starred"); });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:starred"]);

    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2), { timeout: 15000 });
    await vi.waitFor(() => expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:starred"]), { timeout: 10000 });
  });

  it("ignores a non-catalog loadSessions response captured under an undefined user after the user becomes defined", async () => {
    let resolveSessions!: () => void;
    const sessionsPending = new Promise<void>((resolve) => { resolveSessions = resolve; });
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: sessionsPending,
        body: { ok: true, status: 200, body: [{ id: "ses_anon", title: "Anon", directory: "/workspace/code-mirror" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ userId }) => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
      preferenceUserId: userId,
    }), { initialProps: { userId: undefined as string | undefined } });

    let load: Promise<void>;
    await act(async () => { load = result.current.loadSessions(); });
    rerender({ userId: "user_signed_in" });
    await act(async () => { resolveSessions(); await load!; });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual([]);
  });

  it("ignores a non-catalog revalidateSessions response captured under one user after the user changes", async () => {
    let resolveSessions!: () => void;
    const sessionsPending = new Promise<void>((resolve) => { resolveSessions = resolve; });
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: sessionsPending,
        body: { ok: true, status: 200, body: [{ id: "ses_user_a", title: "A", directory: "/workspace/code-mirror" }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, rerender } = renderHook(({ userId }) => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
      preferenceUserId: userId,
    }), { initialProps: { userId: "user_a" as string | undefined } });

    let revalidation: Promise<void>;
    await act(async () => { revalidation = result.current.revalidateSessions("/workspace/code-mirror"); });
    rerender({ userId: "user_b" });
    await act(async () => { resolveSessions(); await revalidation!; });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual([]);
  });

  it("does not mutate the store or call loadSessions after unmount during pagination 409 retry", async () => {
    const initialSessions = Array.from({ length: 30 }, (_, index) => ({
      id: `ses_${index.toString().padStart(2, "0")}`,
      directory: "/workspace/code-mirror",
      preferenceState: "normal" as const,
      lastActivityTime: 1000 - index,
    }));
    let resolveFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => { resolveFirst = resolve; });
    let paginationCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        if (url.includes("cursor=more-1")) {
          paginationCalls++;
          await firstPending;
          return new Response(JSON.stringify({ error: "stale cursor" }), { status: 409 });
        }
        return new Response(
          JSON.stringify({ items: initialSessions, nextCursor: "more-1", preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, unmount } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.hasOlderSessions).toBe(true);

    const sessionsBeforeUnmount = useWebStore.getState().sessions.slice();
    let more!: Promise<void>;
    await act(async () => {
      more = result.current.loadMoreSessions();
    });
    expect(result.current.olderSessionsLoading).toBe(true);
    unmount();
    await act(async () => { resolveFirst(); await more.catch(() => undefined); });

    expect(useWebStore.getState().sessions).toEqual(sessionsBeforeUnmount);
    expect(paginationCalls).toBe(1);
    const activeCatalogLoads = fetchMock.mock.calls.filter(([input]) => {
      const url = String(input);
      return url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active");
    }).length;
    expect(activeCatalogLoads).toBe(2);
  });

  it("reloads archived sessions when expanding and the archived revision lags behind active", async () => {
    let activeRevision = 1;
    let archivedRevision = 1;
    let activeCalls = 0;
    let archivedCalls = 0;
    const archivedItems = (revision: number) =>
      revision >= 2
        ? [{ id: "ses_archived_v2", directory: "/workspace/code-mirror", preferenceState: "archived" as const, lastActivityTime: 50 }]
        : [{ id: "ses_archived_v1", directory: "/workspace/code-mirror", preferenceState: "archived" as const, lastActivityTime: 40 }];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        activeCalls++;
        return new Response(
          JSON.stringify({ items: [{ id: "ses_active", directory: "/workspace/code-mirror" }], preferenceRevision: activeRevision, archivedCount: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        archivedCalls++;
        return new Response(
          JSON.stringify({ items: archivedItems(archivedRevision), preferenceRevision: archivedRevision, archivedCount: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(activePreferenceRevisionAfter(result)).toBe(1);

    await act(async () => { await result.current.toggleArchived(); });
    expect(result.current.archivedExpanded).toBe(true);
    expect(result.current.archivedSessions.map((s) => s.id)).toEqual(["ses_archived_v1"]);
    expect(archivedCalls).toBe(1);

    await act(async () => { result.current.toggleArchived(); });
    expect(result.current.archivedExpanded).toBe(false);

    activeRevision = 2;
    archivedRevision = 2;
    await act(async () => { await result.current.loadSessions(); });
    expect(activePreferenceRevisionAfter(result)).toBe(2);

    const archivedCallsBeforeExpand = archivedCalls;
    await act(async () => { await result.current.toggleArchived(); });
    expect(result.current.archivedExpanded).toBe(true);
    expect(archivedCalls).toBeGreaterThan(archivedCallsBeforeExpand);

    await vi.waitFor(() => {
      expect(result.current.archivedSessions.map((s) => s.id)).toEqual(["ses_archived_v2"]);
    });
  });

  it("rolls back two concurrent failed preference mutations on different sessions without cross-contamination", async () => {
    let resolveA!: () => void;
    let resolveB!: () => void;
    const pendingA = new Promise<void>((resolve) => { resolveA = resolve; });
    const pendingB = new Promise<void>((resolve) => { resolveB = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_a/preference")) {
        await pendingA;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/sessions/ses_b/preference")) {
        await pendingB;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const sessions = [
      { id: "ses_a", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 },
      { id: "ses_b", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 90 },
    ];
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions,
      sessionsByProjectKey: { "dev_1:/workspace/code-mirror": sessions },
    });
    const setError = vi.fn();
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError,
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    let mutationA!: Promise<void>;
    let mutationB!: Promise<void>;
    await act(async () => {
      mutationA = result.current.setSessionPreference(sessions[0], "starred");
    });
    await act(async () => {
      mutationB = result.current.setSessionPreference(sessions[1], "starred");
    });

    const optimistic = useWebStore.getState().sessions;
    expect(optimistic.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_a:starred", "ses_b:starred"]);

    await act(async () => {
      resolveA();
      await mutationA.catch(() => undefined);
    });
    const afterA = useWebStore.getState().sessions;
    expect(afterA.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_b:starred", "ses_a:normal"]);

    await act(async () => {
      resolveB();
      await mutationB.catch(() => undefined);
    });
    const afterB = useWebStore.getState().sessions;
    expect(afterB.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_a:normal", "ses_b:normal"]);

    expect(nonEmptyErrors(setError)).toHaveLength(2);
  });

  it("no-ops a second same-session mutation while the first is pending and rolls back the first failure", async () => {
    let resolveFirst!: () => void;
    const pendingFirst = new Promise<void>((resolve) => { resolveFirst = resolve; });
    let preferenceCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_one/preference")) {
        preferenceCalls++;
        await pendingFirst;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const };
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: [session],
    });
    const { result } = renderHook(() => catalogHook());

    let firstMutation!: Promise<void>;
    await act(async () => {
      firstMutation = result.current.setSessionPreference(session, "starred");
    });
    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:starred"]);

    await act(async () => {
      await result.current.setSessionPreference({ ...session, preferenceState: "starred" }, "archived");
    });

    expect(preferenceCalls).toBe(1);
    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:starred"]);

    await act(async () => {
      resolveFirst();
      await firstMutation.catch(() => undefined);
    });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:normal"]);
  });

  it("restores a collapsed-archive session to active when the archive mutation fails", async () => {
    let rejectMutation!: (reason?: unknown) => void;
    const pending = new Promise<void>((_resolve, reject) => { rejectMutation = reject; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_one/preference")) {
        await pending;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const session = { id: "ses_one", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 };
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: [session],
      sessionsByProjectKey: { "dev_1:/workspace/code-mirror": [session] },
    });
    const { result } = renderHook(() => catalogHook());

    let mutation!: Promise<void>;
    await act(async () => {
      mutation = result.current.setSessionPreference(session, "archived");
    });
    expect(useWebStore.getState().sessions).toEqual([]);
    expect(result.current.archivedSessions).toEqual([]);
    expect(result.current.archivedCount).toBe(1);

    await act(async () => {
      rejectMutation(new Error("boom"));
      await mutation.catch(() => undefined);
    });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_one:normal"]);
    expect(result.current.archivedCount).toBe(0);
  });

  it.each([
    ["archive fails first, then unarchive", "archiveFirst" as const],
    ["unarchive fails first, then archive", "unarchiveFirst" as const],
  ])("adjusts archivedCount by each mutation's optimistic delta when concurrent archive/unarchive both fail (%s)", async (_label, order) => {
    let resolveArchive!: () => void;
    let resolveUnarchive!: () => void;
    const archivePending = new Promise<void>((resolve) => { resolveArchive = resolve; });
    const unarchivePending = new Promise<void>((resolve) => { resolveUnarchive = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_active/preference")) {
        await archivePending;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/sessions/ses_archived/preference")) {
        await unarchivePending;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions")) {
        return new Response(JSON.stringify({ items: [{ id: "ses_active", directory: "/workspace/code-mirror", preferenceState: "normal" }], preferenceRevision: 1, archivedCount: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.archivedCount).toBe(1);
    expect(useWebStore.getState().sessions.map((s) => s.id)).toEqual(["ses_active"]);

    const activeSession = { id: "ses_active", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 };
    const archivedSession = { id: "ses_archived", directory: "/workspace/code-mirror", preferenceState: "archived" as const, lastActivityTime: 50 };

    let archive!: Promise<void>;
    let unarchive!: Promise<void>;
    await act(async () => {
      archive = result.current.setSessionPreference(activeSession, "archived");
    });
    await act(async () => {
      unarchive = result.current.setSessionPreference(archivedSession, "normal");
    });
    expect(result.current.archivedCount).toBe(1);

    await act(async () => {
      if (order === "archiveFirst") {
        resolveArchive();
        await archive.catch(() => undefined);
        resolveUnarchive();
        await unarchive.catch(() => undefined);
      } else {
        resolveUnarchive();
        await unarchive.catch(() => undefined);
        resolveArchive();
        await archive.catch(() => undefined);
      }
    });

    expect(result.current.archivedCount).toBe(1);
    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_active:normal"]);
    expect(result.current.archivedSessions).toEqual([]);
  });

  it("keeps the archived count unchanged when an idempotent archive mutation fails", async () => {
    let rejectMutation!: (reason?: unknown) => void;
    const pending = new Promise<void>((_resolve, reject) => { rejectMutation = reject; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_arch/preference")) {
        await pending;
        return new Response("failed", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const setError = vi.fn();
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      projectResourceId: "proj_current",
      setBusyAction: vi.fn(),
      setError,
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
      refreshPendingPermissions: vi.fn(),
    }));

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.archivedCount).toBe(1);

    const archivedSession = { id: "ses_arch", directory: "/workspace/code-mirror", preferenceState: "archived" as const, lastActivityTime: 50 };
    let mutation!: Promise<void>;
    await act(async () => {
      mutation = result.current.setSessionPreference(archivedSession, "archived");
    });
    expect(result.current.archivedCount).toBe(1);

    await act(async () => {
      rejectMutation(new Error("boom"));
      await mutation.catch(() => undefined);
    });

    expect(result.current.archivedCount).toBe(1);
    expect(useWebStore.getState().sessions).toEqual([]);
    expect(nonEmptyErrors(setError)).toHaveLength(1);
  });

  it("clears a stale pagination cursor and keeps load more disabled when the 409 first-page reload fails", async () => {
    const initialSessions = Array.from({ length: 30 }, (_, index) => ({
      id: `ses_${index.toString().padStart(2, "0")}`,
      directory: "/workspace/code-mirror",
      preferenceState: "normal" as const,
      lastActivityTime: 1000 - index,
    }));
    let noCursorLoads = 0;
    const staleMore1: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        if (url.includes("cursor=more-1")) {
          staleMore1.push(url);
          return new Response(JSON.stringify({ error: "stale cursor" }), { status: 409 });
        }
        if (url.includes("cursor=")) {
          return new Response(JSON.stringify({ error: "unexpected cursor" }), { status: 500 });
        }
        noCursorLoads++;
        if (noCursorLoads === 1) {
          return new Response(JSON.stringify({ items: initialSessions, nextCursor: "more-1", preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("unavailable", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.hasOlderSessions).toBe(true);
    expect(useWebStore.getState().sessions).toHaveLength(30);

    await act(async () => { await result.current.loadMoreSessions(); });
    expect(staleMore1).toHaveLength(1);
    expect(result.current.hasOlderSessions).toBe(false);
    expect(useWebStore.getState().sessions).toHaveLength(30);

    const sessionsAfter409 = useWebStore.getState().sessions.slice();
    await act(async () => { await result.current.loadMoreSessions(); });
    expect(staleMore1).toHaveLength(1);
    expect(result.current.hasOlderSessions).toBe(false);
    expect(useWebStore.getState().sessions).toEqual(sessionsAfter409);
  });

  it("restores pagination with a fresh cursor after a successful 409 first-page reload", async () => {
    const initialSessions = Array.from({ length: 30 }, (_, index) => ({
      id: `ses_${index.toString().padStart(2, "0")}`,
      directory: "/workspace/code-mirror",
      preferenceState: "normal" as const,
      lastActivityTime: 1000 - index,
    }));
    let noCursorLoads = 0;
    const staleMore1: string[] = [];
    const more2: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        if (url.includes("cursor=more-1")) {
          staleMore1.push(url);
          return new Response(JSON.stringify({ error: "stale cursor" }), { status: 409 });
        }
        if (url.includes("cursor=more-2")) {
          more2.push(url);
          return new Response(JSON.stringify({ items: [{ id: "ses_more_page2", directory: "/workspace/code-mirror" }], nextCursor: "", preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("cursor=")) {
          return new Response(JSON.stringify({ error: "unexpected cursor" }), { status: 500 });
        }
        noCursorLoads++;
        const items = noCursorLoads === 1 ? initialSessions : [{ id: "ses_refreshed", directory: "/workspace/code-mirror" }];
        const nextCursor = noCursorLoads === 1 ? "more-1" : "more-2";
        return new Response(JSON.stringify({ items, nextCursor, preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.hasOlderSessions).toBe(true);
    expect(useWebStore.getState().sessions).toHaveLength(30);

    await act(async () => { await result.current.loadMoreSessions(); });
    expect(staleMore1).toHaveLength(1);
    expect(result.current.hasOlderSessions).toBe(true);
    expect(useWebStore.getState().sessions.map((s) => s.id)).toEqual(["ses_refreshed"]);

    await act(async () => { await result.current.loadMoreSessions(); });
    expect(more2).toHaveLength(1);
    expect(useWebStore.getState().sessions.map((s) => s.id)).toEqual(["ses_refreshed", "ses_more_page2"]);
    expect(result.current.hasOlderSessions).toBe(false);
  });

  describe("incomplete catalog handling", () => {
    it("preserves cached sessions, surfaces an error, and blocks auto-load when the initial catalog is truncated without a cursor", async () => {
      const setError = vi.fn();
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
          return new Response(JSON.stringify({ items: [{ id: "ses_incomplete", directory: "/workspace/code-mirror" }], preferenceRevision: 1, archivedCount: 0, truncated: true }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
          return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const cachedSessions = [{ id: "ses_cached", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 200 }];
      useWebStore.setState({
        selectedDeviceId: "dev_1",
        activeProjectPath: "/workspace/code-mirror",
        sessions: cachedSessions,
        sessionsByProjectKey: { "dev_1:/workspace/code-mirror": cachedSessions },
        hasOlderSessionsByProjectKey: { "dev_1:/workspace/code-mirror": true },
      });
      const { result } = renderHook(() => catalogHook("proj_current", setError, [{ id: "ses_cached", deviceId: "dev_1" }]));
      await act(async () => { await result.current.loadSessions(); });
      expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_cached"]);
      expect(result.current.hasOlderSessions).toBe(true);
      expect(result.current.incompleteActive).toBe(true);
      expect(nonEmptyErrors(setError).length).toBeGreaterThan(0);
      const catalogRequests = () =>
        fetchMock.mock.calls.filter(([input]) => String(input).includes("/api/resources/projects/proj_current/sessions") && String(input).includes("section=active")).length;
      const requestCount = catalogRequests();
      await act(async () => { await result.current.loadMoreSessions(); });
      await act(async () => { await result.current.loadMoreSessions(); });
      expect(catalogRequests()).toBe(requestCount);
    });

    it("makes one automatic pagination attempt, blocks the sentinel, and recovers after a manual full refresh", async () => {
      const setError = vi.fn();
      const initialSessions = Array.from({ length: 30 }, (_, index) => ({
        id: `ses_${index.toString().padStart(2, "0")}`,
        directory: "/workspace/code-mirror",
        preferenceState: "normal" as const,
        lastActivityTime: 1000 - index,
      }));
      const completeSessions = Array.from({ length: 30 }, (_, index) => ({
        id: `fresh_${index.toString().padStart(2, "0")}`,
        directory: "/workspace/code-mirror",
        preferenceState: "normal" as const,
        lastActivityTime: 2000 - index,
      }));
      let noCursorLoads = 0;
      let more1Calls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
          if (url.includes("cursor=more-1")) {
            more1Calls++;
            if (more1Calls === 1) {
              return new Response(JSON.stringify({ items: [{ id: "ses_more_incomplete", directory: "/workspace/code-mirror" }], preferenceRevision: 1, archivedCount: 0, truncated: true }), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify({ items: [{ id: "ses_more_complete", directory: "/workspace/code-mirror" }], nextCursor: "", preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          noCursorLoads++;
          const items = noCursorLoads === 1 ? initialSessions : completeSessions;
          const nextCursor = noCursorLoads === 1 ? "more-1" : "more-1";
          return new Response(JSON.stringify({ items, nextCursor, preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
          return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
      const { result } = renderHook(() => catalogHook("proj_current", setError));
      await act(async () => { await result.current.loadSessions(); });
      expect(result.current.hasOlderSessions).toBe(true);
      expect(result.current.incompleteActive).toBe(false);

      await act(async () => { await result.current.loadMoreSessions(); });
      expect(more1Calls).toBe(1);
      expect(result.current.hasOlderSessions).toBe(true);
      expect(result.current.incompleteActive).toBe(true);
      expect(useWebStore.getState().sessions).toHaveLength(30);
      expect(useWebStore.getState().sessions.some((session) => session.id === "ses_more_incomplete")).toBe(false);
      expect(nonEmptyErrors(setError).length).toBeGreaterThan(0);

      await act(async () => { await result.current.loadMoreSessions(); });
      await act(async () => { await result.current.loadMoreSessions(); });
      expect(more1Calls).toBe(1);

      await act(async () => { await result.current.loadSessions(); });
      expect(result.current.incompleteActive).toBe(false);
      expect(result.current.hasOlderSessions).toBe(true);
      expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(completeSessions.map((session) => session.id));

      await act(async () => { await result.current.loadMoreSessions(); });
      expect(more1Calls).toBe(2);
      expect(useWebStore.getState().sessions.some((session) => session.id === "ses_more_complete")).toBe(true);
      expect(result.current.hasOlderSessions).toBe(false);
      expect(result.current.incompleteActive).toBe(false);
    });

    it("keeps hasOlderArchivedSessions true and blocks archived auto-load when an archived catalog is truncated without a cursor", async () => {
      const setError = vi.fn();
      const archivedFirst = Array.from({ length: 30 }, (_, index) => ({
        id: `ses_arch_${index.toString().padStart(2, "0")}`,
        directory: "/workspace/code-mirror",
        preferenceState: "archived" as const,
        lastActivityTime: 100 - index,
      }));
      let arch1Calls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
          return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 30 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
          if (url.includes("cursor=arch-1")) {
            arch1Calls++;
            if (arch1Calls === 1) {
              return new Response(JSON.stringify({ items: [{ id: "ses_arch_incomplete", directory: "/workspace/code-mirror" }], preferenceRevision: 1, archivedCount: 30, truncated: true }), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify({ items: [{ id: "ses_arch_complete", directory: "/workspace/code-mirror" }], nextCursor: "", preferenceRevision: 1, archivedCount: 30 }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          return new Response(JSON.stringify({ items: archivedFirst, nextCursor: "arch-1", preferenceRevision: 1, archivedCount: 30 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
      const { result } = renderHook(() => catalogHook("proj_current", setError));
      await act(async () => { await result.current.loadSessions(); });
      await act(async () => { await result.current.toggleArchived(); });
      expect(result.current.hasOlderArchivedSessions).toBe(true);
      expect(result.current.incompleteArchived).toBe(false);

      await act(async () => { await result.current.loadMoreArchivedSessions(); });
      expect(arch1Calls).toBe(1);
      expect(result.current.hasOlderArchivedSessions).toBe(true);
      expect(result.current.incompleteArchived).toBe(true);
      expect(result.current.archivedSessions).toHaveLength(30);
      expect(result.current.archivedSessions.some((session) => session.id === "ses_arch_incomplete")).toBe(false);
      expect(nonEmptyErrors(setError).length).toBeGreaterThan(0);

      await act(async () => { await result.current.loadMoreArchivedSessions(); });
      await act(async () => { await result.current.loadMoreArchivedSessions(); });
      expect(arch1Calls).toBe(1);

      await act(async () => { await result.current.loadSessions(); });
      expect(result.current.incompleteArchived).toBe(false);

      await act(async () => { await result.current.loadMoreArchivedSessions(); });
      expect(arch1Calls).toBe(2);
      expect(result.current.archivedSessions.some((session) => session.id === "ses_arch_complete")).toBe(true);
    });
  });

  it("keeps an optimistic star ordered ahead of normal sessions when revalidation fails", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_low/preference")) {
        return new Response(JSON.stringify({ revision: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response("unavailable", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: [
        { id: "ses_high", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 },
        { id: "ses_low", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 90 },
      ],
    });
    const { result } = renderHook(() => catalogHook());

    await act(async () => {
      await result.current.setSessionPreference(
        { id: "ses_low", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 90 },
        "starred",
      );
    });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_low:starred", "ses_high:normal"]);
  });

  it("places an optimistically unstarred session by activity when revalidation fails", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_star/preference")) {
        return new Response(JSON.stringify({ revision: 2 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response("unavailable", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: [
        { id: "ses_star", directory: "/workspace/code-mirror", preferenceState: "starred" as const, lastActivityTime: 100 },
        { id: "ses_low", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 90 },
      ],
    });
    const { result } = renderHook(() => catalogHook());

    await act(async () => {
      await result.current.setSessionPreference(
        { id: "ses_star", directory: "/workspace/code-mirror", preferenceState: "starred" as const, lastActivityTime: 100 },
        "normal",
      );
    });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_star:normal", "ses_low:normal"]);
  });

  it("breaks equal-activity optimistic server order with descending session IDs to match Cloud", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/sessions/ses_a/preference")) {
        return new Response(JSON.stringify({ revision: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response("unavailable", { status: 500 });
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      sessions: [
        { id: "ses_a", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 },
        { id: "ses_b", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 },
      ],
    });
    const { result } = renderHook(() => catalogHook());

    await act(async () => {
      await result.current.setSessionPreference(
        { id: "ses_a", directory: "/workspace/code-mirror", preferenceState: "normal" as const, lastActivityTime: 100 },
        "normal",
      );
    });

    expect(useWebStore.getState().sessions.map((s) => `${s.id}:${s.preferenceState}`)).toEqual(["ses_b:normal", "ses_a:normal"]);
  });

  it("does not mutate shared store after unmount when a message load resolves", async () => {
    let resolveMessages!: () => void;
    const messagesPending = new Promise<void>((resolve) => { resolveMessages = resolve; });
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/message",
      delay: messagesPending,
      body: { ok: true, status: 200, body: [{ info: { id: "msg_unmounted" }, parts: [] }] },
    }], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
      messages: [{ info: { id: "msg_before" }, parts: [] }],
    });
    const { result, unmount } = renderHook(() => projectSessionsHook("ses_live"));

    let load: Promise<void>;
    await act(async () => { load = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    unmount();
    await act(async () => { resolveMessages(); await load.catch(() => undefined); });

    expect(useWebStore.getState().messages.map((m) => m.info.id)).toEqual(["msg_before"]);
  });

  it("does not mutate shared store after unmount when a todo load resolves", async () => {
    let resolveTodos!: () => void;
    const todosPending = new Promise<void>((resolve) => { resolveTodos = resolve; });
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/todo",
      delay: todosPending,
      body: { ok: true, status: 200, body: [{ id: "todo_unmounted", content: "should not apply" }] },
    }], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
    });
    const { result, unmount } = renderHook(() => projectSessionsHook("ses_live"));

    let load: Promise<void>;
    await act(async () => { load = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    unmount();
    await act(async () => { resolveTodos(); await load.catch(() => undefined); });

    expect(useWebStore.getState().todosBySessionKey["dev_1:ses_live"]).toBeUndefined();
  });

  it("does not mutate shared store after unmount when a model-limits refresh resolves", async () => {
    let resolveLimits!: () => void;
    const limitsPending = new Promise<void>((resolve) => { resolveLimits = resolve; });
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/cm/model-limits",
      delay: limitsPending,
      body: { ok: true, status: 200, body: { "model_unmounted": { context: 0 } } },
    }], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
      modelLimits: { "model_before": { context: 100 } },
    });
    const { result, unmount } = renderHook(() => projectSessionsHook());

    let refresh: Promise<void>;
    await act(async () => { refresh = result.current.refreshModelLimits("/workspace/code-mirror"); });
    unmount();
    await act(async () => { resolveLimits(); await refresh.catch(() => undefined); });

    expect(useWebStore.getState().modelLimits).toEqual({ "model_before": { context: 100 } });
  });

  it("does not let an in-flight model-limits request repopulate a Pi session", async () => {
    let resolveLimits!: () => void;
    const limitsPending = new Promise<void>((resolve) => { resolveLimits = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/cm/model-limits",
      delay: limitsPending,
      body: { ok: true, status: 200, body: { "open/model": { context: 1000 } } },
    }], { matchByPath: true });
    useWebStore.setState({
      devices: [{ id: "dev_1", name: "Hybrid", backendKind: "hybrid", revoked: false, online: true, createdAt: "" }],
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_open",
      activeProjectPath: "/workspace/code-mirror",
    });
    const { result } = renderHook(() => projectSessionsHook("ses_open"));

    let refresh!: Promise<void>;
    await act(async () => { refresh = result.current.refreshModelLimits("/workspace/code-mirror"); });
    useWebStore.setState({ selectedSessionId: "pis_selected" });
    await act(async () => { await result.current.refreshModelLimits("/workspace/code-mirror"); });
    expect(useWebStore.getState().modelLimits).toEqual({});

    await act(async () => { resolveLimits(); await refresh; });
    expect(useWebStore.getState().modelLimits).toEqual({});
    expect(fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"path":"/cm/model-limits"'))).toHaveLength(1);
  });

  it("does not mutate shared store after unmount when an older-messages load resolves", async () => {
    let resolveOlder!: () => void;
    const olderPending = new Promise<void>((resolve) => { resolveOlder = resolve; });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
      messages: [{ info: { id: "msg_current", createdTime: 20 }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "msg_current", createdTime: 20 }, parts: [] }] },
      messageNextCursorBySessionKey: { "dev_1:ses_live": "older-cursor" },
    });
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/message",
      delay: olderPending,
      body: { ok: true, status: 200, body: [{ info: { id: "msg_older_unmounted", time: { created: 10 } }, parts: [] }] },
    }], { matchByPath: true });
    const { result, unmount } = renderHook(() => projectSessionsHook("ses_live"));

    let load: Promise<void>;
    await act(async () => { load = result.current.loadOlderMessages("ses_live", { requestDirectory: "/workspace/code-mirror" }); });
    unmount();
    await act(async () => { resolveOlder(); await load.catch(() => undefined); });

    expect(useWebStore.getState().messages.map((m) => m.info.id)).toEqual(["msg_current"]);
  });

  it("does not mutate shared store after unmount when a projects refresh resolves", async () => {
    let resolveProjects!: () => void;
    const projectsPending = new Promise<void>((resolve) => { resolveProjects = resolve; });
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/project",
      delay: projectsPending,
      body: { ok: true, status: 200, body: [{ id: "proj_unmounted", worktree: "/workspace/unmounted" }] },
    }], { matchByPath: true });
    useWebStore.setState({
      projectsByDeviceId: { dev_1: [{ id: "proj_before", worktree: "/workspace/before" }] },
    });
    const { result, unmount } = renderHook(() => projectSessionsHook());

    let refresh: Promise<void>;
    await act(async () => { refresh = result.current.refreshProjects("dev_1"); });
    unmount();
    await act(async () => { resolveProjects(); await refresh.catch(() => undefined); });

    expect(useWebStore.getState().projectsByDeviceId.dev_1.map((p) => p.worktree)).toEqual(["/workspace/before"]);
  });

  it("aborts the hook-owned session load signal on unmount", async () => {
    let resolveSessions!: () => void;
    const sessionsPending = new Promise<void>((resolve) => { resolveSessions = resolve; });
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session",
        delay: sessionsPending,
        body: { ok: true, status: 200, body: [{ id: "ses_late", directory: "/workspace/code-mirror" }] },
      },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/cm/model-limits",
        body: { ok: true, status: 200, body: {} },
      },
    ], { matchByPath: true });
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, unmount } = renderHook(() => projectSessionsHook());

    let load!: Promise<void>;
    await act(async () => { load = result.current.loadSessions(); });
    const forwarded = forwardedSignal(fetchMock, "/session");
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveSessions(); await load.catch(() => undefined); });
    expect(useWebStore.getState().sessions).toEqual([]);
  });

  it("aborts the hook-owned revalidation signal on unmount", async () => {
    let resolveRevalidation!: () => void;
    const revalidationPending = new Promise<void>((resolve) => { resolveRevalidation = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session",
      delay: revalidationPending,
      body: { ok: true, status: 200, body: [{ id: "ses_reval", directory: "/workspace/code-mirror" }] },
    }], { matchByPath: true });
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, unmount } = renderHook(() => projectSessionsHook());

    let revalidate!: Promise<void>;
    await act(async () => { revalidate = result.current.revalidateSessions("/workspace/code-mirror"); });
    const forwarded = forwardedSignal(fetchMock, "/session");
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveRevalidation(); await revalidate.catch(() => undefined); });
    expect(useWebStore.getState().sessions).toEqual([]);
  });

  it("aborts the hook-owned deferred message load signal on unmount", async () => {
    let resolveMessages!: () => void;
    const messagesPending = new Promise<void>((resolve) => { resolveMessages = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/message",
      delay: messagesPending,
      body: { ok: true, status: 200, body: [{ info: { id: "msg_unmounted" }, parts: [] }] },
    }], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
    });
    const { result, unmount } = renderHook(() => projectSessionsHook("ses_live"));

    let load!: Promise<void>;
    await act(async () => { load = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    const forwarded = forwardedSignal(fetchMock, "/session/ses_live/message");
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveMessages(); await load.catch(() => undefined); });
    expect(useWebStore.getState().messages).toEqual([]);
  });

  it("aborts the hook-owned deferred todo load signal on unmount", async () => {
    let resolveTodos!: () => void;
    const todosPending = new Promise<void>((resolve) => { resolveTodos = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/todo",
      delay: todosPending,
      body: { ok: true, status: 200, body: [{ id: "todo_unmounted", content: "should not apply" }] },
    }], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
    });
    const { result, unmount } = renderHook(() => projectSessionsHook("ses_live"));

    let load!: Promise<void>;
    await act(async () => { load = result.current.loadMessages("ses_live", { requestDirectory: "/workspace/code-mirror", scrollToEnd: false }); });
    const forwarded = forwardedSignal(fetchMock, "/session/ses_live/todo");
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveTodos(); await load.catch(() => undefined); });
    expect(useWebStore.getState().todosBySessionKey["dev_1:ses_live"]).toBeUndefined();
  });

  it("aborts the hook-owned deferred model-limits signal on unmount", async () => {
    let resolveLimits!: () => void;
    const limitsPending = new Promise<void>((resolve) => { resolveLimits = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/cm/model-limits",
      delay: limitsPending,
      body: { ok: true, status: 200, body: { "model_unmounted": { context: 0 } } },
    }], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/code-mirror",
    });
    const { result, unmount } = renderHook(() => projectSessionsHook());

    let refresh!: Promise<void>;
    await act(async () => { refresh = result.current.refreshModelLimits("/workspace/code-mirror"); });
    const forwarded = forwardedSignal(fetchMock, "/cm/model-limits");
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveLimits(); await refresh.catch(() => undefined); });
    expect(useWebStore.getState().modelLimits).toEqual({});
  });

  it("aborts the hook-owned deferred projects signal on unmount", async () => {
    let resolveProjects!: () => void;
    const projectsPending = new Promise<void>((resolve) => { resolveProjects = resolve; });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/project",
      delay: projectsPending,
      body: { ok: true, status: 200, body: [{ id: "proj_unmounted", worktree: "/workspace/unmounted" }] },
    }], { matchByPath: true });
    const { result, unmount } = renderHook(() => projectSessionsHook());

    let refresh!: Promise<void>;
    await act(async () => { refresh = result.current.refreshProjects("dev_1"); });
    const forwarded = forwardedSignal(fetchMock, "/project");
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveProjects(); await refresh.catch(() => undefined); });
    expect(useWebStore.getState().projectsByDeviceId.dev_1).toBeUndefined();
  });

  it("aborts the hook-owned deferred older-messages signal on unmount", async () => {
    let resolveOlder!: () => void;
    const olderPending = new Promise<void>((resolve) => { resolveOlder = resolve; });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_live",
      activeProjectPath: "/workspace/code-mirror",
      messages: [{ info: { id: "msg_current", createdTime: 20 }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_live": [{ info: { id: "msg_current", createdTime: 20 }, parts: [] }] },
      messageNextCursorBySessionKey: { "dev_1:ses_live": "older-cursor" },
    });
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/ses_live/message",
      delay: olderPending,
      body: { ok: true, status: 200, body: [{ info: { id: "msg_older_unmounted", time: { created: 10 } }, parts: [] }] },
    }], { matchByPath: true });
    const { result, unmount } = renderHook(() => projectSessionsHook("ses_live"));

    let load!: Promise<void>;
    await act(async () => { load = result.current.loadOlderMessages("ses_live", { requestDirectory: "/workspace/code-mirror" }); });
    const forwarded = forwardedSignal(fetchMock, "/session/ses_live/message");
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveOlder(); await load.catch(() => undefined); });
    expect(useWebStore.getState().messages.map((m) => m.info.id)).toEqual(["msg_current"]);
  });

  it("aborts the hook-owned deferred active pagination signal on unmount", async () => {
    const initialSessions = Array.from({ length: 30 }, (_, index) => ({
      id: `ses_${index.toString().padStart(2, "0")}`,
      directory: "/workspace/code-mirror",
      preferenceState: "normal" as const,
      lastActivityTime: 1000 - index,
    }));
    let resolveMore!: () => void;
    const morePending = new Promise<void>((resolve) => { resolveMore = resolve; });
    let forwarded: AbortSignal | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        if (url.includes("cursor=more-1")) {
          forwarded = init?.signal as AbortSignal | undefined;
          await new Promise<void>((resolve, reject) => {
            const signal = init?.signal as AbortSignal | undefined;
            if (signal?.aborted) { reject(new DOMException("aborted", "AbortError")); return; }
            signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            morePending.then(resolve);
          });
          return new Response(
            JSON.stringify({ items: [{ id: "ses_more", directory: "/workspace/code-mirror" }], nextCursor: "", preferenceRevision: 1, archivedCount: 0 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ items: initialSessions, nextCursor: "more-1", preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        return new Response(
          JSON.stringify({ items: [], preferenceRevision: 1, archivedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, unmount } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(result.current.hasOlderSessions).toBe(true);

    let more!: Promise<void>;
    await act(async () => { more = result.current.loadMoreSessions(); });
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveMore(); await more.catch(() => undefined); });
    expect(useWebStore.getState().sessions).toHaveLength(30);
  });

  it("aborts the hook-owned deferred archived sessions signal on unmount", async () => {
    let resolveArchived!: () => void;
    const archivedPending = new Promise<void>((resolve) => { resolveArchived = resolve; });
    let forwarded: AbortSignal | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=active")) {
        return new Response(
          JSON.stringify({ items: [{ id: "ses_active", directory: "/workspace/code-mirror" }], preferenceRevision: 1, archivedCount: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/projects/proj_current/sessions") && url.includes("section=archived")) {
        forwarded = init?.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal as AbortSignal | undefined;
          if (signal?.aborted) { reject(new DOMException("aborted", "AbortError")); return; }
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          archivedPending.then(resolve);
        });
        return new Response(
          JSON.stringify({ items: [{ id: "ses_arch", directory: "/workspace/code-mirror", preferenceState: "archived" }], preferenceRevision: 1, archivedCount: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/code-mirror" });
    const { result, unmount } = renderHook(() => catalogHook());

    await act(async () => { await result.current.loadSessions(); });
    expect(useWebStore.getState().sessions.map((s) => s.id)).toEqual(["ses_active"]);

    let toggle!: Promise<void>;
    await act(async () => { toggle = result.current.toggleArchived(); });
    expect(forwarded?.aborted).toBe(false);
    unmount();
    expect(forwarded?.aborted).toBe(true);
    await act(async () => { resolveArchived(); await toggle.catch(() => undefined); });
    expect(useWebStore.getState().sessions.map((s) => s.id)).toEqual(["ses_active"]);
  });
});

function activePreferenceRevisionAfter(result: {
  current: { activePreferenceRevision: string | undefined };
}) {
  const revision = result.current.activePreferenceRevision;
  return revision === undefined ? undefined : Number(revision);
}

function forwardedSignal(
  fetchMock: ReturnType<typeof mockFetch>,
  bodyPath: string,
) {
  const call = fetchMock.mock.calls.find(([, init]) => {
    try {
      return JSON.parse(String(init?.body || "{}")).path === bodyPath;
    } catch {
      return false;
    }
  });
  return call?.[1]?.signal as AbortSignal | undefined;
}
