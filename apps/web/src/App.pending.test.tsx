import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App pending interactions", () => {
  it("refreshes pending permissions from opencode", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/Users/alice/work/app",
      activeProjectPath: "/Users/alice/work/app",
      projectsByDeviceId: { dev_1: [{ id: "proj_app", worktree: "/Users/alice/work/app" }] },
      sessionProjectIndex: { ses_1: { projectPath: "/Users/alice/work/app", title: "Current session", deviceId: "dev_1" } },
      sessions: [{ id: "ses_1", title: "Current session", directory: "/Users/alice/work/app" }],
      selectedSessionId: "ses_1",
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_app", worktree: "/Users/alice/work/app" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "per_1", sessionID: "ses_1", title: "Approve read", pattern: ".env" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "per_1", sessionID: "ses_1", title: "Approve read", pattern: ".env" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    expect(await screen.findByText("Inbox(1)")).toBeInTheDocument();
    await userEvent.click(screen.getByText("Inbox(1)"));
    expect((await screen.findAllByText("Approve read")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Current session").length).toBeGreaterThan(0);
    expect(screen.getAllByText("app").length).toBeGreaterThan(1);
    await waitFor(() => expect(useWebStore.getState().pendingPermissions[0]).toMatchObject({ id: "per_1", projectPath: "/Users/alice/work/app" }));
  });

  it("shows project resource title and cached session title for pending permissions", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectsByDeviceId: { dev_1: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] },
      sessionProjectIndex: { ses_other: { projectPath: "/Users/alice/work/other", title: "Deploy session", deviceId: "dev_1" } },
      pendingPermissions: [{
        id: "perm_1",
        deviceId: "dev_1",
        projectPath: "/Users/alice/work/other",
        sessionID: "ses_other",
        title: "Approve deploy",
        createdAt: 1,
      }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "res_project", deviceId: "dev_1", ownerUserId: "usr_alice", directory: "/Users/alice/work/other", title: "Other Project", createdAt: "", updatedAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("Inbox(1)"));
    expect(await screen.findByText("Approve deploy")).toBeInTheDocument();
    expect(screen.getByText("Other Project")).toBeInTheDocument();
    expect(screen.getByText("Deploy session")).toBeInTheDocument();
  });

  it("shows permission tool call context when message and call ids match", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      messagesBySessionKey: {
        "dev_1:ses_1": [{
          info: { id: "msg_1", role: "assistant" },
          parts: [{
            type: "tool",
            tool: "bash",
            callID: "call_match",
            state: { status: "completed", title: "Run tests", input: { command: "npm test" }, output: "tests passed" },
          }],
        }],
      },
      pendingPermissions: [{
        id: "perm_1",
        deviceId: "dev_1",
        projectPath: "/Users/alice/work/app",
        sessionID: "ses_1",
        messageID: "msg_1",
        callID: "call_match",
        title: "Approve command",
        createdAt: 1,
      }],
      sessionProjectIndex: { ses_1: { projectPath: "/Users/alice/work/app", title: "Build session" } },
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_app", worktree: "/Users/alice/work/app" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_dev_1_Usersaliceworkapp", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/Users/alice/work/app", createdAt: "", updatedAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("Inbox(1)"));
    expect(await screen.findByText("tool call")).toBeInTheDocument();
    expect(screen.getByText("bash")).toBeInTheDocument();
    expect(screen.getByText("completed")).toBeInTheDocument();
    expect(screen.getByText("Run tests")).toBeInTheDocument();
    expect(screen.getByText(/npm test/)).toBeInTheDocument();
    expect(screen.getByText(/tests passed/)).toBeInTheDocument();
  });

  it("does not guess permission tool call context when call id is missing from message parts", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      messagesBySessionKey: {
        "dev_1:ses_1": [{
          info: { id: "msg_1", role: "assistant" },
          parts: [{ type: "tool", tool: "bash", callID: "other_call", state: { title: "Wrong tool", input: { command: "rm -rf tmp" } } }],
        }],
      },
      pendingPermissions: [{
        id: "perm_1",
        deviceId: "dev_1",
        projectPath: "/Users/alice/work/app",
        sessionID: "ses_1",
        messageID: "msg_1",
        callID: "call_missing",
        title: "Approve command",
        createdAt: 1,
      }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("Inbox(1)"));
    expect(screen.queryByText("tool call")).not.toBeInTheDocument();
    expect(screen.queryByText("Wrong tool")).not.toBeInTheDocument();
    expect(screen.queryByText(/rm -rf tmp/)).not.toBeInTheDocument();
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
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
    ]);

    renderApp("/devices/dev_1/projects");

    expect(await screen.findByText("Inbox(1)")).toBeInTheDocument();
    const otherProject = await screen.findByRole("button", { name: /other/ });
    expect(otherProject).toHaveTextContent("1");
    expect(screen.queryByText("1 input")).not.toBeInTheDocument();
  });

  it("refreshes pending permissions for the opened project", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_app", worktree: "/Users/alice/work/app" },
        { id: "proj_other", worktree: "/Users/alice/work/other" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "per_other", sessionID: "ses_other", title: "Approve deploy" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_other", title: "Other session", directory: "/Users/alice/work/other" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_other/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    await userEvent.click(await screen.findByRole("button", { name: /other/ }));

    await waitFor(() => expect(useWebStore.getState().pendingPermissions[0]).toMatchObject({
      id: "per_other",
      projectPath: "/Users/alice/work/other",
    }));
    const permissionCall = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .find((body) => body.path === "/permission" && body.projectPath === "/Users/alice/work/other");
    expect(permissionCall).toBeDefined();
  });

  it("does not remove other project permissions when refreshing one project", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [
        { id: "per_app", deviceId: "dev_1", projectPath: "/Users/alice/work/app", sessionID: "ses_app", title: "Approve app", createdAt: 1 },
        { id: "per_other", deviceId: "dev_1", projectPath: "/Users/alice/work/other", sessionID: "ses_other", title: "Approve other", createdAt: 2 },
      ],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_app", worktree: "/Users/alice/work/app" },
        { id: "proj_other", worktree: "/Users/alice/work/other" },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    await userEvent.click(await screen.findByRole("button", { name: /other/ }));

    await waitFor(() => expect(useWebStore.getState().pendingPermissions.map((permission) => permission.id)).toEqual(["per_app"]));
  });

  it("resolves pending question project from session detail", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/Users/alice/work/other",
      activeProjectPath: "/Users/alice/work/other",
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_1", sessionID: "ses_other", questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }] }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_other", body: { ok: true, status: 200, body: { id: "ses_other", title: "Other", directory: "/Users/alice/work/other" } } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    expect(await screen.findByText("Inbox(1)")).toBeInTheDocument();
    await waitFor(() => expect(useWebStore.getState().pendingQuestions[0]?.projectPath).toBe("/Users/alice/work/other"));
    const otherProject = await screen.findByRole("button", { name: /other/ });
    expect(otherProject).toHaveTextContent("1");
  });

  it("refresh assigns the active project path to multiple pending permissions for the same session", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/Users/alice/work/other",
      activeProjectPath: "/Users/alice/work/other",
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [
        { id: "p_1", sessionID: "ses_shared", title: "Perm One", createdAt: 1 },
        { id: "p_2", sessionID: "ses_shared", title: "Perm Two", createdAt: 1 },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    expect(await screen.findByText("Inbox(2)")).toBeInTheDocument();
    await waitFor(() => {
      const perms = useWebStore.getState().pendingPermissions;
      expect(perms).toHaveLength(2);
      expect(perms.every((p) => p.projectPath === "/Users/alice/work/other")).toBe(true);
      expect(perms.map((p) => p.id).sort()).toEqual(["p_1", "p_2"]);
    });
    const otherProject = await screen.findByRole("button", { name: /other/ });
    expect(otherProject).toHaveTextContent("1");
  });

  it("refresh assigns the active project path to multiple pending questions for the same session", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/Users/alice/work/other",
      activeProjectPath: "/Users/alice/work/other",
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [
        { id: "q_1", sessionID: "ses_shared", questions: [{ question: "Q1", header: "H1", options: [] }] },
        { id: "q_2", sessionID: "ses_shared", questions: [{ question: "Q2", header: "H2", options: [] }] },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    expect(await screen.findByText("Inbox(2)")).toBeInTheDocument();
    await waitFor(() => {
      const questions = useWebStore.getState().pendingQuestions;
      expect(questions).toHaveLength(2);
      expect(questions.every((q) => q.projectPath === "/Users/alice/work/other")).toBe(true);
      expect(questions.map((q) => q.id).sort()).toEqual(["q_1", "q_2"]);
    });
  });

  it("replies to questions with directory query", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/Users/alice/work/other",
      activeProjectPath: "/Users/alice/work/other",
      sessionProjectIndex: { ses_other: { projectPath: "/Users/alice/work/other", title: "Other", deviceId: "dev_1" } },
      projectsByDeviceId: { dev_1: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] },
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
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_other", worktree: "/Users/alice/work/other" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "res_other", deviceId: "dev_1", ownerUserId: "usr_alice", directory: "/Users/alice/work/other", title: "Other Project", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_other", deviceId: "dev_1", directory: "/Users/alice/work/other", projectId: "proj_other", ownerUserId: "usr_alice" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_1", sessionID: "ses_other", questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }] }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_other", body: { ok: true, status: 200, body: { id: "ses_other", title: "Other", directory: "/Users/alice/work/other" } } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: true } },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("Inbox(1)"));
    await userEvent.click(await screen.findByRole("radio", { name: /A/ }));
    const submit = screen.getAllByText("Submit answer").find((button) => !button.closest('[data-testid="inbox-interaction-modal"], .inbox-interaction-modal'));
    if (!submit) throw new Error("expected popover submit answer");
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);

    await waitFor(() => {
      const replyCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/question/q_1/reply"));
      expect(replyCall).toBeDefined();
      const body = JSON.parse(String(replyCall?.[1]?.body));
      expect(body).toMatchObject({
        path: "/question/q_1/reply",
        query: "directory=%2FUsers%2Falice%2Fwork%2Fother&sessionId=ses_other",
        projectPath: "/Users/alice/work/other",
      });
    });
  });

  it("removes stale permission requests when opencode returns 404", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [{
        id: "per_stale",
        deviceId: "dev_1",
        projectPath: "/Users/alice/work/app",
        sessionID: "ses_1",
        title: "Approve write",
        createdAt: 1,
      }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "per_stale", sessionID: "ses_1", projectPath: "/Users/alice/work/app", title: "Approve write" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/permissions/per_stale", body: { ok: false, status: 404 } },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("Inbox(1)"));
    const approveTitle = (await screen.findAllByText("Approve write")).find((element) => element.closest(".permission-card"));
    expect(approveTitle).toBeDefined();
    const rejectButton = approveTitle?.closest(".permission-card")?.querySelector("button:last-of-type") as HTMLButtonElement;
    expect(rejectButton).toBeDefined();
    await userEvent.click(rejectButton);

    await waitFor(() => expect(useWebStore.getState().pendingPermissions).toEqual([]));
    expect(screen.getByText("Inbox(0)")).toBeInTheDocument();
  });

  it("shows loading only on the selected permission response button", async () => {
    let resolvePermission: (() => void) | undefined;
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [{
        id: "per_1",
        deviceId: "dev_1",
        projectPath: "/Users/alice/work/app",
        sessionID: "ses_1",
        title: "Approve write",
        createdAt: 1,
      }],
    });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "per_1", sessionID: "ses_1", projectPath: "/Users/alice/work/app", title: "Approve write" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_1/permissions/per_1",
        delay: new Promise<void>((resolve) => { resolvePermission = resolve; }),
        body: { ok: true, status: 200, body: true },
      },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("Inbox(1)"));
    const approveTitle = (await screen.findAllByText("Approve write")).find((element) => element.closest(".permission-card"));
    expect(approveTitle).toBeDefined();
    const card = approveTitle?.closest(".permission-card") as HTMLElement;
    const buttonForText = (text: string) => {
      const label = Array.from(card.querySelectorAll("button")).find((button) => button.textContent?.includes(text));
      expect(label).toBeDefined();
      return label as HTMLButtonElement;
    };
    const allowOnce = buttonForText("Allow once");
    const alwaysAllow = buttonForText("Always allow");
    const reject = buttonForText("Reject");
    await userEvent.click(reject);

    await waitFor(() => expect(reject).toHaveAttribute("data-loading"));
    expect(allowOnce).not.toHaveAttribute("data-loading");
    expect(alwaysAllow).not.toHaveAttribute("data-loading");

    await act(async () => {
      resolvePermission?.();
    });
    await waitFor(() => expect(useWebStore.getState().pendingPermissions).toEqual([]));
    expect(useWebStore.getState().inboxHistory[0]).toMatchObject({
      kind: "permission",
      response: "reject",
      item: { id: "per_1", title: "Approve write" },
    });
  });

  it("refreshes pending questions exactly once when inbox page mounts", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/Users/alice/work/app",
      activeProjectPath: "/Users/alice/work/app",
    });
    const questionWithInbox = { ok: true, status: 200, body: [{ id: "q_inbox", sessionID: "ses_1", questions: [{ question: "Inbox question?", header: "Ask", options: [{ label: "OK", description: "" }] }] }] };
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_app", worktree: "/Users/alice/work/app" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: questionWithInbox },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1", body: { ok: true, status: 200, body: { id: "ses_1", title: "Current", directory: "/Users/alice/work/app" } } },
    ], { matchByPath: true });

    renderApp("/inbox");

    expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeInTheDocument();

    await waitFor(() => {
      const questionCalls = fetchMock.mock.calls.filter(([, init]) => String(init?.body || "").includes('"path":"/question"'));
      expect(questionCalls).toHaveLength(2);
    });
    await waitFor(() => expect(useWebStore.getState().pendingQuestions.some((q) => q.id === "q_inbox")).toBe(true));
    expect(await screen.findByText("Inbox question?")).toBeInTheDocument();
  });
});
