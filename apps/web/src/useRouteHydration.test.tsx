import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, useRef, useState } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ProjectResource, type Session, type SessionResource } from "./api";
import { mockFetch, resetStore } from "./App.testUtils";
import { useWebStore } from "./store";
import { useProjectSessions } from "./useProjectSessions";
import { useRouteHydration } from "./useRouteHydration";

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

    act(() => result.current.setProjectResources([]));

    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
    expect(result.current.purgeProjectSessions).toHaveBeenCalledWith("dev_1", [
      "ses_b",
    ]);
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().messages).toEqual([]);
  });

  it("does not purge the routed session when only the project loses authorization and the route carries no session", async () => {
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
    expect(result.current.purgeProjectSessions).not.toHaveBeenCalled();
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
          id: "ses_app",
          deviceId: "dev_1",
          projectId: "proj_app",
          directory: appProject.directory,
        },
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
      ),
    );
    expect(result.current.purgeSessionData).not.toHaveBeenCalled();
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
    expect(result.current.purgeProjectSessions).toHaveBeenCalledTimes(1);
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
      ),
    );
    await waitFor(() =>
      expect(result.current.pathname).toBe("/devices/dev_1/projects"),
    );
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
};

function renderHydrationHook(
  initialRoute: string,
  initialProjectResources: LooseProjectResource[],
  initialSessionResources: LooseSessionResource[] = [],
  initialDeviceState: { devices: Array<{ id: string; name: string }>; devicesLoaded: boolean } = {
    devices: [device],
    devicesLoaded: true,
  },
  initialIsMobileConsole = false,
  options: { resourcesReady?: boolean; currentUserId?: string } = {},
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
