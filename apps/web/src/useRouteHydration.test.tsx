import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Session } from "./api";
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

    await waitFor(() => expect(result.current.pathname).toBe("/devices/dev_1/projects"));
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

function renderHydrationHook(
  initialRoute: string,
  initialProjectResources: Array<{
    id: string;
    deviceId: string;
    directory: string;
  }>,
  initialSessionResources: Array<{
    id: string;
    deviceId: string;
    projectId?: string;
    directory?: string;
  }> = [],
  initialDeviceState: { devices: Array<{ id: string; name: string }>; devicesLoaded: boolean } = {
    devices: [device],
    devicesLoaded: true,
  },
  initialIsMobileConsole = false,
) {
  return renderHook(
    () => {
      const navigate = useNavigate();
      const location = useLocation();
      const sessions = useWebStore((state) => state.sessions);
      const activeDirectory = useWebStore((state) => state.activeProjectPath);
      const selectedDeviceId = useWebStore((state) => state.selectedDeviceId);
      const selectedSessionId = useWebStore((state) => state.selectedSessionId);
      const [projectResources, setProjectResources] = useState(
        initialProjectResources,
      );
      const [sessionResources, setSessionResources] = useState(
        initialSessionResources,
      );
      const [devices, setDevices] = useState(initialDeviceState.devices);
      const [devicesLoaded, setDevicesLoaded] = useState(initialDeviceState.devicesLoaded);
      const [isMobileConsole, setIsMobileConsole] = useState(initialIsMobileConsole);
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
        devicesLoaded,
        isMobileConsole,
        projectResources,
        sessionResources,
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
        clearDeviceWorkspaceState: vi.fn(),
      });

      return {
        navigate,
        pathname: location.pathname,
        projectResources,
        sessions,
        sessionResources,
        setProjectResources,
        setSessionResources,
        setDevices,
        setDevicesLoaded,
        setIsMobileConsole,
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
