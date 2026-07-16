import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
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

describe("Standalone route pages", () => {
  it("renders the Inbox page at /inbox directly with back button", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/inbox");

    expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Page navigation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByText("No pending interactions")).toBeInTheDocument();
  });

  it("renders the Shares page at /shares directly", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/shares");

    expect(await screen.findByRole("heading", { name: "Shares", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("No shared resources")).toBeInTheDocument();
  });

  it("renders the Notifications page at /notifications directly", async () => {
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

  it("navigates back to console from standalone page via back button", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/inbox");

    await screen.findByRole("heading", { name: "Inbox", level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Inbox", level: 1 })).not.toBeInTheDocument();
  });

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
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    renderApp("/notifications");

    await screen.findByRole("heading", { name: "Notifications", level: 1 });
    const card = screen.getByRole("button", { name: /Task complete/ });
    await userEvent.click(card);

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Notifications", level: 1 })).not.toBeInTheDocument();
  });
});

describe("Session-scoped mobile route pages", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 48em)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("renders SessionTodosPage at /sessions/:sessionId/todos with back button", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Build app" }],
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo_1", content: "First task", status: "completed", priority: "high" },
          { id: "todo_2", content: "Second task", status: "in_progress", priority: "medium" },
        ],
      },
    });
    mockFetch(mobileAuthenticatedMocks);
    renderApp("/sessions/ses_1/todos");

    expect(await screen.findByRole("heading", { name: /Todos/, level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByText("First task")).toBeInTheDocument();
    expect(screen.getByText("Second task")).toBeInTheDocument();
  });

  it("renders SessionTodosPage safely when session has no todos", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_missing" });
    mockFetch(mobileAuthenticatedMocks);
    renderApp("/sessions/ses_missing/todos");

    expect(await screen.findByRole("heading", { name: "Todos", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("No todos available")).toBeInTheDocument();
  });

  it("navigates back to console from SessionTodosPage", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    mockFetch(mobileAuthenticatedMocks);
    renderApp("/sessions/ses_1/todos");

    await screen.findByRole("heading", { name: "Todos", level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(screen.queryByRole("heading", { name: "Todos", level: 1 })).not.toBeInTheDocument();
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("renders ToolDetailPage from cached message part", async () => {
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
      messages,
      messagesBySessionKey: { "dev_1:ses_1": messages },
    });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/sessions/ses_1/tools/msg_1/part_1");

    expect(await screen.findByRole("heading", { name: "Ran build", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Output")).toBeInTheDocument();
    expect(screen.getByText("build ok")).toBeInTheDocument();
    expect(screen.getByText("Input")).toBeInTheDocument();
  });

  it("renders ToolDetailPage 'not available' when part is missing", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_1" });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/sessions/ses_1/tools/msg_missing/part_missing");

    expect(await screen.findByRole("heading", { name: "Tool details", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Tool details not available")).toBeInTheDocument();
  });

  it("renders SubAgentPage and loads sub-agent messages", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/workspace/app" });
    mockFetch([
      ...mobileAuthenticatedMocks,
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_child/message",
        body: { ok: true, status: 200, body: [{
          info: { id: "msg_child", role: "assistant" },
          parts: [{ id: "part_child", type: "text", text: "Child report" }],
        }] },
      },
    ], { matchByPath: true });
    renderApp("/sessions/ses_parent/subagents/ses_child");

    expect(await screen.findByRole("heading", { name: /Sub-agent/, level: 1 })).toBeInTheDocument();
    expect(await screen.findByText("Child report")).toBeInTheDocument();
  });

  it("back button on standalone page is keyboard accessible and returns to console", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/sessions/ses_1/todos");

    const back = await screen.findByRole("button", { name: "Back" });
    expect(back).toBeInTheDocument();
    back.focus();
    expect(document.activeElement).toBe(back);
    await userEvent.keyboard("{Enter}");

    expect(screen.queryByRole("heading", { name: "Todos", level: 1 })).not.toBeInTheDocument();
  });
});

describe("Mobile standalone route double-back fix", () => {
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

  it("shows only one back button at /notifications on mobile (direct access)", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/notifications");

    expect(await screen.findByRole("heading", { name: "Notifications", level: 1 })).toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Code Mirror", level: 1 })).toBeInTheDocument();
  });

  it("shows only one back button at /inbox on mobile", async () => {
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/inbox");

    expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "Back" });
    expect(backButtons).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Code Mirror", level: 1 })).toBeInTheDocument();
  });

  it("shows the global mobile back button at root route on mobile when not on initial pane", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    mockFetch(mobileAuthenticatedMocks, { matchByPath: true });
    renderApp("/");

    await screen.findByRole("button", { name: /app/ });
    expect(screen.getByRole("heading", { name: "Code Mirror", level: 1 })).toBeInTheDocument();
  });
});
