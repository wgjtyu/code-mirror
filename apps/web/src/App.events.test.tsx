import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchRelayConnected, mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

const workspaceProjectId = "projmeta_dev_1_workspaceproject";
const workspaceSessionsRoute = `/devices/dev_1/projects/${workspaceProjectId}/sessions`;
const workspaceChatRoute = `${workspaceSessionsRoute}/ses_1`;

function workspaceRouteMocks(sessionId = "ses_1") {
  return [
    { path: `/api/resources/projects/${workspaceProjectId}`, body: { id: workspaceProjectId, deviceId: "dev_1", ownerUserId: "usr_alice", directory: "/workspace/project", accessRole: "owner", createdAt: "", updatedAt: "" } },
    { path: `/api/resources/sessions/${sessionId}`, body: { id: sessionId, deviceId: "dev_1", projectId: workspaceProjectId, ownerUserId: "usr_alice", directory: "/workspace/project", accessRole: "owner", seenAt: "" } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: sessionId, title: "Session", directory: "/workspace/project" }] } },
  ];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App event subscriptions", () => {
  it("subscribes to opencode events once per device", async () => {
    const eventSourceURLs: string[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(url: string | URL) {
        super();
        eventSourceURLs.push(String(url));
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/Users/alice/work/code-mirror" });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
    ]);

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(eventSourceURLs.filter((url) => url.endsWith("/opencode/events"))).toEqual(["/api/devices/dev_1/opencode/events"]));
  });

  it("clears auth and workspace state when event auth probe returns 401", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1" }, parts: [{ type: "text", text: "secret" }] }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: false, requireInvite: false } },
    ], { matchByPath: true });

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    eventSources[0].onerror?.(new Event("error"));

    expect(await screen.findByText("Remote opencode control plane")).toBeInTheDocument();
    await waitFor(() => expect(useWebStore.getState()).toMatchObject({
      selectedDeviceId: "",
      projectPath: "",
      activeProjectPath: "",
      selectedSessionId: "",
      messages: [],
    }));
  });

  it("keeps auth and workspace state when event auth probe returns 503", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1" }, parts: [{ type: "text", text: "secret" }] }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...workspaceRouteMocks(),
      { path: "/api/me", status: 503, body: { error: { message: "authentication is temporarily unavailable" } } },
    ], { matchByPath: true });

    renderApp(workspaceChatRoute);

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    eventSources[0].onerror?.(new Event("error"));

    await waitFor(() => expect(screen.queryByText("Remote opencode control plane")).not.toBeInTheDocument());
    expect(useWebStore.getState()).toMatchObject({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
    });
  });

  it("shows reconnecting without clearing state when agent_offline SSE is received", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1" }, parts: [{ type: "text", text: "secret" }] }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...workspaceRouteMocks(),
    ], { matchByPath: true });

    renderApp(workspaceChatRoute);

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);
    expect(await screen.findByLabelText("Live")).toBeInTheDocument();

    eventSources[0].dispatchEvent(new MessageEvent("opencode", {
      data: JSON.stringify({
        event: "agent_offline",
        projectPath: "",
        body: { message: "device agent is offline" },
      }),
    }));

    expect(await screen.findByLabelText("Reconnecting")).toBeInTheDocument();
    expect(screen.queryByText("Remote opencode control plane")).not.toBeInTheDocument();
    expect(useWebStore.getState()).toMatchObject({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
    });
  });

  it("refreshes shared resources when grant change SSE is received", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/app" });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_owner", title: "Shared", accessRole: "viewer", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_owner", title: "Shared", accessRole: "operator", seenAt: "" }] } },
    ], { matchByPath: true });

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);
    await screen.findByLabelText("Live");
    eventSources[0].dispatchEvent(new MessageEvent("opencode", {
      data: JSON.stringify({
        event: "resource_grants_changed",
        cloudOrigin: true,
        projectPath: "",
        body: { targetUserId: "usr_alice", deviceId: "dev_1", resourceType: "session", resourceId: "ses_1", role: "operator", action: "upsert" },
      }),
    }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/api/resources/sessions"))).toHaveLength(2);
    });
  });

  it("checks selected session status on event reconnect and shows retry details", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Retry session", directory: "/workspace/project" }],
    });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...workspaceRouteMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: { ses_1: { type: "retry", attempt: 15, message: "Origin Time-out", next: 1781772549941 } } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: { ses_1: { type: "retry", attempt: 15, message: "Origin Time-out", next: 1781772549941 } } } },
    ], { matchByPath: true });

    renderApp(workspaceChatRoute);

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);

    expect(await screen.findByLabelText(/Retrying.*attempt 15.*Origin Time-out/)).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/status"'))).toBe(true));
  });

  it("checks status after selecting a session", async () => {
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      sessions: [{ id: "ses_1", title: "Selectable session", directory: "/workspace/project" }],
    });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: workspaceProjectId, deviceId: "dev_1", ownerUserId: "usr_alice", directory: "/workspace/project", createdAt: "", updatedAt: "" }] } },
      { path: `/api/resources/projects/${workspaceProjectId}`, body: { id: workspaceProjectId, deviceId: "dev_1", ownerUserId: "usr_alice", directory: "/workspace/project", createdAt: "", updatedAt: "" } },
      { path: "/api/resources/sessions/ses_1", body: { id: "ses_1", deviceId: "dev_1", projectId: workspaceProjectId, ownerUserId: "usr_alice", directory: "/workspace/project", seenAt: "" } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Selectable session", directory: "/workspace/project" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: { ses_1: { type: "idle" } } } },
    ], { matchByPath: true });

    const { getPathname } = renderApp(workspaceSessionsRoute);

    await waitFor(() => expect(useWebStore.getState().activeProjectPath).toBe("/workspace/project"));
    await userEvent.click(await screen.findByText("Selectable session"));

    await waitFor(() => expect(useWebStore.getState().selectedSessionId).toBe("ses_1"));
    await waitFor(() => expect(getPathname()).toBe(workspaceChatRoute));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/status"'))).toBe(true));
    expect(await screen.findByLabelText("Idle")).toBeInTheDocument();
  });

  it("refreshes selected session messages after idle SSE", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Idle session", directory: "/workspace/project" }],
    });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...workspaceRouteMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: { ses_1: { type: "busy" } } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_1", sessionID: "ses_1" }, parts: [{ type: "text", text: "done" }] }] } },
    ], { matchByPath: true });

    renderApp(workspaceChatRoute);

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);
    await screen.findByLabelText("Live");
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_1/message"'))).toBe(true));
    const initialMessageCalls = fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"path":"/session/ses_1/message"')).length;
    vi.useFakeTimers();
    const idleEvent = new MessageEvent("opencode", {
      data: JSON.stringify({
        event: "session.idle",
        body: { type: "session.idle", properties: { sessionID: "ses_1" } },
      }),
    });

    act(() => {
      eventSources[0].dispatchEvent(idleEvent);
      eventSources[0].dispatchEvent(idleEvent);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    vi.useRealTimers();

    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"path":"/session/ses_1/message"'))).toHaveLength(initialMessageCalls + 1));
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"query":"cmTail=30"'))).toBe(true);
  });

  it("notifies completed pending sessions from other realtime sessions", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_current",
      soundAlertsEnabled: false,
      sessions: [{ id: "ses_current", title: "Current session", directory: "/workspace/project" }],
    });
    useWebStore.getState().addPendingTaskSession("ses_other", { title: "Other task", projectPath: "/workspace/project" });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: { ses_current: { type: "busy" } } } },
    ], { matchByPath: true });

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);
    await screen.findByLabelText("Live");

    act(() => {
      eventSources[0].dispatchEvent(new MessageEvent("opencode", {
        data: JSON.stringify({
          event: "session.idle",
          body: { type: "session.idle", properties: { sessionID: "ses_other" } },
        }),
      }));
    });

    await waitFor(() => expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("ses_other"));
    expect(useWebStore.getState().recentIdleSessions.ses_other).toMatchObject({ title: "Other task", projectPath: "/workspace/project" });
  });

  it("aborts busy or retry sessions from the status control", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Retry session", directory: "/workspace/project" }],
    });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...workspaceRouteMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/abort", body: { ok: true, status: 204, body: null } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: {} } },
    ], { matchByPath: true });

    renderApp(workspaceChatRoute);

    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);
    await screen.findByLabelText("Live");
    act(() => {
      eventSources[0].dispatchEvent(new MessageEvent("opencode", {
        data: JSON.stringify({
          body: {
            payload: {
              type: "session.status",
              properties: { sessionID: "ses_1", status: { type: "retry", attempt: 1, message: "Origin Time-out" } },
            },
          },
        }),
      }));
    });

    expect(await screen.findByLabelText(/Retrying/)).toBeInTheDocument();
    await userEvent.click(await screen.findByLabelText("Stop current run"));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_1/abort"'))).toBe(true));
    expect(await screen.findByLabelText("Idle")).toBeInTheDocument();
  });

  it("refreshes pending questions during console bootstrap", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/app" });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_realtime", sessionID: "ses_1", questions: [{ question: "Proceed?", header: "Confirm", options: [{ label: "Yes", description: "" }] }] }] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);

    await waitFor(() => {
      const questionCalls = fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"path":"/question"'));
      // This setup has one eligible refresh; stream-open behavior is covered
      // by the realtime hook tests with an active route.
      expect(questionCalls).toHaveLength(1);
    });
  });

  it("removes stale questions for the selected device on refresh while preserving other device questions", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      pendingQuestions: [
        { id: "q_stale_dev1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", questions: [{ question: "Stale?", header: "Old", options: [{ label: "A", description: "" }] }], createdAt: 1 },
        { id: "q_keep_dev2", deviceId: "dev_2", projectPath: "/workspace/other", sessionID: "ses_2", questions: [{ question: "Keep?", header: "Other", options: [{ label: "B", description: "" }] }], createdAt: 2 },
      ],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);

    await waitFor(() => {
      const ids = useWebStore.getState().pendingQuestions.map((q) => q.id);
      expect(ids).not.toContain("q_stale_dev1");
      expect(ids).toContain("q_keep_dev2");
    });
  });

  it("syncs permission alerts to the cloud notification history once", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/app",
      activeProjectPath: "/workspace/app",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Deploy session", directory: "/workspace/app" }],
    });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/notifications", body: { revision: 1, unreadCount: 0, notifications: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input) === "/api/notifications")).toBe(true));
    const opencodeEvents = eventSources.find((source) => String(source.url).endsWith("/opencode/events"));
    expect(opencodeEvents).toBeDefined();

    await act(async () => {
      dispatchRelayConnected(opencodeEvents!);
    });
    await screen.findByLabelText("Live");

    await act(async () => {
      opencodeEvents!.dispatchEvent(new MessageEvent("opencode", {
        data: JSON.stringify({
          projectPath: "/workspace/app",
          body: {
            payload: {
              type: "permission.asked",
              properties: { id: "per_1", sessionID: "ses_1", title: "Approve deploy" },
            },
          },
        }),
      }));
    });

    await waitFor(() => expect(useWebStore.getState().pendingPermissions).toEqual([
      expect.objectContaining({ id: "per_1", deviceId: "dev_1", projectPath: "/workspace/app" }),
    ]));
    expect(await screen.findByText("Inbox(1)")).toBeInTheDocument();
    expect(await screen.findByText(/Approve deploy needs approval\./)).toBeInTheDocument();
    // 审批提醒在本地提示的同时写入 Cloud 通知历史（触发 ServerChan³ 推送，
    // ADR-0082）；未注册的路由被 mockFetch 拒绝，由创建方内部重试。
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/api/notifications" && init?.method === "POST")).toBe(true);
    expect(useWebStore.getState().notificationHistory).toEqual([
      expect.objectContaining({ kind: "warning", title: "opencode needs approval" }),
    ]);
  });
});
