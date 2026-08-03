import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

const projectId = "projmeta_dev_1_workspaceproject";
const sessionsRoute = `/devices/dev_1/projects/${projectId}/sessions`;
const chatRoute = `${sessionsRoute}/ses_1`;

const projectResource = {
  id: projectId,
  deviceId: "dev_1",
  ownerUserId: "usr_alice",
  directory: "/workspace/project",
  accessRole: "viewer",
  createdAt: "2026-06-14T00:00:00Z",
  updatedAt: "2026-06-14T00:00:00Z",
};

const sessionResource = {
  id: "ses_1",
  deviceId: "dev_1",
  projectId,
  ownerUserId: "usr_alice",
  directory: "/workspace/project",
  title: "Shared session",
  accessRole: "viewer",
  seenAt: "2026-06-14T00:00:00Z",
};

function chatRouteMocks() {
  return [
    { path: "/api/me", body: user("alice", "member") },
    { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
    { path: "/api/resources/projects", body: { projects: [projectResource] } },
    { path: "/api/resources/sessions", body: { sessions: [sessionResource] } },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    { path: `/api/resources/projects/${projectId}`, body: projectResource },
    { path: "/api/resources/sessions/ses_1", body: sessionResource },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_secret", createdTime: 1 }, parts: [{ type: "text", text: "secret chat" }] }] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/todo", body: { ok: true, status: 200, body: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
    // Resource refresh triggered by the revoked session grant.
    { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    { path: "/api/resources/projects", body: { projects: [projectResource] } },
    { path: "/api/resources/sessions", body: { sessions: [] } },
  ];
}

function capturingEventSources(): {
  sources: Array<EventTarget & {
    url: string;
    onopen: ((event: Event) => void) | null;
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: Event) => void) | null;
    close: () => void;
  }>;
  dispatchGrantChange: () => void;
} {
  const sources: Array<EventTarget & {
    url: string;
    onopen: ((event: Event) => void) | null;
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: Event) => void) | null;
    close: () => void;
  }> = [];
  class CapturingEventSource extends EventTarget {
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    readyState = 1;
    constructor(readonly url: string | URL) {
      super();
      if (String(url).endsWith("/opencode/events")) {
        sources.push(this as never);
      }
    }
    close() {
      this.readyState = 2;
    }
  }
  vi.stubGlobal("EventSource", CapturingEventSource);
  return {
    sources,
    dispatchGrantChange: () => {
      const source = sources.find((candidate) =>
        String(candidate.url).endsWith("/opencode/events"),
      );
      if (!source) throw new Error("expected opencode event source");
      act(() => {
        source.dispatchEvent(
          new MessageEvent("opencode", {
            data: JSON.stringify({
              event: "resource_grants_changed",
              cloudOrigin: true,
              projectPath: "",
              body: {
                targetUserId: "usr_alice",
                deviceId: "dev_1",
                resourceType: "session",
                resourceId: "ses_1",
                action: "delete",
              },
            }),
          }),
        );
      });
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App authorization revocation", () => {
  it("evicts a revoked session's chat, keeps the project and device visible, and navigates to project sessions", async () => {
    const { sources, dispatchGrantChange } = capturingEventSources();
    mockFetch(chatRouteMocks(), { matchByPath: true });
    const { getPathname } = renderApp(chatRoute);

    expect(await screen.findByText("secret chat")).toBeInTheDocument();
    expect(useWebStore.getState().selectedSessionId).toBe("ses_1");
    await waitFor(() => expect(sources).toHaveLength(1));

    dispatchGrantChange();

    await waitFor(() => expect(getPathname()).toBe(sessionsRoute));
    expect(screen.queryByText("secret chat")).not.toBeInTheDocument();
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().messages).toEqual([]);
    expect(useWebStore.getState().selectedDeviceId).toBe("dev_1");
    expect(
      useWebStore.getState().devices.some((device) => device.id === "dev_1"),
    ).toBe(true);
    await waitFor(() =>
      expect(screen.queryByText("Shared session")).not.toBeInTheDocument(),
    );
  });

  it("navigates out and clears selection when the selected project loses authorization while the device stays visible", async () => {
    const { sources, dispatchGrantChange } = capturingEventSources();
    mockFetch(
      [
        ...chatRouteMocks().slice(0, 16),
        // Project resource refresh returns no projects, session resource
        // refresh still reports the session grant.
        { path: "/api/resources/projects", body: { projects: [] } },
        { path: "/api/resources/sessions", body: { sessions: [sessionResource] } },
      ],
      { matchByPath: true },
    );
    const { getPathname } = renderApp(chatRoute);

    expect(await screen.findByText("secret chat")).toBeInTheDocument();
    await waitFor(() => expect(sources).toHaveLength(1));

    dispatchGrantChange();

    await waitFor(() => expect(getPathname()).toBe("/devices/dev_1/projects"));
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().activeProjectPath).toBe("");
    expect(useWebStore.getState().projectPath).toBe("");
    expect(useWebStore.getState().selectedDeviceId).toBe("dev_1");
    expect(
      useWebStore.getState().devices.some((device) => device.id === "dev_1"),
    ).toBe(true);
    expect(screen.queryByText("secret chat")).not.toBeInTheDocument();
  });

  it("purges the routed session's local data before navigating when the selected project loses authorization", async () => {
    const { sources, dispatchGrantChange } = capturingEventSources();
    mockFetch(
      [
        ...chatRouteMocks().slice(0, 16),
        { path: "/api/resources/projects", body: { projects: [] } },
        { path: "/api/resources/sessions", body: { sessions: [sessionResource] } },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      messagesBySessionKey: {
        "dev_1:ses_1": [{ info: { id: "cached_secret" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_1: "secret draft" },
      promptAgentBySessionId: { ses_1: "plan" },
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo", content: "secret todo", status: "pending", priority: "medium" },
        ],
      },
      selectedModelBySessionId: { ses_1: { providerID: "p", modelID: "m" } },
      olderMessagesAvailableBySessionId: { ses_1: true },
    });
    const { getPathname } = renderApp(chatRoute);

    expect(await screen.findByText("secret chat")).toBeInTheDocument();
    await waitFor(() => expect(sources).toHaveLength(1));

    dispatchGrantChange();

    await waitFor(() => expect(getPathname()).toBe("/devices/dev_1/projects"));
    const state = useWebStore.getState();
    expect(state.messagesBySessionKey).toEqual({});
    expect(state.promptDraftBySessionId).toEqual({});
    expect(state.promptAgentBySessionId).toEqual({});
    expect(state.todosBySessionKey).toEqual({});
    expect(state.selectedModelBySessionId).toEqual({});
    expect(state.olderMessagesAvailableBySessionId).toEqual({});
    expect(state.selectedSessionId).toBe("");
    expect(state.messages).toEqual([]);
  });

  it("purges an unauthorized deep-linked session's local data once resources are authoritative and navigates away", async () => {
    mockFetch(
      [
        { path: "/api/me", body: user("alice", "member") },
        { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
        { path: "/api/resources/projects", body: { projects: [projectResource] } },
        { path: "/api/resources/sessions", body: { sessions: [] } },
        { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
        { path: `/api/resources/projects/${projectId}`, body: projectResource },
        { path: "/api/resources/sessions/ses_1", status: 404, body: { error: { message: "not found" } } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      messagesBySessionKey: {
        "dev_1:ses_1": [{ info: { id: "stale_secret" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_1: "stale draft" },
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo", content: "stale todo", status: "pending", priority: "medium" },
        ],
      },
      selectedModelBySessionId: { ses_1: { providerID: "p", modelID: "m" } },
      olderMessagesAvailableBySessionId: { ses_1: true },
    });
    const { getPathname } = renderApp(chatRoute);

    await waitFor(() => expect(getPathname()).toBe(sessionsRoute));
    const state = useWebStore.getState();
    expect(state.messagesBySessionKey).toEqual({});
    expect(state.promptDraftBySessionId).toEqual({});
    expect(state.todosBySessionKey).toEqual({});
    expect(state.selectedModelBySessionId).toEqual({});
    expect(state.olderMessagesAvailableBySessionId).toEqual({});
    expect(state.selectedSessionId).toBe("");
  });

  it("purges cached sessions of a project absent from the first authoritative snapshot after reload", async () => {
    const revokedProjectId = "projmeta_dev_1_workspacerevoked";
    mockFetch(
      [
        { path: "/api/me", body: user("alice", "member") },
        { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
        { path: "/api/resources/projects", body: { projects: [projectResource] } },
        { path: "/api/resources/sessions", body: { sessions: [] } },
        { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      sessionsByProjectKey: {
        "dev_1:/workspace/revoked": [
          { id: "ses_revoked", directory: "/workspace/revoked" },
        ],
      },
      sessionProjectIndex: {
        ses_revoked: {
          projectPath: "/workspace/revoked",
          projectID: revokedProjectId,
          deviceId: "dev_1",
        },
      },
      messagesBySessionKey: {
        "dev_1:ses_revoked": [{ info: { id: "cached_secret" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_revoked: "secret draft" },
      todosBySessionKey: {
        "dev_1:ses_revoked": [
          { id: "todo", content: "secret todo", status: "pending", priority: "medium" },
        ],
      },
      selectedModelBySessionId: { ses_revoked: { providerID: "p", modelID: "m" } },
    });
    renderApp("/devices/dev_1/projects");

    await waitFor(() => {
      const state = useWebStore.getState();
      expect(state.sessionsByProjectKey["dev_1:/workspace/revoked"]).toEqual([]);
      expect(state.sessionProjectIndex["ses_revoked"]).toBeUndefined();
      expect(state.messagesBySessionKey["dev_1:ses_revoked"]).toBeUndefined();
      expect(state.promptDraftBySessionId["ses_revoked"]).toBeUndefined();
      expect(state.todosBySessionKey["dev_1:ses_revoked"]).toBeUndefined();
      expect(state.selectedModelBySessionId["ses_revoked"]).toBeUndefined();
    });
  });
});
