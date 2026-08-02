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
});
import { useWebStore } from "./store";

afterEach(() => {
  cancelPendingMessageCacheAutoPrune();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
      ({ userId }) => catalogHook("proj_current", userId),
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
    const { result, rerender } = renderHook(({ userId }) => catalogHook("proj_current", userId), { initialProps: { userId: "user_1" } });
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
    const { result, rerender } = renderHook(({ userId }) => catalogHook("proj_current", userId), { initialProps: { userId: "user_1" } });
    let loading!: Promise<void>;
    await act(async () => { loading = result.current.toggleArchived(); });
    rerender({ userId: "user_2" });
    resolveArchived();
    await act(async () => { await loading; });
    expect(result.current.archivedSessions).toEqual([]);
    expect(result.current.archivedCount).toBe(0);
    expect(calls).toEqual(["archived"]);
  });

  it("replays a revision after its refresh fails, then rejects the committed duplicate", async () => {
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
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });
    await act(async () => { await result.current.refreshSessionPreferences("dev_1", "proj_current", 1); });

    expect(attempts).toBe(2);
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_fresh"]);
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
      await readDelay;
      return originalRead(cacheKey);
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
      await readDelay;
      return originalRead(cacheKey);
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

function catalogHook(projectResourceId = "proj_current", currentUserId = "user_1") {
  return useProjectSessions({
    activeProjectPath: "/workspace/code-mirror",
    projectPath: "/workspace/code-mirror",
    preserveMessagesScrollPosition: vi.fn(),
    scrollMessagesToEnd: vi.fn(),
    selectedDeviceId: "dev_1",
    selectedSessionId: "",
    projectResourceId,
    setBusyAction: vi.fn(),
    setError: vi.fn(),
    setMessagesLoading: vi.fn(),
    setSessionStatus: vi.fn(),
    refreshPendingPermissions: vi.fn(),
    currentUserId,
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
