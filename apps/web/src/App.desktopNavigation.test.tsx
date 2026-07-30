import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { notifications } from "@mantine/notifications";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

const device = { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" };
const projectId = "projmeta_dev_1_workspaceapp";
const project = { id: "proj_open", worktree: "/workspace/app", vcs: "git", lastActivityAt: "2026-07-29T00:00:00Z" };
const projectResource = {
  id: projectId,
  deviceId: "dev_1",
  ownerUserId: "usr_alice",
  directory: "/workspace/app",
  opencodeProjectId: "proj_open",
  title: "app",
  createdAt: "",
  updatedAt: "",
};
const session = { id: "ses_1", title: "Build", directory: "/workspace/app" };
const sessionResource = {
  id: "ses_1",
  deviceId: "dev_1",
  projectId,
  ownerUserId: "usr_alice",
  directory: "/workspace/app",
  seenAt: "",
};
const projectPath = `/devices/dev_1/projects`;
const sessionPath = `${projectPath}/${projectId}/sessions`;
const chatPath = `${sessionPath}/ses_1`;

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  notifications.clean();
  localStorage.clear();
  resetStore();
});

describe("desktop hierarchical workspace navigation", () => {
  it("replaces the single navigator through Device, Project, and Session routes", async () => {
    mockFetch(workspaceMocks(), { matchByPath: true });
    const { container } = renderApp("/");

    await screen.findByRole("heading", { name: "Device" });
    const navigator = workspaceNavigator(container);
    expect(navigator).toHaveAttribute("aria-label", "Workspace navigation");
    expect(within(navigator).getByRole("heading", { name: "Device" })).toBeInTheDocument();
    expect(navigator.querySelector(".mobile-device-panel")).not.toBeNull();
    expect(navigator.querySelector(".project-panel")).toBeNull();
    expect(navigator.querySelector(".session-list-panel")).toBeNull();

    await userEvent.click(within(navigator).getByRole("button", { name: /Mac/ }));
    expect(await within(navigator).findByRole("heading", { name: "Mac" })).toBeInTheDocument();
    expect(navigator.querySelector(".mobile-device-panel")).toBeNull();

    await userEvent.click(within(navigator).getByRole("button", { name: "Back to devices" }));
    expect(await within(navigator).findByRole("heading", { name: "Device" })).toBeInTheDocument();

    await userEvent.click(within(navigator).getByRole("button", { name: /Mac/ }));
    await userEvent.click(await within(navigator).findByRole("button", { name: /app/ }));
    expect(await within(navigator).findByRole("heading", { name: "app" })).toBeInTheDocument();
    expect(await within(navigator).findByText("Build")).toBeInTheDocument();
    expect(navigator.querySelector(".project-panel")).toBeNull();
    expect(navigator.querySelector(".session-list-panel")).not.toBeNull();

    await userEvent.click(within(navigator).getByRole("button", { name: "Back to projects" }));
    expect(await within(navigator).findByRole("heading", { name: "Mac" })).toBeInTheDocument();
    expect(navigator.querySelector(".session-list-panel")).toBeNull();

    await userEvent.click(await within(navigator).findByRole("button", { name: /app/ }));
    const sessionButton = navigator.querySelector<HTMLButtonElement>(".session-card-main-button");
    if (!sessionButton) throw new Error("session button not found");
    await userEvent.click(sessionButton);
    expect(await screen.findByText("Loaded message")).toBeInTheDocument();
    expect(navigator.querySelector(".session-list-panel")).not.toBeNull();
    expect(within(navigator).getByRole("heading", { name: "app" })).toBeInTheDocument();
    expect(navigator.querySelector('[data-session-key="ses_1"]')).not.toBeNull();
  });

  it("hydrates a direct canonical chat link with Session navigation and Chat together", async () => {
    mockFetch(workspaceMocks(), { matchByPath: true });
    const { container } = renderApp(chatPath);

    expect(await screen.findByText("Loaded message")).toBeInTheDocument();
    const navigator = workspaceNavigator(container);
    expect(navigator.querySelector(".session-list-panel")).not.toBeNull();
    expect(within(navigator).getByText("Build")).toBeInTheDocument();
    expect(within(navigator).getByRole("heading", { name: "app" })).toBeInTheDocument();
  });

  it("keeps a desktop Sessions route list-only until a Session is clicked", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/app",
      activeProjectPath: "/workspace/app",
      sessions: [session],
      sessionsByProjectKey: { "dev_1:/workspace/app": [session] },
      selectedSessionId: "ses_1",
      selectedSessionIdByProjectKey: { "dev_1:/workspace/app": "ses_1" },
      messages: [{ info: { id: "msg_old", role: "assistant" }, parts: [{ id: "part_old", type: "text", text: "Old cached Chat" }] }],
      messagesBySessionKey: { "dev_1:ses_1": [{ info: { id: "msg_old", role: "assistant" }, parts: [{ id: "part_old", type: "text", text: "Old cached Chat" }] }] },
    });
    mockFetch(workspaceMocks(), { matchByPath: true });
    const { container } = renderApp(sessionPath);

    await screen.findByRole("navigation", { name: "Workspace navigation" });
    const navigator = workspaceNavigator(container);
    await waitFor(() => {
      expect(useWebStore.getState().selectedSessionId).toBe("");
      expect(useWebStore.getState().messages).toEqual([]);
    });
    expect(within(navigator).getByText("Build")).toBeInTheDocument();
    expect(useWebStore.getState().selectedSessionIdByProjectKey["dev_1:/workspace/app"]).toBe("ses_1");
    expect(screen.queryByText("Old cached Chat")).not.toBeInTheDocument();
    expect(screen.getByText("Select a session to load its latest messages.")).toBeInTheDocument();

    const sessionButton = navigator.querySelector<HTMLButtonElement>(".session-card-main-button");
    if (!sessionButton) throw new Error("session button not found");
    await userEvent.click(sessionButton);
    expect(await screen.findByText("Loaded message")).toBeInTheDocument();
  });

  it("uses the canonical URL project ID when resource lists are empty", async () => {
    mockFetch(coldCanonicalMocks([{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "part_1", type: "text", text: "Cold loaded message" }] }]), { matchByPath: true });
    const { container, getPathname } = renderApp(sessionPath);

    await screen.findByRole("navigation", { name: "Workspace navigation" });
    const navigator = workspaceNavigator(container);
    expect(within(navigator).getByText("Build")).toBeInTheDocument();
    const sessionButton = navigator.querySelector<HTMLButtonElement>(".session-card-main-button");
    if (!sessionButton) throw new Error("session button not found");
    await userEvent.click(sessionButton);

    await waitFor(() => expect(getPathname()).toBe(chatPath));
    expect(await screen.findByText("Cold loaded message")).toBeInTheDocument();
  });

  it("uses the direct Chat URL project ID for internal tool links after a cold resolve", async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    mockFetch(coldCanonicalMocks([{
      info: { id: "msg_tool", role: "assistant" },
      parts: [{ id: "part_tool", type: "tool", tool: "shell", state: { status: "completed", output: "ok" } }],
    }]), { matchByPath: true });
    const { getPathname } = renderApp(chatPath);

    await screen.findByText("shell");
    await userEvent.click(screen.getByRole("button", { name: "Details" }));

    await waitFor(() => expect(getPathname()).toBe(`${chatPath}/tools/msg_tool/part_tool`));
  });

  it("clears stale session data on Device route without losing the selected device or reopening Chat", async () => {
    useWebStore.setState({
      devices: [device],
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/app",
      activeProjectPath: "/workspace/app",
      sessions: [session],
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_old", role: "assistant" }, parts: [{ id: "part_old", type: "text", text: "Old message" }] }],
    });
    mockFetch(workspaceMocks(), { matchByPath: true });
    const { container } = renderApp("/");

    await screen.findByRole("heading", { name: "Device" });
    expect(within(workspaceNavigator(container)).getByRole("heading", { name: "Device" })).toBeInTheDocument();
    await waitFor(() => {
      expect(useWebStore.getState().selectedSessionId).toBe("");
      expect(useWebStore.getState().messages).toEqual([]);
    });
    expect(useWebStore.getState().selectedDeviceId).toBe("dev_1");
    expect(screen.queryByText("Old message")).not.toBeInTheDocument();
    expect(workspaceNavigator(container).querySelector(".project-panel")).toBeNull();
  });

  it("does not skip Device on desktop when only one device exists", async () => {
    mockFetch(workspaceMocks(), { matchByPath: true });
    const { container } = renderApp("/");

    await screen.findByRole("heading", { name: "Device" });
    expect(within(workspaceNavigator(container)).getByRole("heading", { name: "Device" })).toBeInTheDocument();
    await waitFor(() => expect(workspaceNavigator(container).querySelector(".mobile-device-panel")).not.toBeNull());
    expect(workspaceNavigator(container).querySelector(".project-panel")).toBeNull();
  });
});

describe("desktop manual project paths", () => {
  it("navigates a known resource directly and lets route hydration load sessions once", async () => {
    const fetchMock = mockFetch(workspaceMocks(), { matchByPath: true });
    renderApp(projectPath);

    const input = await screen.findByLabelText("Project path");
    await userEvent.clear(input);
    await userEvent.type(input, "/workspace/app");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    await screen.findAllByText("Build");
    expect(document.querySelector(".workspace-navigator .session-list-panel")).not.toBeNull();
    await waitFor(() => expect(sessionRequests(fetchMock)).toHaveLength(1));
  });

  it("primes an unknown path, refreshes its resource, and navigates to Session", async () => {
    const manualPath = "/workspace/manual";
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [device] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_manual", worktree: manualPath, vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_manual", title: "Manual session", directory: manualPath }] } },
    ], { matchByPath: true });
    const { container } = renderApp(projectPath);

    const input = await screen.findByLabelText("Project path");
    await userEvent.type(input, manualPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await within(workspaceNavigator(container)).findByText("Manual session")).toBeInTheDocument();
    expect(workspaceNavigator(container).querySelector(".session-list-panel")).not.toBeNull();
  });

  it("shows a clear error and stays on Project when a resource cannot be resolved", async () => {
    const missingPath = "/workspace/missing";
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [device] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    const { container } = renderApp(projectPath);

    await userEvent.type(await screen.findByLabelText("Project path"), missingPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(`Unable to open project: no project resource was created for ${missingPath}`)).toBeInTheDocument();
    expect(workspaceNavigator(container).querySelector(".project-panel")).not.toBeNull();
    expect(workspaceNavigator(container).querySelector(".session-list-panel")).toBeNull();
  });

  it("only lets the newest rapid manual Open navigate", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstPath = "/workspace/first";
    const secondPath = "/workspace/second";
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", delay: new Promise<void>((resolve) => { releaseFirst = resolve; }), body: { ok: true, status: 200, body: [{ id: "ses_first", title: "First", directory: firstPath }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_second", title: "Second", directory: secondPath }] } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);
    const input = await screen.findByLabelText("Project path");

    await userEvent.type(input, firstPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(sessionRequests(fetchMock)).toHaveLength(1));
    const firstSignal = sessionRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;

    await userEvent.clear(input);
    await userEvent.type(input, secondPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    const expectedPath = `${projectPath}/${projectResourceId(secondPath)}/sessions`;
    await waitFor(() => expect(getPathname()).toBe(expectedPath));
    expect(firstSignal.aborted).toBe(true);
    await act(async () => { releaseFirst?.(); });
    expect(getPathname()).toBe(expectedPath);
  });

  it("cancels a pending manual Open after returning to Devices", async () => {
    let releaseSessions: (() => void) | undefined;
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", delay: new Promise<void>((resolve) => { releaseSessions = resolve; }), body: { ok: true, status: 200, body: [{ id: "ses_late", title: "Late", directory: "/workspace/late" }] } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await userEvent.type(await screen.findByLabelText("Project path"), "/workspace/late");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(sessionRequests(fetchMock)).toHaveLength(1));
    const signal = sessionRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;
    await userEvent.click(screen.getByRole("button", { name: "Back to devices" }));

    await waitFor(() => expect(signal.aborted).toBe(true));
    await act(async () => { releaseSessions?.(); });
    expect(getPathname()).toBe("/");
    expect(screen.queryByText(/Unable to open project/)).not.toBeInTheDocument();
  });

  it("stops manual Open when loading Sessions fails", async () => {
    const failedPath = "/workspace/sessions-failed";
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: false, status: 503, error: "sessions unavailable", body: null } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await waitFor(() => expect(projectListRequests(fetchMock)).toHaveLength(2));
    await waitFor(() => expect(projectMetadataRequests(fetchMock)).toHaveLength(2));
    const metadataRequestsBeforeOpen = projectMetadataRequests(fetchMock).length;
    await userEvent.type(await screen.findByLabelText("Project path"), failedPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(/Unable to open project: load sessions failed: .*sessions unavailable/)).toBeInTheDocument();
    expect(projectListRequests(fetchMock)).toHaveLength(2);
    expect(projectMetadataRequests(fetchMock)).toHaveLength(metadataRequestsBeforeOpen);
    expect(getPathname()).toBe(projectPath);
  });

  it("reports OpenCode project refresh failures as metadata failures", async () => {
    const failedPath = "/workspace/project-refresh-failed";
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_failed", title: "Failed refresh", directory: failedPath }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: false, status: 503, error: "projects unavailable", body: null } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await waitFor(() => expect(projectListRequests(fetchMock)).toHaveLength(2));
    await waitFor(() => expect(projectMetadataRequests(fetchMock)).toHaveLength(2));
    const metadataRequestsBeforeOpen = projectMetadataRequests(fetchMock).length;
    await userEvent.type(await screen.findByLabelText("Project path"), failedPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(/Unable to open project: refresh project metadata failed: .*projects unavailable/)).toBeInTheDocument();
    expect(projectListRequests(fetchMock)).toHaveLength(3);
    expect(projectMetadataRequests(fetchMock)).toHaveLength(metadataRequestsBeforeOpen);
    expect(getPathname()).toBe(projectPath);
  });

  it("reports resource list failures separately from a successful missing-resource response", async () => {
    const failedPath = "/workspace/refresh-failed";
    mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_failed", title: "Failed refresh", directory: failedPath }] } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await userEvent.type(await screen.findByLabelText("Project path"), failedPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(/Unable to open project: refresh project metadata failed: request failed: 503/)).toBeInTheDocument();
    expect(screen.queryByText(/no project resource was created/)).not.toBeInTheDocument();
    expect(getPathname()).toBe(projectPath);
  });
});

describe("mobile Device actions", () => {
  it.each([320, 375])("keeps the %dpx Device header limited to Refresh and Add", async (width) => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [device, { ...device, id: "dev_2", name: "Other" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    ], { matchByPath: true });
    renderApp("/");

    await screen.findByRole("heading", { name: "Devices" });
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share current" })).not.toBeInTheDocument();
  });
});

function workspaceMocks() {
  return [
    { path: "/api/me", body: user("alice", "member") },
    { path: "/api/devices", body: { devices: [device] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [project] } },
    { path: "/api/resources/projects", body: { projects: [projectResource] } },
    { path: `/api/resources/projects/${projectId}`, body: projectResource },
    { path: "/api/resources/sessions", body: { sessions: [sessionResource] } },
    { path: "/api/resources/sessions/ses_1", body: sessionResource },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [session] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "part_1", type: "text", text: "Loaded message" }] }] } },
  ];
}

function coldCanonicalMocks(messages: unknown[]) {
  return [
    { path: "/api/me", body: user("alice", "member") },
    { path: "/api/devices", body: { devices: [device] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
    { path: "/api/resources/projects", body: { projects: [] } },
    { path: `/api/resources/projects/${projectId}`, body: projectResource },
    { path: "/api/resources/sessions", body: { sessions: [] } },
    { path: "/api/resources/sessions/ses_1", body: sessionResource },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [session] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: messages } },
  ];
}

function manualBootstrapMocks() {
  return [
    { path: "/api/me", body: user("alice", "member") },
    { path: "/api/devices", body: { devices: [device] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
    { path: "/api/resources/projects", body: { projects: [] } },
    { path: "/api/resources/sessions", body: { sessions: [] } },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
  ];
}

function projectResourceId(directory: string) {
  return `projmeta_dev_1_${directory.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
}

function workspaceNavigator(container: HTMLElement) {
  const navigator = container.querySelector<HTMLElement>(".workspace-navigator");
  if (!navigator) throw new Error("workspace navigator not found");
  return navigator;
}

function sessionRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.filter(([input, init]) => {
    if (
      new URL(String(input), window.location.origin).pathname ===
      `/api/resources/projects/${projectId}/sessions`
    )
      return true;
    try {
      return JSON.parse(String(init?.body || "{}")).path === "/session";
    } catch {
      return false;
    }
  });
}

function projectListRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return opencodeRequests(fetchMock, "/project");
}

function projectMetadataRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.filter(([input]) => new URL(String(input), window.location.origin).pathname === "/api/resources/projects");
}

function opencodeRequests(fetchMock: ReturnType<typeof mockFetch>, requestPath: string) {
  return fetchMock.mock.calls.filter(([, init]) => {
    try {
      return JSON.parse(String(init?.body || "{}")).path === requestPath;
    } catch {
      return false;
    }
  });
}
