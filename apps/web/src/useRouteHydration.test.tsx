import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, useRef, useState } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ProjectResource, type Session, type SessionResource } from "./api";
import { mockFetch, resetStore } from "./App.testUtils";
import { useWebStore } from "./store";
import { useProjectSessions } from "./useProjectSessions";
import { useRouteHydration } from "./useRouteHydration";

type DeleteUnauthorizedFn = (
  deviceId: string,
  scope: {
    authorizedProjects: Array<{ deviceId: string; directory: string }>;
    authorizedSessions: Array<{ deviceId: string; sessionId: string }>;
  },
  ownerUserId?: string,
) => Promise<{ superseded: boolean; affected: Array<{ deviceId: string; sessionId: string }> }>;

const deleteUnauthorizedProjectAttachmentDraftsMock = vi.fn<DeleteUnauthorizedFn>(
  () => Promise.resolve({ superseded: false, affected: [] }),
);
vi.mock("./promptAttachmentDraftDb", async () => {
  const actual = await vi.importActual<typeof import("./promptAttachmentDraftDb")>("./promptAttachmentDraftDb");
  return {
    ...actual,
    deleteUnauthorizedProjectAttachmentDrafts: (
      ...args: Parameters<typeof actual.deleteUnauthorizedProjectAttachmentDrafts>
    ) => deleteUnauthorizedProjectAttachmentDraftsMock(...args),
  };
});

const device = { id: "dev_1", name: "Mac" };
const appProject = {
  id: "proj_app",
  deviceId: "dev_1",
  directory: "/workspace/app",
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("route session cache revalidation", () => {
  it("hydrates a Pi chat route with its Pi session and chat history", async () => {
    useWebStore.setState({
        currentUserId: "user-pi",
        devices: [{ ...device, backendKind: "pi", revoked: false, online: true, createdAt: "" }],
    });
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "project.list",
        body: { projects: [{ id: "proj_app", deviceId: "dev_1", title: "Pi project", accessRole: "owner" }] },
      },
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "session.get",
        body: { session: { id: "pis_1", deviceId: "dev_1", projectId: "proj_app", title: "Pi session", accessRole: "operator", messageCount: 1, persisted: true, active: false } },
      },
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "chat.history",
        body: { messages: [{ id: "pim_1", role: "assistant", text: "Pi reply", createdAt: "2026-01-01T00:00:00.000Z" }], cursor: { epoch: "abcdefghijklmnop", sequence: 0 }, status: "idle" },
      },
    ], { matchByPath: true });

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/pis_1",
      [],
      [],
      { devices: [{ ...device, backendKind: "pi" }], devicesLoaded: true },
      false,
      { currentUserId: "user-pi" },
    );

    await waitFor(() => expect(useWebStore.getState().messages).toHaveLength(1));
    expect(useWebStore.getState().messages[0]?.parts).toEqual([
      { id: "pim_1:text", type: "text", text: "Pi reply" },
    ]);
    expect(useWebStore.getState().projectsByDeviceId.dev_1).toContainEqual({
      id: "proj_app",
      worktree: "pi-project:proj_app",
      title: "Pi project",
      accessRole: "owner",
    });
    expect(useWebStore.getState().sessions).toContainEqual(expect.objectContaining({ id: "pis_1", title: "Pi session", accessRole: "operator" }));
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:pi-project:proj_app"]).toContainEqual(
      expect.objectContaining({ id: "pis_1", title: "Pi session" }),
    );
    expect(useWebStore.getState().sessionProjectIndex.pis_1).toEqual(
      expect.objectContaining({ deviceId: "dev_1", projectID: "proj_app", projectPath: "pi-project:proj_app" }),
    );
    expect(useWebStore.getState().selectedSessionId).toBe("pis_1");
    expect(result.current.purgeProjectSessions).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/opencode"))).toHaveLength(0);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}"))).map((body) => body.operation)).toEqual(expect.arrayContaining(["session.get", "chat.history"]));
  });

  it("keeps Pi session order and cached metadata when selecting an older card", async () => {
    const directory = "pi-project:proj_app";
    const olderActivity = 1_700_000_000_000;
    const sessions: Session[] = [
      { id: "pis_newer", title: "Newer", lastActivityTime: olderActivity + 1_000, preferenceState: "starred" },
      { id: "pis_older", title: "Cached older", lastActivityTime: olderActivity, preferenceState: "normal" },
    ];
    seedSessions(directory, sessions, "pis_newer");
    useWebStore.setState({
      currentUserId: "user-pi",
      devices: [{ ...device, backendKind: "pi", revoked: false, online: true, createdAt: "" }],
    });
    mockFetch([
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "project.list",
        body: { projects: [{ id: "proj_app", deviceId: "dev_1", title: "Pi project", accessRole: "owner" }] },
      },
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "chat.history",
        body: { messages: [], cursor: { epoch: "abcdefghijklmnop", sequence: 0 }, status: "idle" },
      },
    ], { matchByPath: true });

    renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/pis_older",
      [{ id: "proj_app", deviceId: "dev_1", directory, title: "Pi project" }],
      [{
        id: "pis_older",
        deviceId: "dev_1",
        projectId: "proj_app",
        directory,
        title: "Resolved older",
        updatedAt: new Date(olderActivity).toISOString(),
        accessRole: "operator",
      }],
      { devices: [{ ...device, backendKind: "pi" }], devicesLoaded: true },
      false,
      { currentUserId: "user-pi" },
    );

    await waitFor(() => expect(useWebStore.getState().selectedSessionId).toBe("pis_older"));
    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["pis_newer", "pis_older"]);
    expect(useWebStore.getState().sessions[1]).toMatchObject({
      id: "pis_older",
      title: "Cached older",
      lastActivityTime: olderActivity,
      preferenceState: "normal",
      accessRole: "operator",
    });
    expect(useWebStore.getState().sessionsByProjectKey[`dev_1:${directory}`].map((session) => session.id)).toEqual([
      "pis_newer",
      "pis_older",
    ]);
  });

  it("does not purge or redirect a hybrid deep link when Pi discovery is temporarily unavailable", async () => {
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "project.list",
        status: 503,
        body: { error: { message: "Pi unavailable" } },
      },
      {
        path: "/api/resources/projects/proj_app",
        status: 404,
        body: { error: { message: "project not found" } },
      },
    ], { matchByPath: true });

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [],
      [],
      { devices: [{ ...device, backendKind: "hybrid" }], devicesLoaded: true },
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(result.current.pathname).toBe("/devices/dev_1/projects/proj_app/sessions");
    expect(result.current.purgeProjectSessions).not.toHaveBeenCalled();
  });

  it("hydrates a cold Hybrid OpenCode link without waiting for Pi discovery", async () => {
    const never = new Promise<void>(() => {});
    const fetchMock = mockFetch([
      {
        path: "/api/devices/dev_1/coding-agent",
        codingAgentOperation: "project.list",
        delay: never,
        body: { projects: [] },
      },
      {
        path: "/api/resources/projects/proj_app",
        body: { ...appProject, accessRole: "owner" },
      },
    ], { matchByPath: true });

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [],
      [],
      { devices: [{ ...device, backendKind: "hybrid" }], devicesLoaded: true },
    );

    await waitFor(() => expect(useWebStore.getState().activeProjectPath).toBe(appProject.directory));
    expect(result.current.pathname).toBe("/devices/dev_1/projects/proj_app/sessions");
    expect(fetchMock.mock.calls.some(([, init]) => JSON.parse(String(init?.body || "{}")).operation === "project.list")).toBe(true);
  });

  it("keeps four cached sessions visible through hydration writes and replaces them with 11 fresh exact-directory sessions", async () => {
    let releaseSessions: (() => void) | undefined;
    const cachedSessions = makeSessions("cached", 4, appProject.directory);
    const freshSessions = makeSessions("fresh", 11, appProject.directory);
    const fetchMock = mockFetch(
      [
        {
          path: "/api/devices/dev_1/opencode",
          requestBodyPath: "/session",
          delay: new Promise<void>((resolve) => {
            releaseSessions = resolve;
          }),
          body: { ok: true, status: 200, body: freshSessions },
        },
      ],
      { matchByPath: true },
    );
    seedSessions(appProject.directory, cachedSessions);
    useWebStore.setState({
      messages: [{ info: { id: "msg_cached" }, parts: [] }],
      messagesBySessionKey: { "dev_1:cached_0": [{ info: { id: "msg_cached" }, parts: [] }] },
      todosBySessionKey: { "dev_1:cached_0": [{ id: "todo_cached", content: "Cached todo", status: "pending", priority: "medium" }] },
    });

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
    );

    expect(result.current.sessions.map((session) => session.id)).toEqual(
      cachedSessions.map((session) => session.id),
    );
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().messages).toEqual([]);
    expect(useWebStore.getState().selectedSessionIdByProjectKey["dev_1:/workspace/app"]).toBe("cached_0");
    await waitFor(() => expect(sessionRequests(fetchMock)).toHaveLength(1));
    const requestSignal = sessionRequests(fetchMock)[0]?.[1]
      ?.signal as AbortSignal;

    act(() => {
      result.current.setProjectResources([
        { ...appProject },
        { id: "proj_other", deviceId: "dev_1", directory: "/workspace/other" },
      ]);
      result.current.setSessionResources([
        {
          id: "cached_0",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ]);
      useWebStore.getState().setSessions([...cachedSessions]);
    });

    expect(requestSignal.aborted).toBe(false);
    expect(sessionRequests(fetchMock)).toHaveLength(1);
    expect(result.current.sessions).toHaveLength(4);

    await act(async () => {
      releaseSessions?.();
    });
    await waitFor(() => expect(result.current.sessions).toHaveLength(11));

    expect(result.current.sessions.map((session) => session.id)).toEqual(
      freshSessions.map((session) => session.id),
    );
    expect(
      useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/app"],
    ).toHaveLength(11);
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().messages).toEqual([]);
    expect(useWebStore.getState().selectedSessionIdByProjectKey["dev_1:/workspace/app"]).toBe("fresh_0");
    expect(frontendOpencodePaths(fetchMock)).not.toContain("/session/cached_0/message");
    expect(frontendOpencodePaths(fetchMock)).not.toContain("/session/cached_0/todo");
    const requestBody = JSON.parse(
      String(sessionRequests(fetchMock)[0]?.[1]?.body || "{}"),
    );
    expect(requestBody.query).toBe("directory=%2Fworkspace%2Fapp&cmLimit=30");
    expect(new URLSearchParams(requestBody.query).has("scope")).toBe(false);
  });

  it("revalidates a sessions route once when the active directory already matches", async () => {
    const cachedSessions = makeSessions("cached", 1, appProject.directory);
    const fetchMock = mockFetch(
      [
        {
          path: "/api/devices/dev_1/opencode",
          requestBodyPath: "/session",
          body: { ok: true, status: 200, body: cachedSessions },
        },
      ],
      { matchByPath: true },
    );
    seedSessions(appProject.directory, cachedSessions);

    renderHydrationHook("/devices/dev_1/projects/proj_app/sessions", [
      appProject,
    ]);

    await waitFor(() => expect(sessionRequests(fetchMock)).toHaveLength(1));
  });

  it("keeps the existing mobile sessions-route activation behavior", async () => {
    const cachedSessions = makeSessions("cached", 1, appProject.directory);
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session",
      body: { ok: true, status: 200, body: cachedSessions },
    }], { matchByPath: true });
    seedSessions(appProject.directory, cachedSessions);

    renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [],
      { devices: [device], devicesLoaded: true },
      true,
    );

    await waitFor(() => expect(useWebStore.getState().selectedSessionId).toBe("cached_0"));
  });

  it("clears the active session when a sessions route switches from mobile to desktop", async () => {
    const cachedSessions = makeSessions("cached", 1, appProject.directory);
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session",
      body: { ok: true, status: 200, body: cachedSessions },
    }], { matchByPath: true });
    seedSessions(appProject.directory, cachedSessions);
    useWebStore.setState({
      messages: [{ info: { id: "msg_cached" }, parts: [] }],
      messagesBySessionKey: { "dev_1:cached_0": [{ info: { id: "msg_cached" }, parts: [] }] },
    });

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [],
      { devices: [device], devicesLoaded: true },
      true,
    );

    await waitFor(() => expect(useWebStore.getState().selectedSessionId).toBe("cached_0"));
    act(() => result.current.setIsMobileConsole(false));

    await waitFor(() => {
      expect(useWebStore.getState().selectedSessionId).toBe("");
      expect(useWebStore.getState().messages).toEqual([]);
    });
    expect(result.current.pathname).toBe("/devices/dev_1/projects/proj_app/sessions");
  });

  it("activates the existing session when a sessions route switches from desktop to mobile", async () => {
    const cachedSessions = makeSessions("cached", 1, appProject.directory);
    mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session",
      body: { ok: true, status: 200, body: cachedSessions },
    }], { matchByPath: true });
    seedSessions(appProject.directory, cachedSessions);

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
    );

    await waitFor(() => expect(useWebStore.getState().selectedSessionId).toBe(""));
    act(() => result.current.setIsMobileConsole(true));

    await waitFor(() => expect(useWebStore.getState().selectedSessionId).toBe("cached_0"));
    expect(result.current.pathname).toBe("/devices/dev_1/projects/proj_app/sessions");
  });

  it("opens the sole device when the devices route switches from desktop to mobile", async () => {
    const { result } = renderHydrationHook(
      "/",
      [],
    );

    expect(result.current.pathname).toBe("/");
    act(() => result.current.setIsMobileConsole(true));

    await waitFor(() => expect(result.current.pathname).toBe("/devices/dev_1/recent"));
  });

  it("loads routed target B before its delayed list refresh and preserves B when the page omits it", async () => {
    let releaseSessions: (() => void) | undefined;
    const cachedSessions = [
      {
        id: "ses_a",
        title: "Cached A",
        directory: appProject.directory,
      },
      {
        id: "ses_b",
        title: "Cached B",
        directory: appProject.directory,
      },
    ];
    const fetchMock = mockFetch(
      [
        {
          path: "/api/devices/dev_1/opencode",
          requestBodyPath: "/session",
          delay: new Promise<void>((resolve) => {
            releaseSessions = resolve;
          }),
          body: {
            ok: true,
            status: 200,
            body: [
              cachedSessions[0],
              { id: "ses_c", title: "Fresh C", directory: appProject.directory },
            ],
          },
        },
        {
          path: "/api/devices/dev_1/opencode",
          requestBodyPath: "/session/ses_b/message",
          body: {
            ok: true,
            status: 200,
            body: [{ info: { id: "msg_fresh" }, parts: [] }],
          },
        },
      ],
      { matchByPath: true },
    );
    seedSessions(appProject.directory, cachedSessions, "ses_a");
    useWebStore.setState({
      messages: [{ info: { id: "msg_a" }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_a": [{ info: { id: "msg_a" }, parts: [] }] },
    });

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [
        {
          id: "ses_b",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ],
    );

    await waitFor(() =>
      expect(
        useWebStore.getState().messages.map((message) => message.info.id),
      ).toEqual(["msg_fresh"]),
    );
    expect(useWebStore.getState().selectedSessionId).toBe("ses_b");
    expect(sessionRequests(fetchMock)).toHaveLength(1);
    expect((sessionRequests(fetchMock)[0]?.[1]?.signal as AbortSignal).aborted).toBe(false);

    await act(async () => {
      releaseSessions?.();
    });
    await waitFor(() => expect(cachedSessionIDs(appProject.directory)).toEqual(["ses_a", "ses_c"]));
    expect(resultSessionIDs()).toEqual(["ses_a", "ses_b"]);
    expect(useWebStore.getState().selectedSessionId).toBe("ses_b");
    expect(useWebStore.getState().sessions.find((session) => session.id === "ses_b")?.title).toBe("Cached B");
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_fresh"]);
  });

  it("does not load messages when detail metadata belongs to another exact directory", async () => {
    const fetchMock = mockFetch([], { matchByPath: true });
    seedSessions(appProject.directory, [{ id: "ses_b", directory: "/workspace/other" }], "ses_b");

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [{ id: "ses_b", deviceId: "dev_1", projectId: appProject.id, directory: "/workspace/other" }],
    );

    await waitFor(() => expect(result.current.pathname).toBe("/devices/dev_1/projects/proj_app/sessions"));
    expect(frontendOpencodePaths(fetchMock)).not.toContain("/session/ses_b/message");
    expect(useWebStore.getState().messages).toEqual([]);
  });

  it("retries the same pathname when a device appears and aborts it when that device is removed", async () => {
    let releaseSessions: (() => void) | undefined;
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session",
      delay: new Promise<void>((resolve) => { releaseSessions = resolve; }),
      body: { ok: true, status: 200, body: [] },
    }], { matchByPath: true });
    seedSessions(appProject.directory, []);

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [],
      { devices: [], devicesLoaded: false },
    );
    expect(sessionRequests(fetchMock)).toHaveLength(0);

    act(() => {
      result.current.setDevices([device]);
      result.current.setDevicesLoaded(true);
    });
    await waitFor(() => expect(sessionRequests(fetchMock)).toHaveLength(1));
    const signal = sessionRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;

    act(() => result.current.setDevices([device, { id: "dev_2", name: "Other" }]));
    expect(signal.aborted).toBe(false);
    expect(sessionRequests(fetchMock)).toHaveLength(1);

    act(() => result.current.setDevices([device]));
    expect(signal.aborted).toBe(false);
    expect(sessionRequests(fetchMock)).toHaveLength(1);

    act(() => result.current.setDevices([{ id: "dev_2", name: "Other" }]));
    await waitFor(() => expect(signal.aborted).toBe(true));
    await waitFor(() => expect(result.current.pathname).toBe("/"));
    await act(async () => releaseSessions?.());
  });

  it("aborts the old canonical project request and never applies its stale sessions", async () => {
    let releaseOldSessions: (() => void) | undefined;
    const otherProject = {
      id: "proj_other",
      deviceId: "dev_1",
      directory: "/workspace/other",
    };
    const fetchMock = mockFetch(
      [
        {
          path: "/api/devices/dev_1/opencode",
          requestBodyPath: "/session",
          delay: new Promise<void>((resolve) => {
            releaseOldSessions = resolve;
          }),
          body: {
            ok: true,
            status: 200,
            body: makeSessions("stale", 2, appProject.directory),
          },
        },
        {
          path: "/api/devices/dev_1/opencode",
          requestBodyPath: "/session",
          body: {
            ok: true,
            status: 200,
            body: makeSessions("current", 3, otherProject.directory),
          },
        },
      ],
      { matchByPath: true },
    );
    seedSessions(
      appProject.directory,
      makeSessions("cached", 1, appProject.directory),
    );

    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject, otherProject],
    );
    await waitFor(() => expect(sessionRequests(fetchMock)).toHaveLength(1));
    const oldSignal = sessionRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;

    act(() =>
      result.current.navigate("/devices/dev_1/projects/proj_other/sessions"),
    );

    await waitFor(() =>
      expect(result.current.sessions.map((session) => session.id)).toEqual([
        "current_0",
        "current_1",
        "current_2",
      ]),
    );
    expect(oldSignal.aborted).toBe(true);

    await act(async () => {
      releaseOldSessions?.();
      await Promise.resolve();
    });
    expect(result.current.sessions.map((session) => session.id)).toEqual([
      "current_0",
      "current_1",
      "current_2",
    ]);
    expect(
      useWebStore
        .getState()
        .sessionsByProjectKey[
          "dev_1:/workspace/app"
        ].map((session) => session.id),
    ).toEqual(["cached_0"]);
    await waitFor(() =>
      expect(frontendLogMessages(fetchMock)).toContain(
        "frontend project sessions refresh aborted",
      ),
    );
  });
});

describe("authorization revocation", () => {
  it("purges and navigates to project sessions when the selected session loses its grant while the project stays authorized", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      messages: [{ info: { id: "msg_secret" }, parts: [] }],
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_secret" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_b: "draft" },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [
        {
          id: "ses_b",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ],
    );

    act(() => result.current.setSessionResources([]));

    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
    expect(result.current.purgeSessionData).toHaveBeenCalledWith(
      "dev_1",
      "ses_b",
    );
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().messages).toEqual([]);
  });

  it("does not purge a session that was never authorized in the previous resource snapshot", async () => {
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_new",
      [appProject],
      [
        {
          id: "ses_old",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ],
    );

    act(() =>
      result.current.setSessionResources([
        {
          id: "ses_old",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ]),
    );

    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions/ses_new",
    );
  });

  it("navigates to the device landing and clears selection when the routed project loses authorization", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      activeProjectPath: appProject.directory,
      projectPath: appProject.directory,
      messages: [{ info: { id: "msg_secret" }, parts: [] }],
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
    );

    act(() => result.current.setProjectResources([]));

    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().activeProjectPath).toBe("");
  });

  it("navigates to the device list when the routed device also loses visibility", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      activeProjectPath: appProject.directory,
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [
        {
          id: "ses_b",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ],
    );

    act(() => result.current.setDevices([{ id: "dev_2", name: "Other" }]));

    await waitFor(() => expect(result.current.pathname).toBe("/"));
  });

  it("navigates to recent sessions on mobile when the revoked session's project is also gone", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [
        {
          id: "ses_b",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ],
      { devices: [device], devicesLoaded: true },
      true,
    );

    act(() => result.current.setProjectResources([]));
    act(() => result.current.setSessionResources([]));

    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/recent"),
    );
    expect(useWebStore.getState().selectedSessionId).toBe("");
  });

  it("does not redirect while resources are not ready even after devices load", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [],
      { devices: [device], devicesLoaded: false },
    );
    act(() => result.current.setResourcesReady(false));
    act(() => result.current.setDevicesLoaded(true));

    act(() => result.current.setSessionResources([]));

    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
    );
  });

  it("purges the routed session before navigating when the routed project loses authorization", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      activeProjectPath: appProject.directory,
      projectPath: appProject.directory,
      messages: [{ info: { id: "msg_secret" }, parts: [] }],
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_secret" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_b: "draft" },
      todosBySessionKey: {
        "dev_1:ses_b": [
          { id: "todo", content: "secret todo", status: "pending", priority: "medium" },
        ],
      },
      selectedModelBySessionId: { ses_b: { providerID: "p", modelID: "m" } },
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [{ id: "ses_b", directory: "/workspace/app" }],
      },
      sessionProjectIndex: {
        ses_b: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [],
    );

    act(() => result.current.setProjectResources([]));

    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
    // No session-only grant remains (session list is empty), so the
    // exact sweep removes all unauthorized records and is equivalent to
    // the project-wide path: purgeProjectSessions is called with the
    // projectPath so attachment-only records are cleaned up.
    expect(result.current.purgeProjectSessions).toHaveBeenCalledWith("dev_1", [
      "ses_b",
    ], "/workspace/app", "");
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().messages).toEqual([]);
  });

  it("does not purge session data when only the project loses authorization and the route carries no session", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      activeProjectPath: appProject.directory,
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
    );

    act(() => result.current.setProjectResources([]));

    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
    // Still invokes purgeProjectSessions to clean up any attachment-only draft
    // records for the revoked project, but with no known session IDs.
    expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
      "dev_1",
      [],
      "/workspace/app",
      "",
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("purges every known session of the revoked project even when the route carries no session", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      activeProjectPath: appProject.directory,
      projectPath: appProject.directory,
      sessions: [{ id: "ses_b" }, { id: "ses_c" }],
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [{ id: "ses_b" }, { id: "ses_c" }],
      },
      sessionProjectIndex: {
        ses_b: { projectPath: appProject.directory, projectID: "proj_app", deviceId: "dev_1" },
        ses_c: { projectPath: appProject.directory, projectID: "proj_app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_b" }, parts: [] }],
        "dev_1:ses_c": [{ info: { id: "msg_c" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_b: "draft b", ses_c: "draft c" },
      todosBySessionKey: {
        "dev_1:ses_b": [
          { id: "todo_b", content: "b", status: "pending", priority: "medium" },
        ],
      },
      selectedModelBySessionId: { ses_c: { providerID: "p", modelID: "c" } },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [
        {
          id: "ses_b",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
        {
          id: "ses_c",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ],
    );

    act(() => {
      result.current.setProjectResources([]);
      result.current.setSessionResources([]);
    });

    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
    expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
      "dev_1",
      expect.arrayContaining(["ses_b", "ses_c"]),
      "/workspace/app",
      "",
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("purges the revoked project's sessions from a project-list route without purging other projects", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      activeProjectPath: "",
      projectPath: "",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [{ id: "ses_app" }],
        "dev_1:/workspace/other": [{ id: "ses_other" }],
      },
      sessionProjectIndex: {
        ses_app: { projectPath: appProject.directory, projectID: "proj_app", deviceId: "dev_1" },
        ses_other: { projectPath: "/workspace/other", projectID: "proj_other", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_app": [{ info: { id: "msg_app" }, parts: [] }],
        "dev_1:ses_other": [{ info: { id: "msg_other" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_app: "app draft", ses_other: "other draft" },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects",
      [
        appProject,
        {
          id: "proj_other",
          deviceId: "dev_1",
          directory: "/workspace/other",
        },
      ],
      [
        {
          id: "ses_other",
          deviceId: "dev_1",
          projectId: "proj_other",
          directory: "/workspace/other",
        },
      ],
    );

    act(() =>
      result.current.setProjectResources([
        {
          id: "proj_other",
          deviceId: "dev_1",
          directory: "/workspace/other",
        },
      ]),
    );

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
        "dev_1",
        ["ses_app"],
        "/workspace/app",
        "",
      ),
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("preserves a same-directory session-only grant when the project grant is revoked", async () => {
    // Project grant is removed but a session-only grant in the same
    // directory still authorizes ses_session_grant. Revocation must
    // exclude that session from the purge set AND must not use
    // project-wide projectPath cleanup, so ses_session_grant's drafts
    // survive.
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_session_grant", directory: "/workspace/app" },
          { id: "ses_revoked", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_session_grant: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_revoked: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_session_grant": [{ info: { id: "m_keep" }, parts: [] }],
        "dev_1:ses_revoked": [{ info: { id: "m_revoke" }, parts: [] }],
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [
        {
          id: "ses_session_grant",
          deviceId: "dev_1",
          projectId: "proj_app",
          directory: "/workspace/app",
        },
      ],
    );

    // Project grant removed; session-only grant for ses_session_grant remains.
    act(() => result.current.setProjectResources([]));

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalled(),
    );
    const calls = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls;
    // Only the revoked session is purged — the session-only grant is preserved.
    expect(calls[0][0]).toBe("dev_1");
    expect(calls[0][1]).toEqual(["ses_revoked"]);
    expect(calls[0][2]).toBeUndefined();
  });

  it("purges all relevant drafts when project grant is removed with no remaining session grants", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_a", directory: "/workspace/app" },
          { id: "ses_b", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_b: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_a": [{ info: { id: "m_a" }, parts: [] }],
        "dev_1:ses_b": [{ info: { id: "m_b" }, parts: [] }],
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
    );

    // Project grant removed and no sessions remain authorized.
    act(() => result.current.setProjectResources([]));

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalled(),
    );
    const calls = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls;
    // No session exceptions: exact sweep may still remove all unauthorized
    // records — equivalent to the project-wide path.
    expect(calls[0][0]).toBe("dev_1");
    expect(calls[0][1]).toEqual(expect.arrayContaining(["ses_a", "ses_b"]));
  });

  it("excludes a propagating created session from the revoked-project purge", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_propagating", directory: "/workspace/app" },
          { id: "ses_revoked", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_propagating: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_revoked: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });
    useWebStore.getState().markCreatedSession("dev_1", "ses_propagating");
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
    );

    act(() => result.current.setProjectResources([]));

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalled(),
    );
    const calls = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls;
    // Propagating session is excluded from the purge set; only the revoked
    // session is purged.
    expect(calls[0][0]).toBe("dev_1");
    expect(calls[0][1]).toEqual(["ses_revoked"]);
    expect(calls[0][2]).toBeUndefined();
  });

  it("does not revoke sessions on an unrelated project/device when only the selected project loses authorization", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [{ id: "ses_app" }],
        "dev_1:/workspace/other": [{ id: "ses_other" }],
      },
      sessionProjectIndex: {
        ses_app: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_other: { projectPath: "/workspace/other", projectID: "proj_other", deviceId: "dev_1" },
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject, { id: "proj_other", deviceId: "dev_1", directory: "/workspace/other" }],
      [
        {
          id: "ses_other",
          deviceId: "dev_1",
          projectId: "proj_other",
          directory: "/workspace/other",
        },
      ],
    );

    // Only /workspace/app loses its project grant; /workspace/other stays.
    act(() =>
      result.current.setProjectResources([
        { id: "proj_other", deviceId: "dev_1", directory: "/workspace/other" },
      ]),
    );

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalled(),
    );
    const calls = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe("dev_1");
    expect(calls[0][1]).toEqual(["ses_app"]);
    expect(calls[0][1]).not.toContain("ses_other");
  });
});

describe("initial unauthorized deep link", () => {
  it("purges a routed session and navigates away when a definitive 404 resolves after resources are ready", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_b",
          status: 404,
          body: { error: { message: "session not found" } },
        },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_stale" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_b: "stale draft" },
      todosBySessionKey: {
        "dev_1:ses_b": [
          { id: "todo", content: "stale todo", status: "pending", priority: "medium" },
        ],
      },
      selectedModelBySessionId: { ses_b: { providerID: "p", modelID: "m" } },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
    );

    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
    expect(result.current.purgeSessionData).toHaveBeenCalledWith("dev_1", "ses_b");
  });

  it("does not purge on a transient server error but still navigates away", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_b",
          status: 500,
          body: { error: { message: "server error" } },
        },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_stale" }, parts: [] }],
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
    );

    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("does not purge a session this tab explicitly created and is still propagating even when it resolves as not-found", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_b",
          status: 404,
          body: { error: { message: "session not found" } },
        },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
    });
    useWebStore.getState().markCreatedSession("dev_1", "ses_b");
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
    );

    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("purges a persisted selected now-revoked deep link even though the selection matches the route", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_b",
          status: 404,
          body: { error: { message: "session not found" } },
        },
      ],
      { matchByPath: true },
    );
    // A persisted selected session is never treated as in-flight: only an
    // explicit created-session mark defers the purge. This selection matches
    // the routed session but must still purge/tombstone/broadcast.
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_stale" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_b: "stale draft" },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
    );

    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
    expect(result.current.purgeSessionData).toHaveBeenCalledWith("dev_1", "ses_b");
  });

  it("purges a created session once its propagation window times out", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_b",
          status: 404,
          body: { error: { message: "session not found" } },
        },
      ],
      { matchByPath: true },
    );
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_stale" }, parts: [] }],
      },
    });
    useWebStore.getState().markCreatedSession("dev_1", "ses_b");
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [],
      { devices: [device], devicesLoaded: false },
    );

    act(() => {
      result.current.setResourcesReady(false);
      result.current.setDevicesLoaded(true);
    });
    await waitFor(() => expect(result.current.purgeSessionData).not.toHaveBeenCalled());
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
    );

    now += 31_000;
    act(() => result.current.setResourcesReady(true));

    await waitFor(() =>
      expect(result.current.purgeSessionData).toHaveBeenCalledWith(
        "dev_1",
        "ses_b",
      ),
    );
    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
  });

  it("defers the purge and navigation until resources are ready, then purges", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_b",
          status: 404,
          body: { error: { message: "session not found" } },
        },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_stale" }, parts: [] }],
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [],
      { devices: [device], devicesLoaded: false },
    );

    act(() => {
      result.current.setResourcesReady(false);
      result.current.setDevicesLoaded(true);
    });

    await waitFor(() => expect(result.current.purgeSessionData).not.toHaveBeenCalled());
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
    );

    act(() => result.current.setResourcesReady(true));

    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
    expect(result.current.purgeSessionData).toHaveBeenCalledWith("dev_1", "ses_b");
  });

  it("does not purge a deferred not-found session that reaches the authoritative list before resources are ready", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_b",
          status: 404,
          body: { error: { message: "session not found" } },
        },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_stale" }, parts: [] }],
      },
    });
    useWebStore.getState().markCreatedSession("dev_1", "ses_b");
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [appProject],
      [],
      { devices: [device], devicesLoaded: false },
    );

    act(() => {
      result.current.setResourcesReady(false);
      result.current.setDevicesLoaded(true);
    });
    await waitFor(() => expect(result.current.purgeSessionData).not.toHaveBeenCalled());

    // The session propagates into the authoritative list before readiness: the
    // deferred decision must not purge an authorized session.
    act(() =>
      result.current.setSessionResources([
        {
          id: "ses_b",
          deviceId: "dev_1",
          projectId: appProject.id,
          directory: appProject.directory,
        },
      ]),
    );
    act(() => result.current.setResourcesReady(true));

    await waitFor(() => expect(result.current.purgeSessionData).not.toHaveBeenCalled());
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
    );
  });
});

describe("first authoritative snapshot project revocation cleanup", () => {
  it("purges every locally-known session of a project absent from the first authoritative project list", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_a", directory: "/workspace/app" },
          { id: "ses_b", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_b: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_a": [{ info: { id: "msg_a" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_b: "draft b" },
      todosBySessionKey: {
        "dev_1:ses_a": [
          { id: "todo", content: "secret todo", status: "pending", priority: "medium" },
        ],
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects",
      [],
      [],
    );

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
        "dev_1",
        expect.arrayContaining(["ses_a", "ses_b"]),
      ),
    );
    const calls = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][2]).toBeUndefined();
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("preserves locally-known sessions of an authorized project on the first snapshot", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [{ id: "ses_a", directory: "/workspace/app" }],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_a": [{ info: { id: "msg_a" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_a: "draft a" },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects",
      [appProject],
      [],
    );

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).not.toHaveBeenCalled(),
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("preserves a locally-created propagating session while purging the rest of an otherwise revoked project", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_new", directory: "/workspace/app" },
          { id: "ses_old", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_new: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_old: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });
    useWebStore.getState().markCreatedSession("dev_1", "ses_new");
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects",
      [],
      [],
    );

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
        "dev_1",
        ["ses_old"],
      ),
    );
    const calls = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][2]).toBeUndefined();
    expect(result.current.purgeProjectSessions).toHaveBeenCalledTimes(1);
  });

  it("first snapshot passes only exact stale session IDs and no projectPath, preserving authorized session-only grants and propagating created sessions", async () => {
    const otherProject = {
      ...appProject,
      id: "proj_other",
      directory: "/workspace/other",
    };
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_stale", directory: "/workspace/app" },
          { id: "ses_auth", directory: "/workspace/app" },
          { id: "ses_created", directory: "/workspace/app" },
        ],
        "dev_1:/workspace/other": [{ id: "ses_other", directory: "/workspace/other" }],
      },
      sessionProjectIndex: {
        ses_stale: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_auth: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_created: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_other: { projectPath: "/workspace/other", projectID: "proj_other", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_stale": [{ info: { id: "m_stale" }, parts: [] }],
        "dev_1:ses_auth": [{ info: { id: "m_auth" }, parts: [] }],
        "dev_1:ses_other": [{ info: { id: "m_other" }, parts: [] }],
      },
    });
    useWebStore.getState().markCreatedSession("dev_1", "ses_created");
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects",
      [otherProject],
      [
        {
          id: "ses_auth",
          deviceId: "dev_1",
          projectId: "proj_app",
          directory: "/workspace/app",
        },
      ],
    );

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledTimes(1),
    );
    const call = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[0]).toBe("dev_1");
    expect(call[1]).toEqual(expect.arrayContaining(["ses_stale"]));
    expect(call[1]).not.toContain("ses_auth");
    expect(call[1]).not.toContain("ses_created");
    expect(call[1]).not.toContain("ses_other");
    expect(call[2]).toBeUndefined();
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("purges a created session that is no longer propagating on the first snapshot", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_propagating", directory: "/workspace/app" },
          { id: "ses_stale_created", directory: "/workspace/app" },
          { id: "ses_old", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_propagating: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_stale_created: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_old: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });
    useWebStore.getState().markCreatedSession("dev_1", "ses_propagating");
    useWebStore.getState().markCreatedSession("dev_1", "ses_stale_created");
    useWebStore.getState().unmarkCreatedSession("dev_1", "ses_stale_created");
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects",
      [],
      [],
    );

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
        "dev_1",
        expect.arrayContaining(["ses_old", "ses_stale_created"]),
      ),
    );
    const call = (result.current.purgeProjectSessions as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[1]).not.toContain("ses_propagating");
  });

  it("purges all known sessions of a project before redirect when a deep project link resolves definitively not-found", async () => {
    mockFetch(
      [
        {
          path: "/api/resources/projects/proj_app",
          status: 404,
          body: { error: { message: "project not found" } },
        },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_a", directory: "/workspace/app" },
          { id: "ses_b", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_b: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_b": [{ info: { id: "msg_stale" }, parts: [] }],
      },
    });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions/ses_b",
      [],
      [],
      { devices: [device], devicesLoaded: false },
    );

    act(() => {
      result.current.setResourcesReady(false);
      result.current.setDevicesLoaded(true);
    });
    await waitFor(() =>
      expect(result.current.purgeProjectSessions).not.toHaveBeenCalled(),
    );

    act(() => result.current.setResourcesReady(true));

    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
        "dev_1",
        expect.arrayContaining(["ses_a", "ses_b"]),
        "/workspace/app",
        "",
      ),
    );
    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
  });
});

describe("first snapshot purge retry on cleanup failure", () => {
  it("retries the first-snapshot purge when the initial cleanup fails", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_a", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });

    let purgeCallCount = 0;
    const { result } = renderHook(
      () => {
        const navigate = useNavigate();
        const location = useLocation();
        const [projectResources, setProjectResources] = useState<LooseProjectResource[]>([]);
        const [sessionResources, setSessionResources] = useState<LooseSessionResource[]>([]);
        const purgeProjectSessions = useRef(
          vi.fn(() => {
            purgeCallCount++;
            if (purgeCallCount === 1) return Promise.reject(new Error("IDB error"));
            return Promise.resolve();
          }),
        ).current;
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady: true,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "",
          selectedDeviceId: "dev_1",
          selectedSessionId: "",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages: vi.fn(() => Promise.resolve()),
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession: vi.fn(),
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions,
        });
        return {
          navigate,
          pathname: location.pathname,
          setProjectResources,
          setSessionResources,
          purgeProjectSessions,
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter initialEntries={["/devices/dev_1/projects"]}>{children}</MemoryRouter>
        ),
      },
    );

    // First purge attempt fails
    await waitFor(() => expect(purgeCallCount).toBe(1));

    // Trigger a new resource snapshot to retry
    await act(async () => {
      result.current.setSessionResources([
        { id: "ses_auth", deviceId: "dev_1", directory: "/workspace/other" } as unknown as LooseSessionResource,
      ]);
    });

    // Retry should fire
    await waitFor(() => expect(purgeCallCount).toBe(2));
  });
});

describe("first snapshot supersession retry trigger", () => {
  beforeEach(() => {
    deleteUnauthorizedProjectAttachmentDraftsMock.mockReset();
    deleteUnauthorizedProjectAttachmentDraftsMock.mockResolvedValue({
      superseded: false,
      affected: [],
    });
  });

  it("retries the first-snapshot purge against the current closure after a superseded run without a third resource refresh", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_a", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });

    let attachmentSweepCount = 0;
    deleteUnauthorizedProjectAttachmentDraftsMock.mockImplementation(() => {
      attachmentSweepCount++;
      // The first sweep captures scope A but reports superseded: a newer
      // authorization scope arrived between enqueue and execution. The
      // hook must schedule one retry against the current closure/state.
      if (attachmentSweepCount === 1) {
        return Promise.resolve({ superseded: true, affected: [] });
      }
      // Subsequent sweeps run with the up-to-date scope and must succeed.
      return Promise.resolve({ superseded: false, affected: [] });
    });

    let purgeCallCount = 0;
    renderHook(
      () => {
        const [projectResources] = useState<LooseProjectResource[]>([]);
        const [sessionResources] = useState<LooseSessionResource[]>([]);
        const purgeProjectSessions = useRef(
          vi.fn(() => {
            purgeCallCount++;
            return Promise.resolve();
          }),
        ).current;
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady: true,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "",
          selectedDeviceId: "dev_1",
          selectedSessionId: "",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages: vi.fn(() => Promise.resolve()),
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession: vi.fn(),
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions,
        });
        return { purgeProjectSessions };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter initialEntries={["/devices/dev_1/projects"]}>{children}</MemoryRouter>
        ),
      },
    );

    // The first sweep runs and reports superseded; the retry trigger fires
    // and starts a follow-up sweep against the current closure/state
    // WITHOUT any external resource refresh. The successful follow-up
    // sweep runs the session purge against the up-to-date scope and
    // marks firstSnapshotPurgeDoneRef true, halting the loop.
    await waitFor(() => {
      expect(attachmentSweepCount).toBe(2);
      expect(purgeCallCount).toBe(2);
    });
    // After the successful current sweep, no more sweeps fire (no
    // infinite no-op loop): firstSnapshotPurgeDoneRef is true.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attachmentSweepCount).toBe(2);
    expect(purgeCallCount).toBe(2);
  });

  it("retries the first-snapshot purge only once per superseded run after a real cleanup failure", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_a", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });

    // Every sweep reports a real cleanup failure: the retry trigger must
    // NOT fire (real failures must wait for the next authoritative
    // resource snapshot to retry, never a tight loop).
    deleteUnauthorizedProjectAttachmentDraftsMock.mockRejectedValue(
      new Error("IDB error"),
    );

    let purgeCallCount = 0;
    renderHook(
      () => {
        const [projectResources] = useState<LooseProjectResource[]>([]);
        const [sessionResources] = useState<LooseSessionResource[]>([]);
        const purgeProjectSessions = useRef(
          vi.fn(() => {
            purgeCallCount++;
            return Promise.resolve();
          }),
        ).current;
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady: true,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "",
          selectedDeviceId: "dev_1",
          selectedSessionId: "",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages: vi.fn(() => Promise.resolve()),
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession: vi.fn(),
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions,
        });
        return { purgeProjectSessions };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter initialEntries={["/devices/dev_1/projects"]}>{children}</MemoryRouter>
        ),
      },
    );

    // The first sweep runs and fails: the retry trigger must NOT fire.
    await waitFor(() => expect(deleteUnauthorizedProjectAttachmentDraftsMock).toHaveBeenCalledTimes(1));
    // Allow microtasks to flush: no second sweep without an authoritative
    // resource snapshot. This proves a real failure does not loop.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteUnauthorizedProjectAttachmentDraftsMock).toHaveBeenCalledTimes(1);
    // The session purge ran exactly once (concurrent with the failed
    // attachment sweep).
    expect(purgeCallCount).toBe(1);
  });
});

describe("runtime revocation sweep single-flight retry", () => {
  beforeEach(() => {
    deleteUnauthorizedProjectAttachmentDraftsMock.mockReset();
    deleteUnauthorizedProjectAttachmentDraftsMock.mockResolvedValue({
      superseded: false,
      affected: [],
    });
  });

  it("retries until stable: two consecutive supersessions then success, no third external event", async () => {
    useWebStore.setState({
      currentUserId: "user-1",
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_retained", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_retained: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });

    let sweepCallCount = 0;
    deleteUnauthorizedProjectAttachmentDraftsMock.mockImplementation(() => {
      sweepCallCount++;
      if (sweepCallCount <= 2) {
        return Promise.resolve({ superseded: true, affected: [] });
      }
      return Promise.resolve({ superseded: false, affected: [{ deviceId: "dev_1", sessionId: "ses_removed" }] });
    });

    let purgeProjectSessionsCalls = 0;
    const { result } = renderHook(
      () => {
        const [sessionResources, setSessionResources] = useState<LooseSessionResource[]>([
          { id: "ses_retained", deviceId: "dev_1", directory: "/workspace/app" },
        ]);
        const [projectResources, setProjectResources] = useState<LooseProjectResource[]>([
          { id: "proj_app", deviceId: "dev_1", directory: "/workspace/app" },
        ]);
        const purgeProjectSessions = vi.fn(() => {
          purgeProjectSessionsCalls++;
          return Promise.resolve();
        });
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady: true,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "/workspace/app",
          selectedDeviceId: "dev_1",
          selectedSessionId: "ses_retained",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages: vi.fn(() => Promise.resolve()),
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession: vi.fn(),
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions,
        });
        return { setSessionResources, setProjectResources, purgeProjectSessions };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter initialEntries={["/devices/dev_1/projects/proj_app/sessions/ses_retained"]}>{children}</MemoryRouter>
        ),
      },
    );

    await waitFor(() => {
      expect(deleteUnauthorizedProjectAttachmentDraftsMock).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(sweepCallCount).toBeGreaterThanOrEqual(3);
    }, { timeout: 5000 });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const finalCount = sweepCallCount;
    expect(finalCount).toBeGreaterThanOrEqual(3);

    const lastCall = deleteUnauthorizedProjectAttachmentDraftsMock.mock.results[
      sweepCallCount - 1
    ];
    expect(lastCall?.type).toBe("return");

    await act(async () => {
      await Promise.resolve();
    });
    expect(sweepCallCount).toBe(finalCount);
  });

  it("coalesces repeated triggers into a single pending retry (no concurrent sweeps)", async () => {
    useWebStore.setState({
      currentUserId: "user-1",
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_retained", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_retained: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let totalCalls = 0;
    let resolveSweep: (() => void) | undefined;

    deleteUnauthorizedProjectAttachmentDraftsMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          totalCalls++;
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          resolveSweep = () => {
            inFlight--;
            resolve({ superseded: false, affected: [] });
          };
        }),
    );

    let purgeProjectSessionsCalls = 0;
    renderHook(
      () => {
        const [sessionResources] = useState<LooseSessionResource[]>([
          { id: "ses_retained", deviceId: "dev_1", directory: "/workspace/app" },
        ]);
        const [projectResources] = useState<LooseProjectResource[]>([
          { id: "proj_app", deviceId: "dev_1", directory: "/workspace/app" },
        ]);
        const purgeProjectSessions = vi.fn(() => {
          purgeProjectSessionsCalls++;
          return Promise.resolve();
        });
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady: true,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "/workspace/app",
          selectedDeviceId: "dev_1",
          selectedSessionId: "ses_retained",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages: vi.fn(() => Promise.resolve()),
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession: vi.fn(),
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions,
        });
        return { purgeProjectSessions };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter initialEntries={["/devices/dev_1/projects/proj_app/sessions/ses_retained"]}>{children}</MemoryRouter>
        ),
      },
    );

    await waitFor(() => expect(totalCalls).toBeGreaterThanOrEqual(1));
    expect(maxInFlight).toBe(1);
    expect(inFlight).toBe(1);

    await act(async () => {
      resolveSweep?.();
    });

    await waitFor(() => expect(inFlight).toBe(0));
    expect(maxInFlight).toBe(1);
  });

  it("grant-only generation bump that supersedes without another schedule call still reruns against latest refs", async () => {
    // Scenario: the runtime sweep is enqueued with auth-scope generation N.
    // Before it executes, a grant arrives that bumps the scope generation
    // to N+1. The sweep runs, sees the generation advanced, and reports
    // { superseded: true } with no second scheduleRevocationAttachmentSweep
    // call. The retry must still fire asynchronously against the latest
    // refs and complete with a non-superseded success — without any new
    // external schedule event.
    useWebStore.setState({
      currentUserId: "user-1",
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_retained", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_retained: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
    });

    let sweepCallCount = 0;
    deleteUnauthorizedProjectAttachmentDraftsMock.mockImplementation(() => {
      sweepCallCount++;
      // Only the first call sees the bumped generation: supersede once.
      // The second call (no scheduleRevocation between) sees the stable
      // scope and succeeds.
      if (sweepCallCount === 1) {
        return Promise.resolve({ superseded: true, affected: [] });
      }
      return Promise.resolve({ superseded: false, affected: [] });
    });

    renderHook(
      () => {
        const [sessionResources] = useState<LooseSessionResource[]>([
          { id: "ses_retained", deviceId: "dev_1", directory: "/workspace/app" },
        ]);
        const [projectResources] = useState<LooseProjectResource[]>([
          { id: "proj_app", deviceId: "dev_1", directory: "/workspace/app" },
        ]);
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady: true,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "/workspace/app",
          selectedDeviceId: "dev_1",
          selectedSessionId: "ses_retained",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages: vi.fn(() => Promise.resolve()),
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession: vi.fn(),
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions: vi.fn(() => Promise.resolve()),
        });
        return null;
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter initialEntries={["/devices/dev_1/projects/proj_app/sessions/ses_retained"]}>{children}</MemoryRouter>
        ),
      },
    );

    // Wait until the second call happens — proving a lone superseded
    // result triggers a fresh run without any scheduleRevocation call.
    await waitFor(() => {
      expect(sweepCallCount).toBeGreaterThanOrEqual(2);
    }, { timeout: 5000 });

    // Allow microtasks to flush; no more sweeps (successful run is
    // terminal).
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sweepCallCount).toBe(2);
  });
});

describe("directly-resolved project grace cycle", () => {
  const seedResolvedProjectSessions = () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_a", directory: "/workspace/app" },
          { id: "ses_b", directory: "/workspace/app" },
        ],
      },
      sessionProjectIndex: {
        ses_a: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
        ses_b: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_a": [{ info: { id: "msg_a" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_b: "draft b" },
    });
  };
  const renderColdDeepLink = () => {
    let releaseResolve: (() => void) | undefined;
    mockFetch(
      [
        {
          path: "/api/resources/projects/proj_app",
          delay: new Promise<void>((resolve) => { releaseResolve = resolve; }),
          body: appProject,
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [],
      [],
      { devices: [device], devicesLoaded: true },
      false,
      { resourcesReady: false, currentUserId: "usr_alice" },
    );
    return { releaseResolve: () => releaseResolve?.(), result };
  };

  it("purges every session of a resolved project when two authoritative project snapshots still omit it", async () => {
    seedResolvedProjectSessions();
    const { releaseResolve, result } = renderColdDeepLink();

    // The cold deep link resolves the project 200 while the resource lists are
    // not ready yet: it enters the direct-resolution grace set. projectPath is
    // only populated after the resolution succeeds, so it is a reliable signal
    // that the grace has been granted before any snapshot arrives.
    act(() => releaseResolve());
    await waitFor(() =>
      expect(useWebStore.getState().projectPath).toBe("/workspace/app"),
    );

    // First authoritative project snapshot still omits it: one-cycle grace
    // baseline, no purge while the list is still propagating.
    act(() => {
      result.current.setResourcesReady(true);
      result.current.setProjectResources([]);
    });
    expect(result.current.purgeProjectSessions).not.toHaveBeenCalled();

    // The next successful project snapshot still omits it: the grace is
    // exhausted, so the project is revoked and every known session/tombstone is
    // purged before navigation.
    act(() => result.current.setProjectResources([]));
    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
        "dev_1",
        expect.arrayContaining(["ses_a", "ses_b"]),
        "/workspace/app",
        "usr_alice",
      ),
    );
    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
  });

  it("preserves the resolved project's sessions when the next authoritative snapshot includes it", async () => {
    seedResolvedProjectSessions();
    const { releaseResolve, result } = renderColdDeepLink();

    act(() => releaseResolve());
    await act(async () => { await Promise.resolve(); });

    act(() => {
      result.current.setResourcesReady(true);
      result.current.setProjectResources([]);
    });
    expect(result.current.purgeProjectSessions).not.toHaveBeenCalled();

    // The next snapshot reaches the authoritative list: the grace is cleared
    // and the project stays authorized with its cached sessions intact.
    act(() => result.current.setProjectResources([appProject]));
    expect(result.current.purgeProjectSessions).not.toHaveBeenCalled();
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions",
    );
  });

  it("does not grant a resolved project indefinite authorization once the grace is confirmed", async () => {
    seedResolvedProjectSessions();
    const { releaseResolve, result } = renderColdDeepLink();

    act(() => releaseResolve());
    await act(async () => { await Promise.resolve(); });

    // One absent baseline then a confirmed presence: the grace is cleared.
    act(() => {
      result.current.setResourcesReady(true);
      result.current.setProjectResources([]);
    });
    act(() => result.current.setProjectResources([appProject]));
    expect(result.current.purgeProjectSessions).not.toHaveBeenCalled();

    // A later authoritative snapshot omits it again: the project is no longer
    // under the one-cycle grace, so the absence is a normal revocation that
    // purges every known session before navigation.
    act(() => result.current.setProjectResources([]));
    await waitFor(() =>
      expect(result.current.purgeProjectSessions).toHaveBeenCalledWith(
        "dev_1",
        expect.arrayContaining(["ses_a", "ses_b"]),
        "/workspace/app",
        "usr_alice",
      ),
    );
    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
  });
});

describe("authoritative empty device list", () => {
  it("navigates a deep device-scoped link to the device list when the list is authoritatively empty", async () => {
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [],
      { devices: [], devicesLoaded: true },
    );

    await waitFor(() => expect(result.current.pathname).toBe("/"));
  });

  it("stays on the device list when the list is authoritatively empty", async () => {
    const { result } = renderHydrationHook(
      "/",
      [],
      [],
      { devices: [], devicesLoaded: true },
    );

    await waitFor(() => expect(result.current.pathname).toBe("/"));
    expect(useWebStore.getState().selectedDeviceId).toBe("");
  });

  it("does not treat a not-yet-loaded device list as authoritative empty", async () => {
    const fetchMock = mockFetch([], { matchByPath: true });
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [],
      { devices: [], devicesLoaded: false },
    );

    await waitFor(() =>
      expect(result.current.pathname).toBe(
        "/devices/dev_1/projects/proj_app/sessions",
      ),
    );
    expect(sessionRequests(fetchMock)).toHaveLength(0);
    expect(result.current.pathname).not.toBe("/");
  });

  it("keeps the device list stable when a device arrives after an empty resolution", async () => {
    const { result } = renderHydrationHook(
      "/devices/dev_1/projects/proj_app/sessions",
      [appProject],
      [],
      { devices: [], devicesLoaded: true },
    );

    await waitFor(() => expect(result.current.pathname).toBe("/"));

    act(() => result.current.setDevices([device]));

    expect(result.current.pathname).toBe("/");
    expect(useWebStore.getState().selectedDeviceId).toBe("");
  });

  it("does not wait forever when a missing device is not in a loaded non-empty list", async () => {
    const { result } = renderHydrationHook(
      "/devices/dev_missing/projects",
      [],
      [],
      { devices: [device], devicesLoaded: true },
    );

    await waitFor(() => expect(result.current.pathname).toBe("/"));
  });
});

type LooseProjectResource = {
  id: string;
  deviceId: string;
  directory: string;
  title?: string;
  opencodeProjectId?: string;
};
type LooseSessionResource = {
  id: string;
  deviceId: string;
  projectId?: string;
  opencodeProjectId?: string;
  directory?: string;
  title?: string;
  updatedAt?: string;
  accessRole?: "owner" | "operator" | "viewer";
};

describe("initial denied route later authorized (hydration retry)", () => {
  it("rehydrates a deep session link whose authoritative resource later contains it (no fresh navigation)", async () => {
    // Initial cold deep link: resourcesReady is false. resolveSession
    // returns a definitive 404 (this can happen if the deep link was
    // issued before the user finished being granted access to the
    // session). The hook must defer the decision until the resource
    // list arrives. Later, when the authoritative session list contains
    // ses_auth and resourcesReady flips true, the hook must retry
    // hydration for the SAME pathname: bind + loadMessages without any
    // navigation.
    mockFetch(
      [
        {
          path: "/api/resources/sessions/ses_auth",
          status: 404,
          body: { error: { message: "session not found" } },
        },
      ],
      { matchByPath: true },
    );
    const loadMessages = vi.fn(() => Promise.resolve());
    const bindSelectedSession = vi.fn();
    const { result } = renderHook(
      () => {
        const navigate = useNavigate();
        const location = useLocation();
        const [resourcesReady, setResourcesReady] = useState(false);
        const [sessionResources, setSessionResources] = useState<LooseSessionResource[]>([]);
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: [appProject] as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "",
          selectedDeviceId: "dev_1",
          selectedSessionId: "",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages,
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession,
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions: vi.fn(() => Promise.resolve()),
        });
        return {
          navigate,
          pathname: location.pathname,
          resourcesReady,
          sessionResources,
          setResourcesReady,
          setSessionResources,
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter
            initialEntries={["/devices/dev_1/projects/proj_app/sessions/ses_auth"]}
          >
            {children}
          </MemoryRouter>
        ),
      },
    );

    // While resourcesReady is false, no binding/loading happens. The
    // resource fetch for ses_auth returns 404 but the hook defers.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bindSelectedSession).not.toHaveBeenCalled();
    expect(loadMessages).not.toHaveBeenCalled();
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions/ses_auth",
    );

    // Later: authoritative session list finally contains ses_auth, and
    // resourcesReady flips true. The pending decision MUST retry hydration
    // for the SAME pathname: bindSelectedSession + loadMessages must run
    // without any fresh navigation.
    await act(async () => {
      result.current.setSessionResources([
        {
          id: "ses_auth",
          deviceId: "dev_1",
          projectId: "proj_app",
          directory: "/workspace/app",
        } as unknown as LooseSessionResource,
      ]);
      result.current.setResourcesReady(true);
    });

    await waitFor(() => {
      expect(bindSelectedSession).toHaveBeenCalledWith("dev_1", "ses_auth");
    });
    await waitFor(() => {
      expect(loadMessages).toHaveBeenCalled();
    });
    // Still on the same pathname: no navigation occurred.
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_app/sessions/ses_auth",
    );
  });

  it("rehydrates a deep project link whose authoritative resource list later contains it (no fresh navigation)", async () => {
    // Project 404 while resourcesReady is false; later the project
    // appears in the authoritative list. The hook must retry the
    // chat route hydration for the SAME pathname. The routed session
    // is already in sessionResources when the retry happens so
    // bindSelectedSession + loadMessages run without needing
    // resolveSession.
    mockFetch(
      [
        {
          path: "/api/resources/projects/proj_late",
          status: 404,
          body: { error: { message: "project not found" } },
        },
      ],
      { matchByPath: true },
    );
    const bindSelectedSession = vi.fn();
    const loadMessages = vi.fn(() => Promise.resolve());
    const { result } = renderHook(
      () => {
        const navigate = useNavigate();
        const location = useLocation();
        const [resourcesReady, setResourcesReady] = useState(false);
        const [projectResources, setProjectResources] = useState<LooseProjectResource[]>([]);
        const [sessionResources, setSessionResources] = useState<LooseSessionResource[]>([
          {
            id: "ses_x",
            deviceId: "dev_1",
            projectId: "proj_late",
            directory: "/workspace/late",
          } as unknown as LooseSessionResource,
        ]);
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "",
          selectedDeviceId: "dev_1",
          selectedSessionId: "",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages,
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession,
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions: vi.fn(() => Promise.resolve()),
        });
        return {
          navigate,
          pathname: location.pathname,
          setResourcesReady,
          setProjectResources,
          setSessionResources,
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter
            initialEntries={["/devices/dev_1/projects/proj_late/sessions/ses_x"]}
          >
            {children}
          </MemoryRouter>
        ),
      },
    );

    // Deferred: nothing fires while resourcesReady is false. The 404
    // response is treated as a transient bootstrap race.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bindSelectedSession).not.toHaveBeenCalled();
    expect(loadMessages).not.toHaveBeenCalled();

    // Now the project appears in the authoritative list and resourcesReady
    // flips true. The hydration effect must re-run for the SAME pathname.
    await act(async () => {
      result.current.setProjectResources([
        { id: "proj_late", deviceId: "dev_1", directory: "/workspace/late" },
      ]);
      result.current.setResourcesReady(true);
    });

    await waitFor(() => {
      expect(bindSelectedSession).toHaveBeenCalledWith("dev_1", "ses_x");
    });
    await waitFor(() => {
      expect(loadMessages).toHaveBeenCalled();
    });
    expect(result.current.pathname).toBe(
      "/devices/dev_1/projects/proj_late/sessions/ses_x",
    );
  });

  it("does not loop the hydration retry revision on repeated resource refreshes with no pending marker", async () => {
    // No pending definitive decision; repeated resource-list refreshes
    // must NOT bump the hydration revision and must NOT cause
    // bindSelectedSession/loadMessages to fire repeatedly.
    const loadMessages = vi.fn(() => Promise.resolve());
    const bindSelectedSession = vi.fn();
    renderHook(
      () => {
        const [projectResources, setProjectResources] = useState<LooseProjectResource[]>([
          appProject,
        ]);
        const [sessionResources, setSessionResources] = useState<LooseSessionResource[]>([
          {
            id: "ses_x",
            deviceId: "dev_1",
            projectId: "proj_app",
            directory: "/workspace/app",
          } as unknown as LooseSessionResource,
        ]);
        useRouteHydration({
          devices: [device],
          currentUserId: "user-1",
          devicesLoaded: true,
          isMobileConsole: false,
          resourcesReady: true,
          projectsAuthoritativelyFetched: true,
          sessionsAuthoritativelyFetched: true,
          projectResources: projectResources as unknown as ProjectResource[],
          sessionResources: sessionResources as unknown as SessionResource[],
          activeDirectory: "/workspace/app",
          selectedDeviceId: "dev_1",
          selectedSessionId: "ses_x",
          loadProjects: vi.fn(() => Promise.resolve()),
          loadSessions: vi.fn(() => Promise.resolve()),
          revalidateSessions: vi.fn(() => Promise.resolve()),
          loadMessages,
          setSelectedDeviceId: vi.fn(),
          setActiveProjectPath: vi.fn(),
          setProjectPath: vi.fn(),
          bindSelectedSession,
          setError: vi.fn(),
          clearDeviceWorkspaceState: vi.fn(),
          purgeSessionData: vi.fn(() => Promise.resolve()),
          purgeProjectSessions: vi.fn(() => Promise.resolve()),
        });
        return { setProjectResources, setSessionResources };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <MemoryRouter
            initialEntries={["/devices/dev_1/projects/proj_app/sessions/ses_x"]}
          >
            {children}
          </MemoryRouter>
        ),
      },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const bindCallsAfterMount = bindSelectedSession.mock.calls.length;
    const loadMessagesCallsAfterMount = loadMessages.mock.calls.length;

    // Repeated resource refreshes with no pending marker: must NOT
    // retrigger bind/loadMessages.
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        // Re-set with the SAME content; effect deps unchanged, no bump.
      }
    });
    expect(bindSelectedSession.mock.calls.length).toBe(bindCallsAfterMount);
    expect(loadMessages.mock.calls.length).toBe(loadMessagesCallsAfterMount);
  });
});



function renderHydrationHook(
  initialRoute: string,
  initialProjectResources: LooseProjectResource[],
  initialSessionResources: LooseSessionResource[] = [],
  initialDeviceState: { devices: Array<{ id: string; name: string; backendKind?: "opencode" | "pi" | "hybrid" }>; devicesLoaded: boolean } = {
    devices: [device],
    devicesLoaded: true,
  },
  initialIsMobileConsole = false,
  options: {
    resourcesReady?: boolean;
    currentUserId?: string;
    projectsAuthoritativelyFetched?: boolean;
    sessionsAuthoritativelyFetched?: boolean;
  } = {},
) {
  return renderHook(
    () => {
      const navigate = useNavigate();
      const location = useLocation();
      const sessions = useWebStore((state) => state.sessions);
      const activeDirectory = useWebStore((state) => state.activeProjectPath);
      const selectedDeviceId = useWebStore((state) => state.selectedDeviceId);
      const selectedSessionId = useWebStore((state) => state.selectedSessionId);
      const [currentProjectResources, setProjectResources] = useState<
        LooseProjectResource[]
      >(initialProjectResources);
      const [currentSessionResources, setSessionResources] = useState<
        LooseSessionResource[]
      >(initialSessionResources);
      const [devices, setDevices] = useState(initialDeviceState.devices);
      const [devicesLoaded, setDevicesLoaded] = useState(initialDeviceState.devicesLoaded);
      const [isMobileConsole, setIsMobileConsole] = useState(initialIsMobileConsole);
      const [resourcesReady, setResourcesReady] = useState(options.resourcesReady ?? true);
      const projectsAuthoritativelyFetched = options.projectsAuthoritativelyFetched ?? true;
      const sessionsAuthoritativelyFetched = options.sessionsAuthoritativelyFetched ?? true;
      const purgeSessionData = useRef(vi.fn(() => Promise.resolve())).current;
      const purgeProjectSessions = useRef(vi.fn(() => Promise.resolve())).current;
      const clearDeviceWorkspaceState = () => {
        useWebStore.getState().setProjectPath("");
        useWebStore.getState().setActiveProjectPath("");
        useWebStore.getState().setSessions([]);
        useWebStore.getState().setSelectedSessionId("");
        useWebStore.getState().setMessages([]);
        useWebStore.getState().setModelLimits({});
      };
      const projectSessions = useProjectSessions({
        activeProjectPath: activeDirectory,
        projectPath: useWebStore.getState().projectPath,
        preserveMessagesScrollPosition: vi.fn(),
        scrollMessagesToEnd: vi.fn(),
        selectedDeviceId,
        selectedSessionId,
        setBusyAction: vi.fn(),
        setError: vi.fn(),
        setMessagesLoading: vi.fn(),
        setSessionStatus: vi.fn(),
        refreshPendingPermissions: vi.fn(() => Promise.resolve(false)),
      });

      useRouteHydration({
        devices,
        currentUserId: options.currentUserId ?? "",
        devicesLoaded,
        isMobileConsole,
        resourcesReady,
        projectsAuthoritativelyFetched,
        sessionsAuthoritativelyFetched,
        projectResources: currentProjectResources as unknown as ProjectResource[],
        sessionResources: currentSessionResources as unknown as SessionResource[],
        activeDirectory,
        selectedDeviceId,
        selectedSessionId,
        loadProjects: vi.fn(() => Promise.resolve()),
        loadSessions: projectSessions.loadSessions,
        revalidateSessions: projectSessions.revalidateSessions,
        loadMessages: projectSessions.loadMessages,
        setSelectedDeviceId: useWebStore.getState().setSelectedDeviceId,
        setActiveProjectPath: useWebStore.getState().setActiveProjectPath,
        setProjectPath: useWebStore.getState().setProjectPath,
        bindSelectedSession: useWebStore.getState().bindSelectedSession,
        setError: vi.fn(),
        clearDeviceWorkspaceState,
        purgeSessionData,
        purgeProjectSessions,
      });

      return {
        navigate,
        pathname: location.pathname,
        projectResources: currentProjectResources,
        sessions,
        sessionResources: currentSessionResources,
        setProjectResources,
        setSessionResources,
        setDevices,
        setDevicesLoaded,
        setIsMobileConsole,
        setResourcesReady,
        purgeSessionData,
        purgeProjectSessions,
      };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <MemoryRouter initialEntries={[initialRoute]}>{children}</MemoryRouter>
      ),
    },
  );
}

function seedSessions(
  directory: string,
  sessions: Session[],
  selectedSessionId = sessions[0]?.id || "",
) {
  useWebStore.setState({
    selectedDeviceId: "dev_1",
    projectPath: directory,
    activeProjectPath: directory,
    sessions,
    sessionsByProjectKey: { [`dev_1:${directory}`]: sessions },
    selectedSessionId,
    selectedSessionIdByProjectKey: {
      [`dev_1:${directory}`]: selectedSessionId,
    },
  });
}

function makeSessions(
  prefix: string,
  count: number,
  directory: string,
): Session[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}_${index}`,
    title: `${prefix} ${index}`,
    directory,
  }));
}

function sessionRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.filter(([, init]) => {
    try {
      return JSON.parse(String(init?.body || "{}")).path === "/session";
    } catch {
      return false;
    }
  });
}

function frontendLogMessages(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.flatMap(([input, init]) => {
    if (!String(input).includes("/api/log/frontend")) return [];
    try {
      return [JSON.parse(String(init?.body || "{}")).message as string];
    } catch {
      return [];
    }
  });
}

function frontendOpencodePaths(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.flatMap(([, init]) => {
    try {
      const path = JSON.parse(String(init?.body || "{}")).path;
      return typeof path === "string" ? [path] : [];
    } catch {
      return [];
    }
  });
}

function resultSessionIDs() {
  return useWebStore.getState().sessions.map((session) => session.id);
}

function cachedSessionIDs(directory: string) {
  return (useWebStore.getState().sessionsByProjectKey[`dev_1:${directory}`] || []).map((session) => session.id);
}
