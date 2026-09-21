import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchRelayConnected, mockFetch, renderApp, requestPath, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

const desktopProjectRoute = "/devices/dev_1/projects";
const appProjectId = "projmeta_dev_1_workspaceapp";

function appChatRoute(sessionId: string) {
  return `${desktopProjectRoute}/${appProjectId}/sessions/${sessionId}`;
}

function appRouteMocks(sessionId: string) {
  return [
    { path: `/api/resources/projects/${appProjectId}`, body: { id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_test", directory: "/workspace/app", createdAt: "", updatedAt: "" } },
    { path: `/api/resources/sessions/${sessionId}`, body: { id: sessionId, deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_test", directory: "/workspace/app", seenAt: "" } },
  ];
}

afterEach(() => {
  vi.restoreAllMocks();
  mockDesktopViewport();
  localStorage.clear();
  resetStore();
});

function mockDesktopViewport() {
  vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function mockMobileViewport() {
  vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
    matches: query.includes("max-width"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function mockProjectListMeasurements({ viewportHeight, cardHeight }: { viewportHeight: number; cardHeight: number }) {
  const clientHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  const getBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return this instanceof HTMLElement && this.classList.contains("recent-projects-list") ? viewportHeight : 0;
    },
  });
  HTMLElement.prototype.getBoundingClientRect = function () {
    const rect = getBoundingClientRect.call(this);
    if (this instanceof HTMLElement && this.dataset.projectKey) {
      return { ...rect, height: cardHeight };
    }
    return rect;
  };
  return () => {
    if (clientHeightDescriptor) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDescriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
    HTMLElement.prototype.getBoundingClientRect = getBoundingClientRect;
  };
}

describe("App project interactions", () => {
  it("shows the device page first on mobile when multiple devices exist", async () => {
    mockMobileViewport();
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [
        { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" },
        { id: "dev_2", name: "Mini", revoked: false, online: false, createdAt: "" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByRole("heading", { name: "Recent sessions" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("link", { name: "Devices" }));
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Mac/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Session" })).not.toBeInTheDocument();
  });

  it("skips the device page on mobile when there is only one device", async () => {
    mockMobileViewport();
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByText("Recent sessions")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("link", { name: "Projects" }));
    expect(screen.queryByRole("heading", { name: "Devices" })).not.toBeInTheDocument();
    expect(screen.queryByText("Remote work console")).not.toBeInTheDocument();
  });

  it("navigates back from mobile messages and sessions panes", async () => {
    mockMobileViewport();
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/Users/alice/work/code-mirror", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Project session", directory: "/Users/alice/work/code-mirror" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Project session", directory: "/Users/alice/work/code-mirror" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Project session", directory: "/Users/alice/work/code-mirror" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "part_1", type: "text", text: "Loaded first session" }] }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: { ses_1: { type: "idle" } } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByText("Recent sessions")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("link", { name: "Projects" }));
    await userEvent.click(await screen.findByText("code-mirror"));
    expect(await screen.findByRole("heading", { name: "Mac" })).toBeInTheDocument();
    expect(await screen.findByText("Project session")).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: /Project session/ })[0]);
    expect(await screen.findByText("Loaded first session")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "Mac" })).toBeInTheDocument();
    expect(screen.getByText("Project session")).toBeInTheDocument();
    expect(screen.queryByText("Loaded first session")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("link", { name: "Projects" })).toBeInTheDocument();
    expect(screen.queryByText("Project session")).not.toBeInTheDocument();
  });

  it("shows recent opencode projects and fills project path", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/Users/alice/work/code-mirror", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_dev_1_Usersalicework", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/Users/alice/work/code-mirror", createdAt: "", updatedAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects/projmeta_dev_1_Usersalicework/sessions", body: { body: [{ id: "ses_1", title: "Project session", directory: "/Users/alice/work/code-mirror" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    renderApp(desktopProjectRoute);

    expect(await screen.findByText("code-mirror")).toBeInTheDocument();
    await userEvent.click(screen.getByText("code-mirror"));
    await waitFor(() => expect(useWebStore.getState().projectPath).toBe("/Users/alice/work/code-mirror"));
    expect(screen.queryByLabelText("Project path")).not.toBeInTheDocument();
    expect(await screen.findAllByText("Project session")).not.toHaveLength(0);
    const sessionListCall = fetchMock.mock.calls.find(([input]) => requestPath(input) === "/api/resources/projects/projmeta_dev_1_Usersalicework/sessions");
    expect(sessionListCall).toBeDefined();
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_1/message"'))).toBe(false);
  });

  it("keeps project idle dot until idle sessions are opened", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/workspace/app", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Idle session", directory: "/workspace/app" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectsByDeviceId: { dev_1: [{ id: "proj_1", worktree: "/workspace/app", vcs: "git", time: { created: 1 } }] },
      recentIdleSessions: { ses_1: { sessionID: "ses_1", projectPath: "/workspace/app", title: "Idle session", createdAt: 1 } },
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/app", title: "Idle session" } },
    });

    renderApp(desktopProjectRoute);

    await screen.findByText("app");
    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
    await userEvent.click(screen.getByText("app"));
    expect(useWebStore.getState().recentIdleSessions.ses_1).toBeDefined();
    expect(await screen.findAllByText("Idle session")).not.toHaveLength(0);
    expect(screen.getAllByLabelText("Recently idle")).toHaveLength(1);

    await userEvent.click(screen.getAllByText("Idle session")[0]);
    await waitFor(() => expect(useWebStore.getState().recentIdleSessions.ses_1).toBeUndefined());
    expect(screen.queryByLabelText("Recently idle")).not.toBeInTheDocument();
  });

  it("keeps selected session idle dot until prompt interaction", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks("ses_1"),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/workspace/app", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: {} } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "step_1", type: "step-finish", reason: "stop", tokens: { total: 143000 } }] }] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessions: [{ id: "ses_1", title: "Idle session", directory: "/workspace/app" }],
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "part_1", type: "text", text: "Loaded message" }] }],
      recentIdleSessions: { ses_1: { sessionID: "ses_1", projectPath: "/workspace/app", title: "Idle session", createdAt: 1 } },
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/app", title: "Idle session" } },
    });

    renderApp(appChatRoute("ses_1"));

    await screen.findByPlaceholderText("Ask opencode to work in the selected project...");
    expect(useWebStore.getState().recentIdleSessions.ses_1).toBeDefined();
    await userEvent.click(screen.getByPlaceholderText("Ask opencode to work in the selected project..."));
    await waitFor(() => expect(useWebStore.getState().recentIdleSessions.ses_1).toBeUndefined());
  });

  it("shows successful step finish as compact metadata", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks("ses_1"),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: {} } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "step_1", type: "step-finish", reason: "stop", tokens: { total: 143000 } }] }] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessions: [{ id: "ses_1", title: "Session", directory: "/workspace/app" }],
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "step_1", type: "step-finish", reason: "stop", tokens: { total: 143000 } }] }],
    });

    renderApp(appChatRoute("ses_1"));

    expect(await screen.findByText("Completed · 143K context tokens")).toBeInTheDocument();
    expect(screen.queryByText("Step stop")).not.toBeInTheDocument();
  });

  it("opens tool input and output in a details modal", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks("ses_1"),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: {} } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "tool_1", type: "tool", tool: "bash", state: { title: "Shows step metadata UI diff", status: "completed", input: { command: "git diff" }, output: "diff output" } }] }] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessions: [{ id: "ses_1", title: "Session", directory: "/workspace/app" }],
      selectedSessionId: "ses_1",
      messages: [{
        info: { id: "msg_1", role: "assistant" },
        parts: [{ id: "tool_1", type: "tool", tool: "bash", state: { title: "Shows step metadata UI diff", status: "completed", input: { command: "git diff" }, output: "diff output" } }],
      }],
    });

    renderApp(appChatRoute("ses_1"));

    expect(await screen.findByText("Shows step metadata UI diff")).toBeInTheDocument();
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
    expect(screen.queryByText("Input")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Details" }));

    expect(await screen.findByRole("dialog", { name: "Shows step metadata UI diff" })).toBeInTheDocument();
    expect(screen.getByText("Output")).toBeInTheDocument();
    expect(screen.getByText("diff output")).toBeInTheDocument();
    expect(screen.getByText("Input")).toBeInTheDocument();
    expect(screen.getByText(/git diff/)).toBeInTheDocument();
  });

  it("restores composer drafts when switching sessions", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks("ses_a"),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_test", directory: "/workspace/app", createdAt: "", updatedAt: "" }] } },
      { path: `/api/resources/projects/${appProjectId}/sessions`, body: { body: [
        { id: "ses_a", title: "Alpha session", directory: "/workspace/app" },
        { id: "ses_b", title: "Beta session", directory: "/workspace/app" },
      ] } },
      { path: "/api/resources/sessions/ses_b", body: { id: "ses_b", deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_test", directory: "/workspace/app", seenAt: "" } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: {} } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_b/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_a/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessions: [
        { id: "ses_a", title: "Alpha session", directory: "/workspace/app" },
        { id: "ses_b", title: "Beta session", directory: "/workspace/app" },
      ],
      selectedSessionId: "ses_a",
      messages: [],
    });

    const { getPathname } = renderApp(appChatRoute("ses_a"));

    const input = await screen.findByPlaceholderText("Ask opencode to work in the selected project...");
    await userEvent.type(input, "Alpha draft");
    expect(input).toHaveValue("Alpha draft");

    await userEvent.click(screen.getAllByRole("button", { name: /Beta session/ })[0]);
    await waitFor(() => expect(getPathname()).toBe(appChatRoute("ses_b")));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_b/message"'))).toBe(true));
    await waitFor(() => expect(input).toHaveValue(""));
    await userEvent.type(input, "Beta draft");
    expect(input).toHaveValue("Beta draft");

    await userEvent.click(screen.getAllByRole("button", { name: /Alpha session/ })[0]);
    await waitFor(() => expect(input).toHaveValue("Alpha draft"));
  });

  it("remembers prompt agents when switching sessions", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks("ses_a"),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_test", directory: "/workspace/app", createdAt: "", updatedAt: "" }] } },
      { path: `/api/resources/projects/${appProjectId}/sessions`, body: { body: [
        { id: "ses_a", title: "Alpha session", directory: "/workspace/app" },
        { id: "ses_b", title: "Beta session", directory: "/workspace/app" },
      ] } },
      { path: "/api/resources/sessions/ses_b", body: { id: "ses_b", deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_test", directory: "/workspace/app", seenAt: "" } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/status", body: { ok: true, status: 200, body: {} } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_b/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_a/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessions: [
        { id: "ses_a", title: "Alpha session", directory: "/workspace/app" },
        { id: "ses_b", title: "Beta session", directory: "/workspace/app" },
      ],
      selectedSessionId: "ses_a",
      messages: [],
    });

    renderApp(appChatRoute("ses_a"));

    expect(await screen.findByRole("radio", { name: "Build" })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: "Plan" }));
    expect(screen.getByRole("radio", { name: "Plan" })).toBeChecked();

    await userEvent.click(screen.getAllByRole("button", { name: /Beta session/ })[0]);
    await waitFor(() => expect(screen.getByRole("radio", { name: "Build" })).toBeChecked());

    await userEvent.click(screen.getAllByRole("button", { name: /Alpha session/ })[0]);
    await waitFor(() => expect(screen.getByRole("radio", { name: "Plan" })).toBeChecked());
  });

  it("keeps full project and session refreshes in activity order", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_code", worktree: "/workspace/code-mirror", vcs: "git", lastActivityAt: "2026-06-24T12:34:13.803Z" },
        { id: "proj_jdp", worktree: "/workspace/jdp", vcs: "git", lastActivityAt: "2026-06-24T12:32:36.796Z" },
        { id: "proj_wf", worktree: "/workspace/wffrontend", vcs: "git", lastActivityAt: "2026-06-24T12:06:04.727Z" },
        { id: "proj_perf", worktree: "/workspace/jdp/perf-mini", vcs: "git", lastActivityAt: "2026-06-23T07:24:16.828Z" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [
        { id: "ses_new", title: "Newest session", directory: "/workspace/wffrontend", time: { updated: 1782302764727 } },
        { id: "ses_mid", title: "Middle session", directory: "/workspace/wffrontend", time: { updated: 1778827679280 } },
        { id: "ses_old", title: "Oldest session", directory: "/workspace/wffrontend", time: { updated: 1775290514200 } },
      ] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_new/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_code", worktree: "/workspace/code-mirror", vcs: "git", lastActivityAt: "2026-06-24T12:34:13.803Z" },
          { id: "proj_jdp", worktree: "/workspace/jdp", vcs: "git", lastActivityAt: "2026-06-24T12:32:36.796Z" },
          { id: "proj_perf", worktree: "/workspace/jdp/perf-mini", vcs: "git", lastActivityAt: "2026-06-23T07:24:16.828Z" },
          { id: "proj_wf", worktree: "/workspace/wffrontend", vcs: "git", lastActivityAt: "2026-06-24T12:06:04.727Z" },
        ],
      },
      sessionsByProjectKey: {
        "dev_1:/workspace/wffrontend": [
          { id: "ses_old", title: "Oldest session", directory: "/workspace/wffrontend", time: { updated: 1775290514200 } },
          { id: "ses_mid", title: "Middle session", directory: "/workspace/wffrontend", time: { updated: 1778827679280 } },
          { id: "ses_new", title: "Newest session", directory: "/workspace/wffrontend", time: { updated: 1782302764727 } },
        ],
      },
      selectedSessionIdByProjectKey: { "dev_1:/workspace/wffrontend": "ses_old" },
    });

    const { container } = renderApp(desktopProjectRoute);

    await screen.findByText("wffrontend");
    await waitFor(() => {
      expect(projectKeys(container).slice(0, 4)).toEqual(["proj_code", "proj_jdp", "proj_wf", "proj_perf"]);
    });
    await userEvent.click(screen.getByText("wffrontend"));
    await waitFor(() => {
      expect(sessionKeys(container).slice(0, 3)).toEqual(["ses_new", "ses_mid", "ses_old"]);
    });
  });

  it("promotes recently idle projects in the stored project list when outside the measured visible range", async () => {
    const restoreMeasurements = mockProjectListMeasurements({ viewportHeight: 160, cardHeight: 80 });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_code", worktree: "/workspace/code-mirror", vcs: "git", lastActivityAt: "2026-06-24T12:34:13.803Z" },
        { id: "proj_jdp", worktree: "/workspace/jdp", vcs: "git", lastActivityAt: "2026-06-24T12:32:36.796Z" },
        { id: "proj_perf", worktree: "/workspace/perf-mini", vcs: "git", lastActivityAt: "2026-06-24T12:06:04.727Z" },
        { id: "proj_llm", worktree: "/workspace/llmgateway", vcs: "git", lastActivityAt: "2026-06-23T07:24:16.828Z" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    const { container } = renderApp(desktopProjectRoute);

    await screen.findByText("llmgateway");
    await waitFor(() => expect(projectKeys(container).slice(0, 4)).toEqual(["proj_code", "proj_jdp", "proj_perf", "proj_llm"]));

    const projectRequestCount = fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"path":"/project"')).length;
    act(() => {
      useWebStore.setState({
        recentIdleSessions: {
          ses_llm: { sessionID: "ses_llm", projectPath: "/workspace/llmgateway", createdAt: Date.now() },
        },
      });
    });

    await waitFor(() => expect(projectKeys(container).slice(0, 4)).toEqual(["proj_llm", "proj_code", "proj_jdp", "proj_perf"]));
    await waitFor(() => expect(useWebStore.getState().projectsByDeviceId.dev_1.map((project) => project.id).slice(0, 4)).toEqual(["proj_llm", "proj_code", "proj_jdp", "proj_perf"]));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => {
      const body = String(init?.body || "");
      return body.includes('"message":"frontend idle project promoted"')
        && body.includes('"projectPath":"/workspace/llmgateway"')
        && body.includes('"fromIndex":3')
        && body.includes('"toIndex":0')
        && body.includes('"visibleCount":2');
    })).toBe(true));
    expect(fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"path":"/project"')).length).toBe(projectRequestCount);
    restoreMeasurements();
  });

  it("stabilizes when more idle projects match than fit in the measured visible range", async () => {
    const restoreMeasurements = mockProjectListMeasurements({ viewportHeight: 160, cardHeight: 80 });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_code", worktree: "/workspace/code-mirror", vcs: "git", lastActivityAt: "2026-06-24T12:34:13.803Z" },
        { id: "proj_jdp", worktree: "/workspace/jdp", vcs: "git", lastActivityAt: "2026-06-24T12:32:36.796Z" },
        { id: "proj_perf", worktree: "/workspace/perf-mini", vcs: "git", lastActivityAt: "2026-06-24T12:06:04.727Z" },
        { id: "proj_llm", worktree: "/workspace/llmgateway", vcs: "git", lastActivityAt: "2026-06-23T07:24:16.828Z" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    const { container } = renderApp(desktopProjectRoute);

    await screen.findByText("llmgateway");
    await waitFor(() => expect(projectKeys(container).slice(0, 4)).toEqual(["proj_code", "proj_jdp", "proj_perf", "proj_llm"]));

    act(() => {
      useWebStore.setState({
        recentIdleSessions: {
          ses_code: { sessionID: "ses_code", projectPath: "/workspace/code-mirror", createdAt: 1 },
          ses_jdp: { sessionID: "ses_jdp", projectPath: "/workspace/jdp", createdAt: 2 },
          ses_perf: { sessionID: "ses_perf", projectPath: "/workspace/perf-mini", createdAt: 3 },
          ses_llm: { sessionID: "ses_llm", projectPath: "/workspace/llmgateway", createdAt: 4 },
        },
      });
    });

    const expectedOrder = ["proj_llm", "proj_perf", "proj_code", "proj_jdp"];
    await waitFor(() => expect(projectKeys(container).slice(0, 4)).toEqual(expectedOrder));
    await waitFor(() => expect(useWebStore.getState().projectsByDeviceId.dev_1.map((project) => project.id)).toEqual(expectedOrder));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"message":"frontend idle project promoted"'))).toHaveLength(2));

    expect(useWebStore.getState().projectsByDeviceId.dev_1.map((project) => project.id)).toEqual(expectedOrder);
    restoreMeasurements();
  });

  it("keeps stored project order when recently idle projects are inside the measured visible range", async () => {
    const restoreMeasurements = mockProjectListMeasurements({ viewportHeight: 320, cardHeight: 80 });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_code", worktree: "/workspace/code-mirror", vcs: "git", lastActivityAt: "2026-06-24T12:34:13.803Z" },
        { id: "proj_jdp", worktree: "/workspace/jdp", vcs: "git", lastActivityAt: "2026-06-24T12:32:36.796Z" },
        { id: "proj_llm", worktree: "/workspace/llmgateway", vcs: "git", lastActivityAt: "2026-06-23T07:24:16.828Z" },
        { id: "proj_perf", worktree: "/workspace/perf-mini", vcs: "git", lastActivityAt: "2026-06-24T12:06:04.727Z" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    const { container } = renderApp(desktopProjectRoute);

    await screen.findByText("llmgateway");
    await waitFor(() => expect(projectKeys(container).slice(0, 4)).toEqual(["proj_code", "proj_jdp", "proj_perf", "proj_llm"]));

    act(() => {
      useWebStore.setState({
        recentIdleSessions: {
          ses_llm: { sessionID: "ses_llm", projectPath: "/workspace/llmgateway", createdAt: Date.now() },
        },
      });
    });

    await waitFor(() => expect(useWebStore.getState().projectsByDeviceId.dev_1.map((project) => project.id).slice(0, 4)).toEqual(["proj_code", "proj_jdp", "proj_perf", "proj_llm"]));
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"message":"frontend idle project promoted"'))).toBe(false);
    restoreMeasurements();
  });

  it("orders projects by activity time descending regardless of the order returned by the backend", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_code", worktree: "/workspace/code-mirror", vcs: "git", lastActivityAt: "2026-06-24T12:34:13.803Z" },
        { id: "proj_jdp", worktree: "/workspace/jdp", vcs: "git", lastActivityAt: "2026-06-24T12:32:36.796Z" },
        { id: "proj_llm", worktree: "/workspace/llmgateway", vcs: "git", lastActivityAt: "2026-06-23T07:24:16.828Z" },
        { id: "proj_perf", worktree: "/workspace/perf-mini", vcs: "git", lastActivityAt: "2026-06-24T12:06:04.727Z" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    const { container } = renderApp(desktopProjectRoute);

    await screen.findByText("llmgateway");
    await waitFor(() => expect(projectKeys(container).slice(0, 4)).toEqual(["proj_code", "proj_jdp", "proj_perf", "proj_llm"]));
  });

  it("appends resource-only projects sorted by activity after backend projects preserving backend order", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_code", worktree: "/workspace/code-mirror", vcs: "git", lastActivityAt: "2026-06-24T12:34:13.803Z" },
        { id: "proj_old", worktree: "/workspace/old", vcs: "git", lastActivityAt: "2026-06-20T08:00:00.000Z" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [
        { id: "res_mid", deviceId: "dev_1", ownerUserId: "alice", directory: "/workspace/shared-mid", vcs: "git", accessRole: "viewer", createdAt: "2026-06-01T00:00:00Z", updatedAt: "2026-06-01T00:00:00Z", lastSessionAt: "2026-06-22T09:00:00.000Z" },
        { id: "res_top", deviceId: "dev_1", ownerUserId: "bob", directory: "/workspace/shared-top", vcs: "git", accessRole: "operator", createdAt: "2026-06-01T00:00:00Z", updatedAt: "2026-06-01T00:00:00Z", lastSessionAt: "2026-06-25T09:00:00.000Z" },
      ] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    const { container } = renderApp(desktopProjectRoute);

    await screen.findByText("old");
    await waitFor(() => expect(projectKeys(container).slice(0, 4)).toEqual(["proj_code", "proj_old", "res_top", "res_mid"]));
  });

  it("loads older messages before the current oldest message", async () => {
    const initialMessages = Array.from({ length: 30 }, (_, index) => ({
      info: { id: `msg_${index}`, role: index % 2 === 0 ? "user" : "assistant" },
      parts: [{ id: `part_${index}`, type: "text", text: `Message ${index}` }],
    }));
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/Users/alice/work/code-mirror", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Project session" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: initialMessages, headers: { "X-Next-Cursor": "cur_next" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [{ info: { id: "msg_old", role: "assistant" }, parts: [{ id: "part_old", type: "text", text: "Older message" }] }] } },
    ], { matchByPath: true });

    const { container } = renderApp(desktopProjectRoute);

    await userEvent.click(await screen.findByText("code-mirror"));
    await userEvent.click((await screen.findAllByRole("button", { name: /Project session/ }))[0]);
    expect(await screen.findByText("Message 0")).toBeInTheDocument();
    const viewport = container.querySelector<HTMLDivElement>(".message-scroll-area .mantine-ScrollArea-viewport");
    expect(viewport).not.toBeNull();
    fireEvent.scroll(viewport!, { target: { scrollTop: 0 } });

    expect(await screen.findByText("Older message")).toBeInTheDocument();
    const olderCall = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .find((body) => body.path === "/session/ses_1/message" && String(body.query || "").includes("cmCursor=cur_next"));
    expect(olderCall).toMatchObject({
      path: "/session/ses_1/message",
      projectPath: "/Users/alice/work/code-mirror",
    });
    expect(olderCall.query).toContain("cmLimit=30");
    expect(olderCall.query).toContain("cmCursor=cur_next");
  });

  it("shows Cloud catalog sessions without restoring Chat", async () => {
    let resolveSessions: (() => void) | undefined;
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/Users/alice/work/code-mirror", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects/projmeta_dev_1_Usersaliceworkco/sessions", delay: new Promise<void>((resolve) => { resolveSessions = resolve; }), body: { body: [{ id: "ses_fresh", title: "Fresh session", directory: "/Users/alice/work/code-mirror" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });
    renderApp(desktopProjectRoute);

    await userEvent.click(await screen.findByText("code-mirror"));
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().messages).toEqual([]);
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => requestPath(input).endsWith("/sessions"))).toBe(true));
    resolveSessions?.();
    await waitFor(() => expect(screen.getAllByText("Fresh session").length).toBeGreaterThan(0));
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"path":"/session/ses_fresh/message"'))).toBe(false);
  });

  it("accelerates pending recent discovery immediately when the agent reconnects", async () => {
    const eventSources: Array<EventTarget & { readyState: number }> = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(url: string | URL) {
        super();
        if (String(url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    vi.useFakeTimers();

    const catalogPath = "/api/resources/projects/projmeta_dev_1_recent/sessions";
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_dev_1_recent", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/workspace/recent", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: catalogPath, status: 503, body: { error: { message: "offline" } } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/recent");

    for (let i = 0; i < 100 && !screen.queryByText("Recent sessions"); i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    expect(screen.getByText("Recent sessions")).toBeInTheDocument();

    const catalogCalls = () =>
      fetchMock.mock.calls.filter(([input]) => requestPath(input) === catalogPath).length;

    // The first discovery attempt is offline; a retry is pending on backoff.
    for (let i = 0; i < 100 && catalogCalls() === 0; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    expect(catalogCalls()).toBe(1);

    // Reconnect: dispatch the relay "connected" frame without advancing the
    // 150ms backoff timer, so only the acceleration can produce a retry now.
    act(() => {
      dispatchRelayConnected(eventSources[0]);
    });
    for (let i = 0; i < 100 && catalogCalls() < 2; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    expect(catalogCalls()).toBe(2);

    // The accelerated retry succeeds; no hot-loop retries follow.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls()).toBe(2);

    vi.useRealTimers();
  });
});

function projectKeys(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("[data-project-key]")].map((element) => element.dataset.projectKey || "");
}

function sessionKeys(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("[data-session-key]")].map((element) => element.dataset.sessionKey || "");
}
