import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { AuthProvider } from "./auth";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App auth interactions", () => {
  it("renders the login screen for anonymous users", async () => {
    mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: false, requireInvite: false } },
    ]);

    renderApp();

    expect(await screen.findByText("Remote opencode control plane")).toBeInTheDocument();
    const usernameInput = screen.getByLabelText("Username or email");
    expect(usernameInput).toHaveValue("");
    expect(usernameInput).not.toHaveAttribute("placeholder");
    expect(screen.getByRole("button", { name: "Enter console" })).toBeInTheDocument();
  });

  it("shows the admin link only for admin users", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [] } },
    ]);

    renderApp();

    expect(await screen.findByRole("link", { name: "后台管理" })).toBeInTheDocument();
  });

  it("hides the admin link for member users", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [] } },
    ]);

    renderApp();

    await screen.findByText("alice");
    expect(screen.queryByRole("link", { name: "后台管理" })).not.toBeInTheDocument();
  });

  it("logs in and refreshes devices", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: false, requireInvite: false } },
      { path: "/api/auth/login", body: { ok: true } },
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/workspace/code-mirror", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
    ]);

    renderApp();

    await screen.findByText("Remote opencode control plane");
    await userEvent.clear(screen.getByLabelText("Username or email"));
    await userEvent.type(screen.getByLabelText("Username or email"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "password123");
    await userEvent.click(screen.getByRole("button", { name: "Enter console" }));

    expect(await screen.findAllByText("Mac")).not.toHaveLength(0);
    expect(fetchMock.mock.calls.map((call) => requestPath(call[0]))).toEqual([
      "/api/me",
      "/api/auth/registration-config",
      "/api/auth/login",
      "/api/me",
      "/api/devices",
      "/api/devices/dev_1/opencode",
      "/api/devices/dev_1/opencode",
    ]);
  });

  it("focuses the composer from printable keys without stealing editable input", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
    ]);

    renderApp();

    await screen.findByText("alice");
    await userEvent.keyboard("h");

    const composer = screen.getByPlaceholderText("Ask opencode to work in the selected project...");
    expect(composer).toHaveFocus();
    expect(composer).toHaveValue("h");

    const projectPath = screen.getByLabelText("Project path");
    await userEvent.click(projectPath);
    await userEvent.keyboard("x");
    expect(projectPath).toHaveFocus();
    expect(projectPath).toHaveValue("x");
    expect(composer).toHaveValue("h");

    await userEvent.click(document.body);
    await userEvent.keyboard("{Control>}j{/Control}");
    expect(composer).toHaveValue("h");
    expect(screen.getByRole("radio", { name: "Plan" })).toBeChecked();
  });

  it("opens settings from the user menu", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [] } },
    ]);

    renderApp();

    await screen.findByText("alice");
    await openUserMenu("alice");
    await userEvent.click(await screen.findByText("Settings"));

    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Shift + Enter")).toBeInTheDocument();
    expect(screen.getByText("Notifications")).toBeInTheDocument();
    expect(screen.getByText("Sound alerts")).toBeInTheDocument();
  });

  it("shows recent opencode projects and fills project path", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/Users/alice/work/code-mirror", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Project session" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: {} } },
    ]);

    renderApp();

    expect(await screen.findByText("code-mirror")).toBeInTheDocument();
    await userEvent.click(screen.getByText("code-mirror"));
    expect(screen.getByLabelText("Project path")).toHaveValue("/Users/alice/work/code-mirror");
    expect(await screen.findAllByText("Project session")).not.toHaveLength(0);
    expect(JSON.parse(String(fetchMock.mock.calls[4][1]?.body))).toMatchObject({
      path: "/session",
      query: "directory=%2FUsers%2Falice%2Fwork%2Fcode-mirror",
      projectPath: "/Users/alice/work/code-mirror",
    });
  });

  it("shows global inbox count and project pending badge across projects", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/Users/alice/work/current",
      activeProjectPath: "/Users/alice/work/current",
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_current", worktree: "/Users/alice/work/current" },
          { id: "proj_other", worktree: "/Users/alice/work/other" },
        ],
      },
      sessions: [{ id: "ses_current", title: "Current session", directory: "/Users/alice/work/current" }],
      sessionProjectIndex: { ses_other: { projectPath: "/Users/alice/work/other", title: "Other session" } },
      selectedSessionId: "ses_current",
      pendingPermissions: [{ id: "perm_1", deviceId: "dev_1", projectPath: "/Users/alice/work/other", sessionID: "ses_other", title: "Approve write", createdAt: 1 }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [
        { id: "proj_current", worktree: "/Users/alice/work/current" },
        { id: "proj_other", worktree: "/Users/alice/work/other" },
      ] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
    ]);

    renderApp();

    expect(await screen.findByText("Inbox(1)")).toBeInTheDocument();
    const otherProject = await screen.findByRole("button", { name: /other/ });
    expect(otherProject).toHaveTextContent("1");
    expect(screen.queryByText("1 input")).not.toBeInTheDocument();
  });

  it("resolves pending question project from session detail", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [{ id: "q_1", sessionID: "ses_other", questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }] }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: { id: "ses_other", title: "Other", directory: "/Users/alice/work/other" } } },
    ]);

    renderApp();

    expect(await screen.findByText("Inbox(1)")).toBeInTheDocument();
    await waitFor(() => expect(useWebStore.getState().pendingQuestions[0]?.projectPath).toBe("/Users/alice/work/other"));
    const otherProject = await screen.findByRole("button", { name: /other/ });
    expect(otherProject).toHaveTextContent("1");
  });

  it("replies to questions with directory query", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingQuestions: [{
        id: "q_1",
        deviceId: "dev_1",
        projectPath: "/Users/alice/work/other",
        sessionID: "ses_other",
        questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }],
        createdAt: 1,
      }],
    });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: true } },
    ]);

    renderApp();

    await userEvent.click(await screen.findByText("Inbox(1)"));
    await userEvent.click(await screen.findByLabelText(/A/));
    await userEvent.click(screen.getByText("Submit answer"));

    await waitFor(() => {
      const body = JSON.parse(String(fetchMock.mock.calls[4][1]?.body));
      expect(body).toMatchObject({
        path: "/question/q_1/reply",
        query: "directory=%2FUsers%2Falice%2Fwork%2Fother",
        projectPath: "/Users/alice/work/other",
      });
    });
  });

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
    await waitFor(() => expect(eventSourceURLs).toEqual(["/api/devices/dev_1/opencode/events"]));
  });

  it("opens the add device modal from the devices header", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [] } },
    ]);

    renderApp();

    await screen.findByText("alice");
    await userEvent.click(screen.getByRole("button", { name: "Add device" }));

    expect(await screen.findByRole("dialog", { name: "Add device" })).toBeInTheDocument();
    expect(screen.getByLabelText("New device")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register device" })).toBeInTheDocument();
  });

  it("registers with Turnstile and email verification", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: true, requireInvite: false } },
      { path: "/api/auth/register/start", body: { ok: true } },
      { path: "/api/auth/register/verify", body: { ok: true, user: user("alice", "member", "alice@example.com") } },
      { path: "/api/me", body: user("alice", "member", "alice@example.com") },
      { path: "/api/devices", body: { devices: [] } },
    ]);

    renderApp();

    await screen.findByText("Remote opencode control plane");
    await userEvent.click(screen.getByRole("radio", { name: "Create account" }));
    await userEvent.type(screen.getByLabelText("Username"), "alice");
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "password123");
    await userEvent.type(screen.getByLabelText("Confirm password"), "password123");
    await waitFor(() => expect(window.turnstile?.render).toHaveBeenCalled());
    await userEvent.click(screen.getByRole("button", { name: "Send verification code" }));

    expect(await screen.findByText(/We sent a verification code/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Verification code"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "Verify and create account" }));

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(fetchMock.mock.calls.map((call) => requestPath(call[0]))).toEqual([
      "/api/me",
      "/api/auth/registration-config",
      "/api/auth/register/start",
      "/api/auth/register/verify",
      "/api/me",
      "/api/devices",
    ]);
  });

  it("clears registration state after registering and logging out", async () => {
    mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: true, requireInvite: false } },
      { path: "/api/auth/register/start", body: { ok: true } },
      { path: "/api/auth/register/verify", body: { ok: true, user: user("alice", "member", "alice@example.com") } },
      { path: "/api/me", body: user("alice", "member", "alice@example.com") },
      { path: "/api/devices", body: { devices: [] } },
      { path: "/api/auth/logout", body: { ok: true } },
      { path: "/api/auth/registration-config", body: { enabled: true, requireInvite: false } },
    ]);

    renderApp();

    await screen.findByText("Remote opencode control plane");
    await userEvent.click(screen.getByRole("radio", { name: "Create account" }));
    await userEvent.type(screen.getByLabelText("Username"), "alice");
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "password123");
    await userEvent.type(screen.getByLabelText("Confirm password"), "password123");
    await waitFor(() => expect(window.turnstile?.render).toHaveBeenCalled());
    await userEvent.click(screen.getByRole("button", { name: "Send verification code" }));
    await screen.findByText(/We sent a verification code/);
    await userEvent.type(screen.getByLabelText("Verification code"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "Verify and create account" }));
    await screen.findByText("alice");

    await openUserMenu("alice");
    await userEvent.click(await screen.findByText("Logout"));

    expect(await screen.findByText("Remote opencode control plane")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Sign in" })).toBeChecked();
    expect(screen.getByLabelText("Username or email")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(screen.queryByText(/We sent a verification code/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Verification code")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("radio", { name: "Create account" }));
    expect(screen.getByLabelText("Username")).toHaveValue("");
    expect(screen.getByLabelText("Email")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(screen.getByLabelText("Confirm password")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Send verification code" })).toBeInTheDocument();
  });

  it("clears workspace state on logout even when the logout request fails", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1" }, parts: [{ type: "text", text: "secret" }] }],
      promptAgent: "plan",
    });
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/auth/logout", status: 500, body: { error: { message: "boom" } } },
      { path: "/api/auth/registration-config", body: { enabled: false, requireInvite: false } },
    ]);

    renderApp();

    await screen.findByText("admin");
    await openUserMenu("admin");
    await userEvent.click(await screen.findByText("Logout"));

    expect(await screen.findByText("Remote opencode control plane")).toBeInTheDocument();
    expect(screen.getByLabelText("Username or email")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(screen.queryByText(/We sent a verification code/)).not.toBeInTheDocument();
    await waitFor(() => {
      expect(useWebStore.getState()).toMatchObject({
        selectedDeviceId: "",
        projectPath: "",
        activeProjectPath: "",
        selectedSessionId: "",
        messages: [],
        promptAgent: "plan",
      });
    });
  });
});

function renderApp() {
  return render(
    <MantineProvider>
      <Notifications />
      <MemoryRouter>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>
    </MantineProvider>,
  );
}

async function openUserMenu(username: string) {
  await userEvent.click(screen.getByRole("button", { name: username }));
}

function mockFetch(responses: Array<{ path: string; status?: number; body: unknown }>) {
  const queue = [...responses];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error(`unexpected request: ${requestPath(input)}`);
    expect(requestPath(input)).toBe(next.path);
    return new Response(JSON.stringify(next.body), {
      status: next.status || 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function requestPath(input: RequestInfo | URL) {
  return input instanceof Request ? new URL(input.url).pathname : new URL(String(input), window.location.origin).pathname;
}

function user(username: string, role: string, email?: string) {
  return { id: `usr_${username}`, username, email, role, disabled: false, emailVerified: Boolean(email) };
}

function resetStore() {
  useWebStore.setState({
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    selectedSessionId: "",
    messages: [],
    modelLimits: {},
    promptAgent: "build",
    sendShortcut: "shift-enter",
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: true,
    soundAlertsEnabled: true,
    pendingTaskSessionIds: [],
    pendingPermissions: [],
    pendingQuestions: [],
  });
}
