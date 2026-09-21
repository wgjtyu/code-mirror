import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, renderAppWithHistory, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";
import { MessageBundle } from "./api";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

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

const authenticatedMocks = [
  { path: "/api/me", body: user("alice", "member") },
  { path: "/api/devices", body: { devices: [] } },
  { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
  { path: "/api/resources/projects", body: { projects: [] } },
];

const mobileSessionMocks = [
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Build", directory: "/app" }] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/todo", body: { ok: true, status: 200, body: [] } },
];

const mobileAuthenticatedMocks = [
  { path: "/api/me", body: user("alice", "member") },
  { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/app", vcs: "git", lastActivityAt: "2026-06-24T00:00:00Z" }] } },
  { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
  { path: "/api/resources/projects", body: { projects: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
  ...mobileSessionMocks,
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
  { path: "/api/resources/sessions", body: { sessions: [] } },
];

const mobileMultiDeviceAuthenticatedMocks = [
  { path: "/api/me", body: user("alice", "member") },
  { path: "/api/devices", body: { devices: [
    { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" },
    { id: "dev_2", name: "Linux", revoked: false, online: true, createdAt: "" },
  ] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/app", vcs: "git", lastActivityAt: "2026-06-24T00:00:00Z" }] } },
  { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
  { path: "/api/resources/projects", body: { projects: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
  ...mobileSessionMocks,
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
  { path: "/api/resources/sessions", body: { sessions: [] } },
];

describe("Empty account deep-link resolution", () => {
  it("resolves a deep device-scoped link to the device list when the account has no devices", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/devices/dev_missing/projects");

    expect(
      await screen.findByText("No devices yet", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Project" })).not.toBeInTheDocument();
  });

  it("resolves a deep project/session link to the device list when the account has no devices", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/devices/dev_missing/projects/proj_x/sessions/ses_y");

    expect(
      await screen.findByText("No devices yet", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
  });
});

describe("Desktop standalone route pages", () => {
  it("shows a device back button from recent sessions when multiple devices exist", async () => {
    mockFetch(mobileMultiDeviceAuthenticatedMocks, { matchByPath: true });
    renderApp("/devices/dev_1/recent");

    await screen.findByText("Mac");
    expect(
      screen.getByRole("button", { name: "Back to devices" }),
    ).toBeInTheDocument();
  });

  it("hides the session back button when only one device exists", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects/proj_1/sessions");

    await screen.findByText("Build");
    expect(
      screen.queryByRole("button", { name: "Back to projects" }),
    ).not.toBeInTheDocument();
  });

  it("renders the Inbox page at /inbox with standalone back button and title", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/inbox");

    expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Page navigation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByText("No pending interactions")).toBeInTheDocument();
  });

  it("renders the Shares page at /shares with standalone title", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/shares");

    expect(await screen.findByRole("heading", { name: "Shares", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("No shared resources")).toBeInTheDocument();
  });

  it("renders the Notifications page at /notifications with standalone title", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/notifications");

    expect(await screen.findByRole("heading", { name: "Notifications", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("No notifications yet")).toBeInTheDocument();
  });

  it("renders the index page at / (main console)", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/");

    expect(await screen.findByText("alice")).toBeInTheDocument();
  });

  it("renders inbox/shares/notifications content in main semantic element", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/inbox");

    await screen.findByRole("heading", { name: "Inbox", level: 1 });
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("navigates back to console from standalone page via desktop back button", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/inbox");

    await screen.findByRole("heading", { name: "Inbox", level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Inbox", level: 1 })).not.toBeInTheDocument();
  });

  it("desktop standalone nav is present even on canonical todos route", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Build app", directory: "/app" }],
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo_1", content: "First task", status: "completed", priority: "high" },
        ],
      },
    });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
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
    renderApp("/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1/todos");

    expect(await screen.findByRole("heading", { name: /Todos · Build app/, level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Page navigation" })).toBeInTheDocument();
  });
});

describe("Desktop notifications behavior", () => {
  it("marks notifications as read when NotificationsPage mounts", async () => {
    useWebStore.setState({ notificationUnreadCount: 5 });
    mockFetch([...authenticatedMocks]);
    renderApp("/notifications");

    await screen.findByRole("heading", { name: "Notifications", level: 1 });
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
  });

  it("navigates to console after opening a notification target from NotificationsPage", async () => {
    useWebStore.setState({
      notificationHistory: [
        {
          id: "n_1",
          title: "Task complete",
          message: "Build finished",
          color: "green",
          createdAt: Date.now(),
          target: { deviceId: "dev_1", sessionID: "ses_1" },
        },
      ],
    });
    mockFetch([
      ...authenticatedMocks,
      { path: "/api/notifications", body: { revision: 1, unreadCount: 1, notifications: [{ id: "n_1", sourceKey: "task:n_1", kind: "success", title: "Task complete", message: "Build finished", color: "green", createdAt: "2026-01-01T00:00:00Z", createdRevision: 1, target: { deviceId: "dev_1", sessionID: "ses_1" } }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    renderApp("/notifications");

    await screen.findByRole("heading", { name: "Notifications", level: 1 });
    const card = screen.getByRole("button", { name: /^Task complete/ });
    await userEvent.click(card);

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Notifications", level: 1 })).not.toBeInTheDocument();
  });
});

describe("Mobile unified header: root route", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 48em"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("root route defaults to Recent and shows no back button and title Code Mirror", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/");

    await screen.findByText("No recent sessions");
    expect(screen.queryByRole("heading", { name: "Recent sessions" })).not.toBeInTheDocument();
    expect(screen.queryByText("Activity from the last 30 days")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Recent" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name: "Code Mirror", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
  });

  it("shows Recent and Devices tabs on the mobile device list", async () => {
    mockFetch(mobileMultiDeviceAuthenticatedMocks, { matchByPath: true });
    const { getPathname, getSearch } = renderApp("/");

    await screen.findByRole("link", { name: "Recent" });
    expect(screen.getByRole("link", { name: "Recent" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Devices" })).not.toHaveAttribute("aria-current");
    const tabs = screen.getByRole("navigation", { name: "Workspace view" });
    expect(tabs.querySelector(".mobile-workspace-tab-indicator")).not.toBeNull();
    expect(tabs.querySelector(".mobile-workspace-tab[data-active]")?.textContent).toBe("Recent");
    expect(document.querySelector(".recent-sessions-panel")).not.toBeNull();

    await userEvent.click(screen.getByRole("link", { name: "Devices" }));

    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
    expect(document.querySelector(".recent-sessions-panel")).toBeNull();
    expect(screen.getByRole("link", { name: "Devices" })).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(getSearch()).toBe("?view=devices"));
    expect(getPathname()).toBe("/");

    await userEvent.click(screen.getByRole("link", { name: "Recent" }));

    await waitFor(() => expect(document.querySelector(".recent-sessions-panel")).not.toBeNull());
    expect(screen.queryByRole("heading", { name: "Devices" })).not.toBeInTheDocument();
    await waitFor(() => expect(getSearch()).toBe(""));
  });

  it("returns from a device Recent page to the device list Recent tab", async () => {
    mockFetch(mobileMultiDeviceAuthenticatedMocks, { matchByPath: true });
    const { getPathname, getSearch } = renderApp({ pathname: "/devices/dev_1/recent", state: { returnTo: "/" } });

    await waitFor(() => expect(document.querySelector(".recent-sessions-panel")).not.toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    await waitFor(() => expect(getSearch()).toBe(""));
    expect(getPathname()).toBe("/");
    expect(screen.getByRole("link", { name: "Recent" })).toHaveAttribute("aria-current", "page");
  });
});

describe("Mobile unified header: titles", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 48em"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("projects route shows device name as title and no back button with single device", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects");

    await screen.findByText("Mac");
    expect(screen.getByRole("heading", { name: "Mac", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
  });

  it("projects route shows back button with multiple devices", async () => {
    mockFetch(mobileMultiDeviceAuthenticatedMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects");

    await screen.findByText("Mac");
    expect(screen.getByRole("heading", { name: "Mac", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
  });

  it("root auto-replaces to recent and shows no back button with single device", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/");

    expect(await screen.findByRole("heading", { name: "Mac", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
  });

    it.each([1, 2])("returns Recent to Projects with %i devices and retains origin on repeated tab clicks", async (count) => {
        mockFetch(count === 1 ? mobileAuthenticatedMocks : mobileMultiDeviceAuthenticatedMocks, { matchByPath: true });
        const { getPathname } = renderApp("/devices/dev_1/projects");
        await userEvent.click(await screen.findByRole("link", { name: "Recent" }));
        await waitFor(() => expect(getPathname()).toBe("/devices/dev_1/recent"));
        await userEvent.click(screen.getByRole("link", { name: "Recent" }));
        await userEvent.click(screen.getByRole("button", { name: "Back" }));
        await waitFor(() => expect(getPathname()).toBe("/devices/dev_1/projects"));
    });

    it("returns Recent to Devices when entered from the device list", async () => {
        mockFetch(mobileMultiDeviceAuthenticatedMocks, { matchByPath: true });
        const { getPathname } = renderApp("/");
        await userEvent.click(await screen.findByRole("link", { name: "Devices" }));
        await userEvent.click(await screen.findByRole("button", { name: /Mac/ }));
        await waitFor(() => expect(getPathname()).toBe("/devices/dev_1/recent"));
        await userEvent.click(screen.getByRole("button", { name: "Back" }));
        await waitFor(() => expect(getPathname()).toBe("/"));
        expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "Devices" })).toHaveAttribute("aria-current", "page");
        expect(screen.getByRole("navigation", { name: "Workspace view" }).querySelector(".mobile-workspace-tab-indicator")).not.toBeNull();
    });

    it("does not auto-redirect an explicit return to Devices when only one device remains", async () => {
        mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
        const { getPathname } = renderApp({ pathname: "/devices/dev_1/recent", state: { returnTo: "/?view=devices" } });
        await userEvent.click(await screen.findByRole("button", { name: "Back" }));
        expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
        expect(getPathname()).toBe("/");
        expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
    });

    it.each(["/", "/devices/dev_1/projects"])("retains Recent origin %s when returning from chat", async (origin) => {
        const project = { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", createdAt: "", updatedAt: "" };
        const session = { id: "ses_1", deviceId: "dev_1", projectId: project.id, ownerUserId: "usr_test", directory: "/app", title: "Build", seenAt: "" };
        mockFetch([
            ...mobileMultiDeviceAuthenticatedMocks,
            { path: `/api/resources/projects/${project.id}`, body: project },
            { path: `/api/resources/sessions/${session.id}`, body: session },
        ], { matchByPath: true });
        const { getPathname } = renderApp({
            pathname: "/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1",
            state: { returnTo: "/devices/dev_1/recent", recentReturnTo: origin },
        });
        await screen.findByRole("heading", { name: "Build", level: 1 });
        await userEvent.click(await screen.findByRole("button", { name: "Back" }));
        await waitFor(() => expect(getPathname()).toBe("/devices/dev_1/recent"));
        await userEvent.click(await screen.findByRole("button", { name: "Back" }));
        await waitFor(() => expect(getPathname()).toBe(origin));
    });

  it("Inbox page shows Inbox title and exactly one back button (in header)", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/inbox");

    await screen.findByText("No pending interactions");
    expect(screen.getByRole("heading", { name: "Inbox", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Page navigation" })).not.toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
  });

  it("Shares page shows Shares title and exactly one back button", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/shares");

    await screen.findByText("No shared resources");
    expect(screen.getByRole("heading", { name: "Shares", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Page navigation" })).not.toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
  });

  it("Notifications page shows Notifications title and exactly one back button", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/notifications");

    await screen.findByText("No notifications yet");
    expect(screen.getByRole("heading", { name: "Notifications", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Page navigation" })).not.toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
  });
});

describe("Mobile unified header: session-scoped pages", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 48em"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("renders Todos page at canonical route with header title and one back button", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Build", directory: "/app" }],
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo_1", content: "First task", status: "completed", priority: "high" },
          { id: "todo_2", content: "Second task", status: "in_progress", priority: "medium" },
        ],
      },
    });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1/todos");

    expect(await screen.findByText("First task")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Todos · Build/, level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Page navigation" })).not.toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
  });

  it("renders ToolDetailPage with header title and no duplicate nav", async () => {
    const toolPart = {
      id: "part_1",
      type: "tool",
      tool: "bash",
      state: { status: "completed", title: "Ran build", output: "build ok", input: { command: "npm run build" } },
    };
    const messages: MessageBundle[] = [{
      info: { id: "msg_1", role: "assistant" },
      parts: [toolPart],
    }];
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Build", directory: "/app" }],
      messages,
      messagesBySessionKey: { "dev_1:ses_1": messages },
    });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1/tools/msg_1/part_1");

    expect(await screen.findByText("Output")).toBeInTheDocument();
    expect(screen.getByText("build ok")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Tool details · Build/, level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Page navigation" })).not.toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
  });

  it("renders SubAgentPage with header title and no duplicate nav", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/app",
    });
    const subAgentMocks = [
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/app", vcs: "git", lastActivityAt: "2026-06-24T00:00:00Z" }] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/resources/projects", body: { projects: [
        { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", opencodeProjectId: "proj_1", title: "app", createdAt: "", updatedAt: "" },
      ] } },
      { path: "/api/resources/projects/projmeta_dev_1_app", body: { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", opencodeProjectId: "proj_1", title: "app", createdAt: "", updatedAt: "" } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Build", directory: "/app" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/todo", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [
        { id: "ses_1", deviceId: "dev_1", projectId: "projmeta_dev_1_app", ownerUserId: "usr_test", directory: "/app", seenAt: "" },
      ] } },
      { path: "/api/resources/sessions/ses_1", body: { id: "ses_1", deviceId: "dev_1", projectId: "projmeta_dev_1_app", ownerUserId: "usr_test", directory: "/app", seenAt: "" } },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_child/message",
        body: { ok: true, status: 200, body: [{
          info: { id: "msg_child", role: "assistant" },
          parts: [{ id: "part_child", type: "text", text: "Child report" }],
        }] },
      },
    ];
    mockFetch(subAgentMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1/subagents/ses_child");

    expect(await screen.findByText("Child report")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Sub-agent/, level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Page navigation" })).not.toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
    expect(screen.queryByText("SUB-AGENT SESSION")).not.toBeInTheDocument();
    expect(document.querySelector(".sub-agent-message-view")).not.toBeNull();
    expect(document.querySelector(".sub-agent-execution-list")).toBeNull();
    expect(document.querySelector(".sub-agent-message-item")).toBeNull();
    expect(document.querySelector(".message-card")).not.toBeNull();
    expect(document.querySelector(".message-role-badge")).not.toBeNull();
    expect(screen.getByText(/session ses_child/)).toBeInTheDocument();
    expect(screen.getByText("1 message")).toBeInTheDocument();
  });
});

describe("Mobile header back navigation", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 48em"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("back from Notifications returns to root via canonical parent route", async () => {
    const mobileNoDevicesMocks = [
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ];
    mockFetch(mobileNoDevicesMocks, { matchByPath: true });
    renderApp("/notifications");

    await screen.findByText("No notifications yet");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("No recent sessions")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Code Mirror", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Notifications", level: 1 })).not.toBeInTheDocument();
  });

  it("back from Inbox returns to root", async () => {
    const mobileNoDevicesMocks = [
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [] } },
      { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ];
    mockFetch(mobileNoDevicesMocks, { matchByPath: true });
    renderApp("/inbox");

    await screen.findByText("No pending interactions");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("No recent sessions")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Code Mirror", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Inbox", level: 1 })).not.toBeInTheDocument();
  });

  it("back from Todos returns to chat page", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Build app", directory: "/app" }],
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo_1", content: "First task", status: "completed", priority: "high" },
        ],
      },
    });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1/todos");

    await screen.findByText("First task");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(screen.queryByText("First task")).not.toBeInTheDocument();
  });
});

const chatReturnMocks = [
  { path: "/api/me", body: user("alice", "member") },
  { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/app", vcs: "git", lastActivityAt: "2026-06-24T00:00:00Z" }] } },
  { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
  { path: "/api/resources/projects", body: { projects: [
    { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", opencodeProjectId: "proj_1", title: "app", createdAt: "", updatedAt: "" },
  ] } },
  { path: "/api/resources/projects/projmeta_dev_1_app", body: { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", opencodeProjectId: "proj_1", title: "app", createdAt: "", updatedAt: "" } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Build", directory: "/app" }] } },
  { path: "/api/resources/sessions", body: { sessions: [
    { id: "ses_1", deviceId: "dev_1", projectId: "projmeta_dev_1_app", ownerUserId: "usr_test", directory: "/app", seenAt: "" },
  ] } },
  { path: "/api/resources/sessions/ses_1", body: { id: "ses_1", deviceId: "dev_1", projectId: "projmeta_dev_1_app", ownerUserId: "usr_test", directory: "/app", seenAt: "" } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/todo", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
];

const chatPath = "/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1";

describe("Mobile utility back uses history.back when trusted returnTo present", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 48em"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("back from Inbox returns to chat page when returnTo is trusted", async () => {
    mockFetch(chatReturnMocks, { matchByPath: true });
    renderAppWithHistory([
      chatPath,
      { pathname: "/inbox", state: { returnTo: chatPath } },
    ]);

    await screen.findByText("No pending interactions");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByPlaceholderText("Ask opencode to work in the selected project...")).toBeInTheDocument();
    expect(screen.queryByText("No pending interactions")).not.toBeInTheDocument();
  });

  it("back from Shares returns to originating chat when returnTo is trusted", async () => {
    mockFetch(chatReturnMocks, { matchByPath: true });
    renderAppWithHistory([
      chatPath,
      { pathname: "/shares", state: { returnTo: chatPath } },
    ]);

    await screen.findByText("No shared resources");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByPlaceholderText("Ask opencode to work in the selected project...")).toBeInTheDocument();
    expect(screen.queryByText("No shared resources")).not.toBeInTheDocument();
  });

  it("back from Notifications returns to originating chat when returnTo is trusted", async () => {
    mockFetch(chatReturnMocks, { matchByPath: true });
    renderAppWithHistory([
      chatPath,
      { pathname: "/notifications", state: { returnTo: chatPath } },
    ]);

    await screen.findByText("No notifications yet");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByPlaceholderText("Ask opencode to work in the selected project...")).toBeInTheDocument();
    expect(screen.queryByText("No notifications yet")).not.toBeInTheDocument();
  });
});

describe("Mobile utility back falls back to root when returnTo missing or invalid", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 48em"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  const mobileNoDevicesMocks = [
    { path: "/api/me", body: user("alice", "member") },
    { path: "/api/devices", body: { devices: [] } },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    { path: "/api/resources/projects", body: { projects: [] } },
    { path: "/api/resources/sessions", body: { sessions: [] } },
  ];

  it("direct access to /inbox (no state) falls back to root", async () => {
    mockFetch(mobileNoDevicesMocks, { matchByPath: true });
    renderApp("/inbox");

    await screen.findByText("No pending interactions");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("No recent sessions")).toBeInTheDocument();
    expect(screen.queryByText("No pending interactions")).not.toBeInTheDocument();
  });

  it("invalid returnTo (//evil) falls back to root", async () => {
    mockFetch(mobileNoDevicesMocks, { matchByPath: true });
    renderApp({ pathname: "/inbox", state: { returnTo: "//evil.com/phish" } });

    await screen.findByText("No pending interactions");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("No recent sessions")).toBeInTheDocument();
  });

  it("invalid returnTo (external URL) falls back to root", async () => {
    mockFetch(mobileNoDevicesMocks, { matchByPath: true });
    renderApp({ pathname: "/inbox", state: { returnTo: "https://evil.com" } });

    await screen.findByText("No pending interactions");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("No recent sessions")).toBeInTheDocument();
  });

  it("invalid returnTo (unparseable path) falls back to root", async () => {
    mockFetch(mobileNoDevicesMocks, { matchByPath: true });
    renderApp({ pathname: "/inbox", state: { returnTo: "/totally/bogus/path" } });

    await screen.findByText("No pending interactions");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("No recent sessions")).toBeInTheDocument();
  });

  it("null/non-string returnTo falls back to root", async () => {
    mockFetch(mobileNoDevicesMocks, { matchByPath: true });
    renderApp({ pathname: "/inbox", state: { returnTo: 123 as any } });

    await screen.findByText("No pending interactions");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("No recent sessions")).toBeInTheDocument();
  });
});

describe("Mobile workspace back still uses canonical parent", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 48em"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("back from Todos ignores history and returns to canonical chat parent", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Build app", directory: "/app" }],
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo_1", content: "First task", status: "completed", priority: "high" },
        ],
      },
    });
    mockFetch(chatReturnMocks, { matchByPath: true });
    renderAppWithHistory([
      "/",
      { pathname: "/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1/todos", state: { returnTo: "/" } },
    ]);

    await screen.findByText("First task");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByPlaceholderText("Ask opencode to work in the selected project...")).toBeInTheDocument();
    expect(screen.queryByText("First task")).not.toBeInTheDocument();
    expect(screen.queryByText("No devices yet")).not.toBeInTheDocument();
  });
});
