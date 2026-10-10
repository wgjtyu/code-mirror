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
  it("shows persisted sessions on Devices without scanning every project catalog", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [device] } },
      { path: "/api/resources/projects", body: { projects: [projectResource] } },
      { path: "/api/resources/sessions", body: { sessions: [{ ...sessionResource, title: "Persisted", parentState: "root", lastActivityTime: Date.now() }] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    ], { matchByPath: true });
    renderApp("/");

    expect(await screen.findByRole("link", { name: "Open Persisted" })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => /\/api\/resources\/projects\/[^/]+\/sessions/.test(String(input)))).toBe(false);
  });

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
    // 移动端折叠工具行不再有 Details 按钮，点击整行跳转工具详情路由。
    await userEvent.click(screen.getByRole("button", { name: "Open Used shell details" }));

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
    await waitFor(() => expect(currentProjectRequests(fetchMock)).toHaveLength(0));
    await waitFor(() => expect(sessionHydrationRequests(fetchMock)).toHaveLength(2));
  });

  it("resolves an unknown non-git path via OpenCode current project, navigates by opaque resource id, and never triggers /session or the /project catalog", async () => {
    const manualPath = "/workspace/manual";
    const canonicalWorktree = "/workspace/manual";
    const resourceId = projectResourceId(canonicalWorktree);
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", body: { ok: true, status: 200, body: { id: "proj_manual", worktree: canonicalWorktree, vcs: "git" } } },
      { path: "/api/resources/projects", body: { projects: [
        {
          id: resourceId,
          deviceId: "dev_1",
          ownerUserId: "usr_test",
          directory: canonicalWorktree,
          opencodeProjectId: "proj_manual",
          title: "manual",
          createdAt: "",
          updatedAt: "",
        },
      ] } },
      { path: `/api/resources/projects/${resourceId}/sessions`, body: { items: [
        { id: "ses_manual", title: "Manual session", directory: canonicalWorktree, lastActivityAt: "" },
      ], archivedCount: 0, preferenceRevision: 1, catalogRevision: "rev", truncated: false } },
    ], { matchByPath: true });
    const { container, getPathname } = renderApp(projectPath);

    await waitFor(() => expect(projectMetadataRequests(fetchMock)).toHaveLength(2));
    const input = await screen.findByLabelText("Project path");
    await userEvent.type(input, manualPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    const expectedPath = `${projectPath}/${resourceId}/sessions`;
    await waitFor(() => expect(getPathname()).toBe(expectedPath));
    await waitFor(() => expect(workspaceNavigator(container).querySelector(".session-list-panel")).not.toBeNull());
    expect(currentProjectRequests(fetchMock)).toHaveLength(1);
    expect(opencodeSessionRequests(fetchMock)).toHaveLength(0);
    const manualCall = currentProjectRequests(fetchMock)[0];
    const body = JSON.parse(String(manualCall?.[1]?.body || "{}"));
    expect(body.path).toBe("/project/current");
    expect(body.projectPath).toBe(manualPath);
    expect(getPathname()).not.toContain(encodeURIComponent(manualPath));
  });

  it("loads Pi projects through the coding-agent catalog without calling OpenCode", async () => {
    const piDevice = { ...device, backendKind: "hybrid" };
    const piProjectId = "pi_project_1";
    const piProject = { id: piProjectId, deviceId: "dev_1", title: "Pi project" };
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [piDevice] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [piProject] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [piProject] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [piProject] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "session.list", body: { sessions: [{ id: "pis_session_1", deviceId: "dev_1", projectId: piProjectId, title: "Pi session", messageCount: 0, persisted: true, active: false }] } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(`/devices/${device.id}/projects`);

    await waitFor(() =>
      expect(useWebStore.getState().projectsByDeviceId.dev_1).toEqual([
        expect.objectContaining({ id: piProjectId, worktree: `pi-project:${piProjectId}` }),
      ]),
    );
    expect(document.body.textContent).not.toContain("/workspace/pi");
    await userEvent.click(screen.getByRole("button", { name: "Pi project" }));

    await waitFor(() => expect(getPathname()).toBe(`/devices/dev_1/projects/${piProjectId}/sessions`));
    expect(await screen.findByText("Pi session")).toBeInTheDocument();
    expect(currentProjectRequests(fetchMock)).toHaveLength(0);
    expect(opencodeSessionRequests(fetchMock)).toHaveLength(0);
    const piOpencodePaths = fetchMock.mock.calls
      .filter(([input]) => new URL(String(input), window.location.origin).pathname === "/api/devices/dev_1/opencode")
      .map(([, init]) => JSON.parse(String(init?.body || "{}")).path);
    expect(piOpencodePaths.filter((path) => path !== "/project")).toEqual([]);
    expect(fetchMock.mock.calls.some(([input]) => new URL(String(input), window.location.origin).pathname === `/api/resources/projects/${piProjectId}`)).toBe(true);
    expect(fetchMock.mock.calls.some(([, init]) => JSON.parse(String(init?.body || "{}")).operation === "session.list")).toBe(true);
  });

  it("opens a Pi project card without exposing a manual path input", async () => {
    const piDevice = { ...device, backendKind: "pi" };
    const piProjectId = "pi_project_windows";
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [piDevice] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [{ id: piProjectId, deviceId: "dev_1", title: "Pi project" }] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [{ id: piProjectId, deviceId: "dev_1", title: "Pi project" }] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [{ id: piProjectId, deviceId: "dev_1", title: "Pi project" }] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "session.list", body: { sessions: [] } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await waitFor(() => expect(useWebStore.getState().projectsByDeviceId.dev_1).toHaveLength(1));
    expect(screen.queryByLabelText("Project path")).not.toBeInTheDocument();
    const projectResourcesBeforeOpen = projectMetadataRequests(fetchMock).length;
    await userEvent.click(screen.getByRole("button", { name: "Pi project" }));

    await waitFor(() => expect(getPathname()).toBe(`${projectPath}/${piProjectId}/sessions`));
    expect(projectMetadataRequests(fetchMock)).toHaveLength(projectResourcesBeforeOpen);
    expect(currentProjectRequests(fetchMock)).toHaveLength(0);
  });

  it("matches the resource list by canonical returned worktree, not the entered directory", async () => {
    const enteredPath = "/Users/ztyu/workspace/wfNest";
    const canonicalWorktree = "/Users/ztyu/workspace/wfNest/nested/repo";
    const canonicalResourceId = projectResourceId(canonicalWorktree);
    mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", skipTracking: true, body: { ok: true, status: 200, body: { id: "proj_canonical", worktree: canonicalWorktree, vcs: "git" } } },
      { path: "/api/resources/projects", body: { projects: [
        {
          id: canonicalResourceId,
          deviceId: "dev_1",
          ownerUserId: "usr_test",
          directory: canonicalWorktree,
          opencodeProjectId: "proj_canonical",
          title: "repo",
          createdAt: "",
          updatedAt: "",
        },
      ] } },
      { path: `/api/resources/projects/${canonicalResourceId}/sessions`, body: { items: [], archivedCount: 0, preferenceRevision: 1, catalogRevision: "rev", truncated: false } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    const input = await screen.findByLabelText("Project path");
    await userEvent.type(input, enteredPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    const expectedPath = `${projectPath}/${canonicalResourceId}/sessions`;
    await waitFor(() => expect(getPathname()).toBe(expectedPath));
    expect(getPathname()).not.toContain(encodeURIComponent(enteredPath));
    expect(getPathname()).not.toContain(encodeURIComponent(canonicalWorktree));
  });

  it("rejects an empty or whitespace-only canonical worktree from the current project response", async () => {
    const manualPath = "/workspace/manual";
    mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", skipTracking: true, body: { ok: true, status: 200, body: { id: "proj_manual", worktree: "   ", vcs: "git" } } },
    ], { matchByPath: true });
    const { container } = renderApp(projectPath);

    await userEvent.type(await screen.findByLabelText("Project path"), manualPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(/canonical worktree/)).toBeInTheDocument();
    expect(workspaceNavigator(container).querySelector(".project-panel")).not.toBeNull();
    expect(workspaceNavigator(container).querySelector(".session-list-panel")).toBeNull();
  });

  it("reports a successful current project but missing resource with a precise error", async () => {
    const manualPath = "/workspace/missing";
    mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", skipTracking: true, body: { ok: true, status: 200, body: { id: "proj_missing", worktree: manualPath, vcs: "git" } } },
      { path: "/api/resources/projects", body: { projects: [] } },
    ], { matchByPath: true });
    const { container, getPathname } = renderApp(projectPath);

    await userEvent.type(await screen.findByLabelText("Project path"), manualPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(`Unable to open project: no durable resource was persisted for ${manualPath}`)).toBeInTheDocument();
    expect(workspaceNavigator(container).querySelector(".project-panel")).not.toBeNull();
    expect(workspaceNavigator(container).querySelector(".session-list-panel")).toBeNull();
    expect(getPathname()).toBe(projectPath);
  });

  it("only lets the newest rapid manual Open navigate", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstPath = "/workspace/first";
    const secondPath = "/workspace/second";
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", delay: new Promise<void>((resolve) => { releaseFirst = resolve; }), body: { ok: true, status: 200, body: { id: "proj_first", worktree: firstPath, vcs: "git" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", body: { ok: true, status: 200, body: { id: "proj_second", worktree: secondPath, vcs: "git" } } },
      { path: "/api/resources/projects", body: { projects: [
        {
          id: projectResourceId(secondPath),
          deviceId: "dev_1",
          ownerUserId: "usr_test",
          directory: secondPath,
          opencodeProjectId: "proj_second",
          title: "second",
          createdAt: "",
          updatedAt: "",
        },
      ] } },
      { path: `/api/resources/projects/${projectResourceId(secondPath)}/sessions`, body: { items: [], archivedCount: 0, preferenceRevision: 1, catalogRevision: "rev", truncated: false } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);
    const input = await screen.findByLabelText("Project path");

    await userEvent.type(input, firstPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(currentProjectRequests(fetchMock)).toHaveLength(1));
    const firstSignal = currentProjectRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;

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
    let releaseCurrent: (() => void) | undefined;
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", delay: new Promise<void>((resolve) => { releaseCurrent = resolve; }), body: { ok: true, status: 200, body: { id: "proj_late", worktree: "/workspace/late", vcs: "git" } } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await userEvent.type(await screen.findByLabelText("Project path"), "/workspace/late");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(currentProjectRequests(fetchMock)).toHaveLength(1));
    const signal = currentProjectRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;
    await userEvent.click(screen.getByRole("button", { name: "Back to devices" }));

    await waitFor(() => expect(signal.aborted).toBe(true));
    await act(async () => { releaseCurrent?.(); });
    expect(getPathname()).toBe("/");
    expect(screen.queryByText(/Unable to open project/)).not.toBeInTheDocument();
  });

  it("cancels a pending manual Open when the project path input is edited after submit", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstPath = "/workspace/first";
    const secondPath = "/workspace/second";
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", delay: new Promise<void>((resolve) => { releaseFirst = resolve; }), body: { ok: true, status: 200, body: { id: "proj_first", worktree: firstPath, vcs: "git" } } },
    ], { matchByPath: true });
    const { container, getPathname } = renderApp(projectPath);

    const input = await screen.findByLabelText("Project path");
    await userEvent.type(input, firstPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(currentProjectRequests(fetchMock)).toHaveLength(1));
    const firstSignal = currentProjectRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;

    // Editing the input to a different directory must obsolete the in-flight
    // submit so its eventual resolution cannot navigate or surface a stale error.
    await userEvent.clear(input);
    await userEvent.type(input, secondPath);

    await waitFor(() => expect(firstSignal.aborted).toBe(true));
    await act(async () => { releaseFirst?.(); });
    expect(getPathname()).toBe(projectPath);
    expect(workspaceNavigator(container).querySelector(".session-list-panel")).toBeNull();
    expect(screen.queryByText(/Unable to open project/)).not.toBeInTheDocument();
  });

  it("stops manual Open when resolving the current project fails", async () => {
    const failedPath = "/workspace/resolve-failed";
    const fetchMock = mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", body: { ok: false, status: 503, error: "projects unavailable", body: null } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await waitFor(() => expect(projectListRequests(fetchMock)).toHaveLength(2));
    await waitFor(() => expect(projectMetadataRequests(fetchMock)).toHaveLength(2));
    const resourcesBeforeOpen = projectMetadataRequests(fetchMock).length;
    await userEvent.type(await screen.findByLabelText("Project path"), failedPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(/Unable to open project: resolve current project failed: .*projects unavailable/)).toBeInTheDocument();
    expect(currentProjectRequests(fetchMock)).toHaveLength(1);
    expect(projectMetadataRequests(fetchMock)).toHaveLength(resourcesBeforeOpen);
    expect(getPathname()).toBe(projectPath);
  });

  it("reports resource list failures separately from a successful current project response", async () => {
    const failedPath = "/workspace/refresh-failed";
    mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", body: { ok: true, status: 200, body: { id: "proj_failed", worktree: failedPath, vcs: "git" } } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
    ], { matchByPath: true });
    const { getPathname } = renderApp(projectPath);

    await userEvent.type(await screen.findByLabelText("Project path"), failedPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(/Unable to open project: load durable project resource failed: request failed: 503/)).toBeInTheDocument();
    expect(screen.queryByText(/no durable resource was persisted/)).not.toBeInTheDocument();
    expect(getPathname()).toBe(projectPath);
  });

  it("preserves prior resource state when the resource list returns a malformed success body", async () => {
    const existingResourceId = projectResourceId("/workspace/existing");
    const manualPath = "/workspace/missing";
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [device] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      {
        path: "/api/resources/projects",
        body: { projects: [{
          id: existingResourceId,
          deviceId: "dev_1",
          ownerUserId: "usr_test",
          directory: "/workspace/existing",
          opencodeProjectId: "proj_existing",
          title: "existing",
          createdAt: "",
          updatedAt: "",
        }] },
      },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      {
        path: "/api/resources/projects",
        body: { projects: [{
          id: existingResourceId,
          deviceId: "dev_1",
          ownerUserId: "usr_test",
          directory: "/workspace/existing",
          opencodeProjectId: "proj_existing",
          title: "existing",
          createdAt: "",
          updatedAt: "",
        }] },
      },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", skipTracking: true, body: { ok: true, status: 200, body: { id: "proj_missing", worktree: manualPath, vcs: "git" } } },
      { path: "/api/resources/projects", raw: true, body: { unexpected: true } },
    ], { matchByPath: true });
    const { container, getPathname } = renderApp(projectPath);

    await screen.findByLabelText("Project path");
    await waitFor(() => expect(projectMetadataRequests(fetchMock)).toHaveLength(2));
    const projectListCallsBefore = projectListRequests(fetchMock).length;

    await userEvent.type(screen.getByLabelText("Project path"), manualPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByText(/load durable project resource failed: project resources response is missing a projects array/)).toBeInTheDocument();
    expect(getPathname()).toBe(projectPath);
    expect(workspaceNavigator(container).querySelector(".session-list-panel")).toBeNull();
    // The previously known resource must remain visible: the project card for
    // the existing directory is still rendered in the project panel.
    expect(screen.getByText("existing")).toBeInTheDocument();
    // The malformed resource-list call must not have triggered an extra
    // bootstrap project list (GET /project) or session list (GET /session).
    expect(projectListRequests(fetchMock).length).toBe(projectListCallsBefore);
    expect(opencodeSessionRequests(fetchMock)).toHaveLength(0);
  });

  it("keeps navigation correct when a background refresh of resources lands before our list", async () => {
    const manualPath = "/workspace/manual";
    const canonicalResourceId = projectResourceId(manualPath);
    mockFetch([
      ...manualBootstrapMocks(),
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", body: { ok: true, status: 200, body: { id: "proj_manual", worktree: manualPath, vcs: "git" } } },
      { path: "/api/resources/projects", body: { projects: [
        {
          id: canonicalResourceId,
          deviceId: "dev_1",
          ownerUserId: "usr_test",
          directory: manualPath,
          opencodeProjectId: "proj_manual",
          title: "manual",
          createdAt: "",
          updatedAt: "",
        },
      ] } },
      { path: `/api/resources/projects/${canonicalResourceId}/sessions`, body: { items: [], archivedCount: 0, preferenceRevision: 1, catalogRevision: "rev", truncated: false } },
    ], { matchByPath: true });
    const { container, getPathname } = renderApp(projectPath);

    const input = await screen.findByLabelText("Project path");
    await userEvent.type(input, manualPath);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    const expectedPath = `${projectPath}/${canonicalResourceId}/sessions`;
    await waitFor(() => expect(getPathname()).toBe(expectedPath));
    await waitFor(() => expect(workspaceNavigator(container).querySelector(".session-list-panel")).not.toBeNull());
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

    await screen.findByText("No recent sessions");
    await userEvent.click(screen.getByRole("link", { name: "Devices" }));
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
    { path: sessionPath, body: { items: [session], archivedCount: 0, preferenceRevision: 1 } },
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
    { path: sessionPath, body: { items: [session], archivedCount: 0, preferenceRevision: 1 } },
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

function sessionHydrationRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.filter(([input]) => {
    const pathname = new URL(String(input), window.location.origin).pathname;
    return /^\/api\/resources\/projects\/[^/]+\/sessions/.test(pathname);
  });
}

function opencodeSessionRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return opencodeRequests(fetchMock, "/session");
}

function currentProjectRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return opencodeRequests(fetchMock, "/project/current");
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
