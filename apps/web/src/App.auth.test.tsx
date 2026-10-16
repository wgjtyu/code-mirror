import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, openUserMenu, renderApp, requestPath, resetStore, user } from "./App.testUtils";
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

  it("keeps sign-in failures inline instead of converting them to console notifications", async () => {
    mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: false, requireInvite: false } },
      { path: "/api/auth/login", status: 401, body: { error: { message: "invalid credentials" } } },
    ]);

    renderApp();

    await screen.findByText("Remote opencode control plane");
    await userEvent.type(screen.getByLabelText("Username or email"), "alice");
    await userEvent.type(screen.getByLabelText("Password"), "password123");
    await userEvent.click(screen.getByRole("button", { name: "Enter console" }));

    const message = await screen.findByText("invalid credentials");
    expect(message.closest(".mantine-Alert-root")).not.toBeNull();
    expect(screen.getByText("Sign in failed")).toBeInTheDocument();
    expect(document.querySelector(".mantine-Notification-root")).toBeNull();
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
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
    ]);

    renderApp();

    await screen.findByText("Remote opencode control plane");
    await userEvent.clear(screen.getByLabelText("Username or email"));
    await userEvent.type(screen.getByLabelText("Username or email"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "password123");
    await userEvent.click(screen.getByRole("button", { name: "Enter console" }));

    expect(await screen.findAllByText("Mac")).not.toHaveLength(0);
    const paths = fetchMock.mock.calls.map((call) => requestPath(call[0]));
    expect(paths).toEqual(expect.arrayContaining(["/api/devices", "/api/devices/dev_1/opencode", "/api/resources/projects"]));
  });

  it("focuses the composer from printable keys without stealing editable input", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "proj_1", deviceId: "dev_1", ownerUserId: "usr_alice", directory: "/workspace/code-mirror", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/projects/proj_1", body: { id: "proj_1", deviceId: "dev_1", ownerUserId: "usr_alice", accessRole: "owner", directory: "/workspace/code-mirror", createdAt: "", updatedAt: "" } },
      { path: "/api/resources/projects/proj_1/sessions", body: { body: [{ id: "ses_1", title: "Session", directory: "/workspace/code-mirror" }] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects/proj_1/sessions");

    await screen.findByText("alice");
    await userEvent.keyboard("h");

    const composer = screen.getByPlaceholderText("Ask opencode to work in the selected project...");
    expect(composer).toHaveFocus();
    expect(composer).toHaveValue("h");

    const editable = document.createElement("input");
    document.body.appendChild(editable);
    await userEvent.click(editable);
    await userEvent.keyboard("x");
    expect(editable).toHaveFocus();
    expect(editable).toHaveValue("x");
    expect(composer).toHaveValue("h");
    editable.remove();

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
    expect(screen.getByRole("tab", { name: "General" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Notifications" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Print" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Storage" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "About" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Shift + Enter")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument();
    expect(screen.getByText("In-app toast notifications")).toBeInTheDocument();
    expect(screen.getByText("Sound alerts")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Print" }));
    expect(screen.getByRole("heading", { name: "Print" })).toBeInTheDocument();
    expect(screen.getByText("Font")).toBeInTheDocument();
    expect(screen.getByDisplayValue("System Sans")).toBeInTheDocument();
    expect(screen.getByText("Font size")).toBeInTheDocument();
    expect(screen.getByText("11pt")).toBeInTheDocument();
    expect(screen.getByText("Page margins (mm)")).toBeInTheDocument();
    expect(screen.getAllByText("18mm")).toHaveLength(4);
    expect(screen.getByText("Debug print area")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Storage" }));
    expect(screen.getByRole("heading", { name: "Storage" })).toBeInTheDocument();
    expect(screen.getByText("Message cache")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "About" }));
    expect(screen.getByRole("heading", { name: "Build" })).toBeInTheDocument();
  });

  it("opens the add device modal from the devices header", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [] } },
    ]);

    renderApp();

    await screen.findByText("alice");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByRole("dialog", { name: "Add device" })).toBeInTheDocument();
    expect(screen.getByLabelText("New device")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register device" })).toBeInTheDocument();
  });

  it("opens the add device modal from a populated device list", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_alice", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    await screen.findByText("Mac");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByRole("dialog", { name: "Add device" })).toBeInTheDocument();
  });

  it("registers with Turnstile and email verification", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: true, requireInvite: false } },
      { path: "/api/auth/register/start", body: { ok: true } },
      { path: "/api/auth/register/verify", body: { ok: true, user: user("alice", "member", "alice@example.com") } },
      { path: "/api/me", body: user("alice", "member", "alice@example.com") },
      { path: "/api/devices", body: { devices: [] } },
      { path: "/api/notifications/serverchan", body: { configured: false, enabled: false } },
    ]);

    renderApp();

    await screen.findByText("Remote opencode control plane");
    await userEvent.click(await screen.findByRole("radio", { name: "Create account" }));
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
    expect(fetchMock.mock.calls.map((call) => requestPath(call[0])).filter((path) => path !== "/api/log/frontend")).toEqual([
      "/api/me",
      "/api/auth/registration-config",
      "/api/auth/register/start",
      "/api/auth/register/verify",
      "/api/me",
      "/api/notifications/serverchan",
      "/api/devices",
      "/api/notifications",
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
	await userEvent.click(await screen.findByRole("radio", { name: "Create account" }));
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

  it("clears auth and workspace state when an authenticated request returns 401", async () => {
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
      { path: "/api/devices", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/registration-config", body: { enabled: false, requireInvite: false } },
    ]);

    renderApp();

    expect(await screen.findByText("Remote opencode control plane")).toBeInTheDocument();
    expect(screen.getByLabelText("Username or email")).toHaveValue("");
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

  it("resets device readiness on logout so a later login re-fetches the device list", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/auth/logout", body: { ok: true } },
      { path: "/api/auth/registration-config", body: { enabled: false, requireInvite: false } },
    ]);

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(useWebStore.getState().devicesLoaded).toBe(true));

    await openUserMenu("alice");
    await userEvent.click(await screen.findByText("Logout"));

    await screen.findByText("Remote opencode control plane");
    await waitFor(() => {
      expect(useWebStore.getState()).toMatchObject({
        devicesLoaded: false,
        devices: [],
        selectedDeviceId: "",
      });
    });
  });

  it("keeps the authenticated session when an authenticated request returns 503", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1" }, parts: [{ type: "text", text: "secret" }] }],
    });
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", status: 503, body: { error: { message: "authentication is temporarily unavailable" } } },
    ]);

    renderApp();

    expect(await screen.findByText("admin")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Remote opencode control plane")).not.toBeInTheDocument());
    expect(useWebStore.getState()).toMatchObject({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      selectedSessionId: "ses_1",
    });
  });
});
