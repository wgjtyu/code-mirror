import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, requestPath, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

function getSharedPopover() {
  const popover = document.querySelector<HTMLElement>(".navbar-shared-dropdown");
  if (!popover) throw new Error("expected shared resources popover");
  return popover;
}

describe("App sharing", () => {
  it("shares the selected device with another user", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/shares", body: { shares: [] } },
      { path: "/api/shares", body: { id: "grant_1", resourceType: "device", resourceId: "dev_1", userId: "usr_alice", username: "alice", userEmail: "alice@example.com", role: "viewer", createdAt: "" } },
      { path: "/api/shares", body: { shares: [{ id: "grant_1", resourceType: "device", resourceId: "dev_1", userId: "usr_alice", username: "alice", userEmail: "alice@example.com", role: "viewer", createdAt: "" }] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    await userEvent.click(await screen.findByRole("button", { name: "Back to devices" }));
    const shareButton = (await screen.findByText("Share current")).closest("button") as HTMLButtonElement;
    await waitFor(() => expect(shareButton).toBeEnabled());
    fireEvent.click(shareButton);
    await userEvent.type(await screen.findByLabelText("User"), "alice");
    await userEvent.click(screen.getByRole("button", { name: "Share device" }));

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
    const createShareCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes('"resourceType":"device"'));
    expect(createShareCall).toBeDefined();
    expect(JSON.parse(String(createShareCall?.[1]?.body))).toMatchObject({
      resourceType: "device",
      resourceId: "dev_1",
      user: "alice",
      role: "viewer",
    });
    expect(fetchMock.mock.calls.some(([input]) => requestPath(input) === "/api/shares")).toBe(true);
  });

  it("marks devices shared from another owner", async () => {
    mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByText("shared")).toBeInTheDocument();
  });

  it("shows shared project resources even when opencode projects are empty", async () => {
    mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", title: "shared-app", vcs: "git", accessRole: "viewer", createdAt: "2026-06-14T00:00:00Z", updatedAt: "2026-06-14T00:00:00Z" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_shared/projects");

    expect(await screen.findByText("shared-app")).toBeInTheDocument();
    expect(screen.getByText("/workspace/shared-app")).toBeInTheDocument();
    expect(screen.getByText("viewer")).toBeInTheDocument();
  });

  it("inserts resource-only projects without reordering agent projects by resource activity", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_alpha", worktree: "/workspace/alpha", vcs: "git", time: { initialized: 3000 } },
        { id: "proj_beta", worktree: "/workspace/beta", vcs: "git", time: { initialized: 2000 } },
      ] } },
      { path: "/api/resources/projects", body: { projects: [
        { id: "projmeta_alpha", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/alpha", opencodeProjectId: "proj_alpha", title: "alpha", accessRole: "owner", createdAt: "", updatedAt: "", lastSessionAt: "2026-06-17T00:00:00Z" },
        { id: "projmeta_beta", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/beta", opencodeProjectId: "proj_beta", title: "beta", accessRole: "owner", createdAt: "", updatedAt: "", lastSessionAt: "2026-06-18T00:00:00Z" },
        { id: "projmeta_gamma", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/gamma", opencodeProjectId: "proj_gamma", title: "gamma", accessRole: "owner", createdAt: "", updatedAt: "", lastSessionAt: "2026-06-19T00:00:00Z" },
      ] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    const { container } = renderApp("/devices/dev_1/projects");

    expect(await screen.findByText("gamma")).toBeInTheDocument();
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("beta")).toBeInTheDocument();
    const names = Array.from(container.querySelectorAll(".recent-project-name")).map((element) => element.textContent);
    expect(names.slice(0, 3)).toEqual(["alpha", "beta", "gamma"]);
  });

  it("keeps agent project order when only session seenAt is newer", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [
        { id: "proj_recent", worktree: "/workspace/recent", vcs: "git", lastActivityAt: "2026-06-20T00:00:00Z", time: { initialized: 2000 } },
        { id: "proj_stale", worktree: "/workspace/stale", vcs: "git", lastActivityAt: "2026-06-01T00:00:00Z", time: { initialized: 1000 } },
      ] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [
        { id: "ses_stale", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/stale", title: "Stale", accessRole: "owner", seenAt: "2026-06-23T00:00:00Z" },
      ] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    const { container } = renderApp("/devices/dev_1/projects");

    expect(await screen.findByText("recent")).toBeInTheDocument();
    expect(screen.getByText("stale")).toBeInTheDocument();
    const names = Array.from(container.querySelectorAll(".recent-project-name")).map((element) => element.textContent);
    expect(names.slice(0, 2)).toEqual(["recent", "stale"]);
  });

  it("opens shared projects from the navbar popover", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", title: "shared-app", accessRole: "viewer", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
    ], { matchByPath: true });

    renderApp("/devices/dev_shared/projects");

    expect(await screen.findByRole("button", { name: "Shares(1)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Shares(1)" }));
    const sharedPopover = getSharedPopover();
    fireEvent.click((await within(sharedPopover).findByText("shared-app")).closest('[role="button"]') as HTMLElement);

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([input]) => requestPath(input) === "/api/resources/projects/projmeta_1/sessions")).toBe(true),
    );
    await waitFor(() => expect(screen.queryByText("With me (1)")).not.toBeInTheDocument());
  });

  it("opens shared projects from another device in the navbar popover", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_home", name: "Home Mac", ownerUserId: "usr_member", accessRole: "owner", revoked: false, online: true, createdAt: "" }, { id: "dev_other", name: "Other Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_home/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_other", deviceId: "dev_other", ownerUserId: "usr_owner", directory: "/workspace/other-app", title: "other-app", accessRole: "viewer", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_home/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_other_project", title: "Other work", directory: "/workspace/other-app" }] } },
      { path: "/api/resources/projects/projmeta_other/sessions", body: { items: [{ id: "ses_other_project", title: "Other work", directory: "/workspace/other-app" }], archivedCount: 0, preferenceRevision: 1 } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/session/ses_other_project/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_other", deviceId: "dev_other", ownerUserId: "usr_owner", directory: "/workspace/other-app", title: "other-app", accessRole: "viewer", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_home/projects");

    expect(await screen.findByRole("button", { name: "Shares(1)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Shares(1)" }));
    const sharedPopover = getSharedPopover();
    expect(await within(sharedPopover).findByText("Other Mac")).toBeInTheDocument();
    fireEvent.click((await within(sharedPopover).findByText("other-app")).closest('[role="button"]') as HTMLElement);

    await waitFor(() => {
      const sessionCall = fetchMock.mock.calls.find(([input, init]) => requestPath(input) === "/api/devices/dev_other/opencode" && String(init?.body || "").includes('"path":"/session"'));
      expect(JSON.parse(String(sessionCall?.[1]?.body))).toMatchObject({ projectPath: "/workspace/other-app" });
    });
    expect((await screen.findAllByRole("button", { name: /Other work/ }))[0]).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("With me (1)")).not.toBeInTheDocument());
  });

  it("shows shared session resources for the active opencode project when raw sessions are empty", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_shared", worktree: "/workspace/shared-app", vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", opencodeProjectId: "proj_shared", title: "shared-app", accessRole: "viewer", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_shared", projectId: "projmeta_1", opencodeProjectId: "proj_shared", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", title: "Shared session", accessRole: "viewer", seenAt: "2026-06-14T00:00:00Z" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/session/ses_shared/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_shared/projects");

    await userEvent.click(await screen.findByRole("button", { name: /shared-app/ }));
    await userEvent.click((await screen.findAllByRole("button", { name: /Shared session/ }))[0]);
    expect(screen.getAllByText("viewer").length).toBeGreaterThan(0);
    expect(screen.getByText("You have view-only access to this session.")).toBeInTheDocument();
    const messageCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/session/ses_shared/message"));
    expect(JSON.parse(String(messageCall?.[1]?.body))).toMatchObject({ projectPath: "/workspace/shared-app" });
    await waitFor(() => expect(screen.queryByText("With me (1)")).not.toBeInTheDocument());
  });

  it("lets project operators create a new session from the session list", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_shared", worktree: "/workspace/shared-app", vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", opencodeProjectId: "proj_shared", title: "shared-app", accessRole: "operator", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects/projmeta_1/sessions", body: { body: [] } },
      { path: "/api/resources/projects/projmeta_1/sessions", body: { body: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: { id: "ses_new", title: "New work", directory: "/workspace/shared-app" } } },
      { path: "/api/resources/projects/projmeta_1/sessions", body: { body: [{ id: "ses_new", title: "New work", directory: "/workspace/shared-app" }] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_shared/projects");

    await userEvent.click(await screen.findByRole("button", { name: /shared-app/ }));
    await screen.findByText("Create a session to start working in this project.");
    const newSessionButton = screen.getByLabelText("New session");
    expect(newSessionButton).toBeEnabled();
    await userEvent.click(newSessionButton);

    expect((await screen.findAllByRole("button", { name: /New work/ }))[0]).toBeInTheDocument();
    const createCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes('"method":"POST"') && String(init?.body || "").includes('"path":"/session"'));
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      method: "POST",
      path: "/session",
      projectPath: "/workspace/shared-app",
      body: { directory: "/workspace/shared-app" },
    });
    expect(useWebStore.getState().selectedSessionId).toBe("ses_new");
  });

  it("opens a session-only shared parent project with only the shared session", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_shared", worktree: "/workspace/shared-app", vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", opencodeProjectId: "proj_shared", title: "shared-app", vcs: "git", accessRole: "viewer", createdAt: "2026-06-14T00:00:00Z", updatedAt: "2026-06-14T00:00:00Z" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_shared", projectId: "projmeta_1", opencodeProjectId: "proj_shared", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", title: "Shared session", accessRole: "viewer", seenAt: "2026-06-14T00:00:00Z" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_shared", title: "Shared session", directory: "/workspace/shared-app" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/session/ses_shared/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_shared/projects");

    await userEvent.click(await screen.findByRole("button", { name: /shared-app/ }));
    expect((await screen.findAllByRole("button", { name: /Shared session/ }))[0]).toBeInTheDocument();
    expect(screen.queryByText("Private session")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => requestPath(input) === "/api/resources/projects/projmeta_1/sessions")).toBe(true);
  });

  it("does not merge owner session resources into the active paged session list", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_a", worktree: "/workspace/app", vcs: "git" }, { id: "proj_b", worktree: "/workspace/private", vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [
        { id: "projmeta_a", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", opencodeProjectId: "proj_a", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" },
        { id: "projmeta_b", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/private", opencodeProjectId: "proj_b", title: "private", accessRole: "owner", createdAt: "", updatedAt: "" },
      ] } },
      { path: "/api/resources/sessions", body: { sessions: [
        { id: "ses_a", projectId: "projmeta_a", opencodeProjectId: "proj_a", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "App session", accessRole: "owner", seenAt: "" },
        { id: "ses_b", projectId: "projmeta_b", opencodeProjectId: "proj_b", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/private", title: "Private session", accessRole: "owner", seenAt: "" },
      ] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    await userEvent.click(await screen.findByRole("button", { name: /app/ }));
    expect(await screen.findByText("No sessions loaded")).toBeInTheDocument();
    expect(screen.queryByText("App session")).not.toBeInTheDocument();
    expect(screen.queryByText("Private session")).not.toBeInTheDocument();
  });

  it("opens shared sessions from the navbar popover", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_shared", directory: "/workspace/shared-app", title: "Shared app" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_shared", projectId: "projmeta_1", deviceId: "dev_shared", ownerUserId: "usr_owner", directory: "/workspace/shared-app", title: "Shared session", accessRole: "viewer", seenAt: "2026-06-14T00:00:00Z" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/session/ses_shared/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_shared/projects");

    expect(await screen.findByRole("button", { name: "Shares(1)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Shares(1)" }));
    const sharedPopover = getSharedPopover();
    const sharedSession = await within(sharedPopover).findByText("Shared session");
    fireEvent.click(sharedSession.closest('[role="button"]') as HTMLElement);

    await waitFor(() => {
      const messageCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/session/ses_shared/message"));
      expect(JSON.parse(String(messageCall?.[1]?.body))).toMatchObject({ projectPath: "/workspace/shared-app" });
    });
  });

  it("opens shared sessions from another device in the navbar popover", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_home", name: "Home Mac", ownerUserId: "usr_member", accessRole: "owner", revoked: false, online: true, createdAt: "" }, { id: "dev_other", name: "Other Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_home/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_other", projectId: "proj_other", deviceId: "dev_other", ownerUserId: "usr_owner", directory: "/workspace/other-app", title: "Other session", accessRole: "viewer", seenAt: "2026-06-14T00:00:00Z" }] } },
      { path: "/api/devices/dev_home/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/session/ses_other/message", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects/proj_other", body: { id: "proj_other", deviceId: "dev_other", ownerUserId: "usr_owner", directory: "/workspace/other-app", title: "other-app", accessRole: "viewer", createdAt: "2026-06-14T00:00:00Z", updatedAt: "2026-06-14T00:00:00Z" } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_other", projectId: "proj_other", deviceId: "dev_other", ownerUserId: "usr_owner", directory: "/workspace/other-app", title: "Other session", accessRole: "viewer", seenAt: "2026-06-14T00:00:00Z" }] } },
      { path: "/api/devices/dev_other/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_home/projects");

    expect(await screen.findByRole("button", { name: "Shares(1)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Shares(1)" }));
    const sharedPopover = getSharedPopover();
    expect(await within(sharedPopover).findByText("Other Mac")).toBeInTheDocument();
    fireEvent.click((await within(sharedPopover).findByText("Other session")).closest('[role="button"]') as HTMLElement);

    await waitFor(() => {
      const messageCall = fetchMock.mock.calls.find(([input, init]) => requestPath(input) === "/api/devices/dev_other/opencode" && String(init?.body || "").includes("/session/ses_other/message"));
      expect(JSON.parse(String(messageCall?.[1]?.body))).toMatchObject({ projectPath: "/workspace/other-app" });
    });
    await waitFor(() => expect(screen.queryByText("With me (1)")).not.toBeInTheDocument());
  });

  it("does not count owner resources as shared in the navbar", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_admin", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByRole("button", { name: "Shares(0)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Shares(0)" }));
    expect(await screen.findByText("No shared resources")).toBeInTheDocument();
    await userEvent.click(screen.getByText("By me (0)"));
    expect(await screen.findByText("No shared-by-you resources")).toBeInTheDocument();
    expect(screen.getByText("Resources you share with others will appear here.")).toBeInTheDocument();
  });

  it("shows shared owner resources in the by me tab and opens manage sharing", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }, { id: "projmeta_2", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/private", title: "private", accessRole: "owner", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "Owned session", accessRole: "owner", seenAt: "" }, { id: "ses_2", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/private", title: "Private session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/shares/mine", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }], sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/shares", body: { shares: [] } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByRole("button", { name: "Shares(0)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Shares(0)" }));
    await userEvent.click(await screen.findByText("By me (2)"));
    expect(await screen.findAllByText("app")).not.toHaveLength(0);
    expect(screen.getAllByText("Owned session")).not.toHaveLength(0);
    await userEvent.click((await screen.findAllByText("Manage shares"))[0]);
    expect(await screen.findByLabelText("User")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("By me (2)")).not.toBeInTheDocument());
  });

  it("shows shared-by-me resources across devices", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Work Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }, { id: "dev_2", name: "Laptop", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/shares/mine", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }], sessions: [{ id: "ses_2", deviceId: "dev_2", ownerUserId: "usr_admin", directory: "/workspace/laptop", title: "Laptop session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/shares", body: { shares: [] } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByRole("button", { name: "Shares(0)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Shares(0)" }));
    await userEvent.click(await screen.findByText("By me (2)"));
    expect(await screen.findAllByText("Work Mac")).not.toHaveLength(0);
    expect(screen.getAllByText("Laptop")).not.toHaveLength(0);
    expect(screen.getByText("Laptop session")).toBeInTheDocument();
    await userEvent.click((await screen.findAllByText("Manage shares"))[1]);
    expect(await screen.findByLabelText("User")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("By me (2)")).not.toBeInTheDocument());
  });

  it("prevents viewer devices from sending prompts", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", accessRole: "viewer", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_shared/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    useWebStore.setState({ selectedSessionId: "ses_1", sessions: [{ id: "ses_1", title: "Read only" }], messages: [] });

    renderApp();

    expect(await screen.findByText("You have view-only access to this session.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send prompt" })).toBeDisabled();
    await userEvent.type(screen.getByPlaceholderText("Ask opencode to work in the selected project..."), "try sending{Shift>}{Enter}{/Shift}");
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes("prompt_async"))).toBe(false));
    expect(screen.queryByText("Request failed")).not.toBeInTheDocument();
    expect(screen.queryByText("operator access required")).not.toBeInTheDocument();
  });

  it("clears sessions when a previously selected shared device disappears", async () => {
    mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [] } },
    ]);
    useWebStore.setState({
      selectedDeviceId: "dev_shared",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Old shared session" }],
      messages: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "old message" }] }],
      activeProjectPath: "/old/project",
      projectPath: "/old/project",
    });

    renderApp();

    await waitFor(() => expect(screen.queryByText("Old shared session")).not.toBeInTheDocument());
    expect(screen.queryByText("old message")).not.toBeInTheDocument();
  });

  it("shares an owned session", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_app", worktree: "/workspace/app", vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", opencodeProjectId: "proj_app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", projectId: "projmeta_1", opencodeProjectId: "proj_app", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Owned session", directory: "/workspace/app" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_admin", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/shares", body: { shares: [] } },
      { path: "/api/shares", body: { id: "grant_1", resourceType: "session", resourceId: "ses_1", userId: "usr_alice", username: "alice", role: "viewer", createdAt: "" } },
      { path: "/api/shares", body: { shares: [{ id: "grant_1", resourceType: "session", resourceId: "ses_1", userId: "usr_alice", username: "alice", role: "viewer", createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_admin", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
    ], { matchByPath: true });
    useWebStore.setState({ selectedSessionId: "ses_1", sessions: [{ id: "ses_1", title: "Owned session" }] });

    renderApp("/devices/dev_1/projects");

    await userEvent.click(await screen.findByRole("button", { name: /app/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Share session Owned session" }));
    await userEvent.type(await screen.findByLabelText("User"), "alice");
    await userEvent.click(screen.getByRole("button", { name: "Share session" }));

    expect(await screen.findByText("alice")).toBeInTheDocument();
    const createShareCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes('"resourceType":"session"'));
    expect(createShareCall).toBeDefined();
    expect(JSON.parse(String(createShareCall?.[1]?.body))).toMatchObject({ resourceType: "session", resourceId: "ses_1", user: "alice", role: "viewer" });
  });

  it("updates an existing share role", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_app", worktree: "/workspace/app", vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", opencodeProjectId: "proj_app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", projectId: "projmeta_1", opencodeProjectId: "proj_app", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Owned session", directory: "/workspace/app" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_admin", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
      { path: "/api/shares", body: { shares: [{ id: "grant_1", resourceType: "session", resourceId: "ses_1", userId: "usr_alice", username: "alice", role: "viewer", createdAt: "" }] } },
      { path: "/api/shares/grant_1", body: { id: "grant_1", resourceType: "session", resourceId: "ses_1", userId: "usr_alice", username: "alice", role: "operator", createdAt: "" } },
      { path: "/api/shares", body: { shares: [{ id: "grant_1", resourceType: "session", resourceId: "ses_1", userId: "usr_alice", username: "alice", role: "operator", createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", ownerUserId: "usr_admin", title: "Owned session", accessRole: "owner", seenAt: "" }] } },
    ], { matchByPath: true });
    useWebStore.setState({ selectedSessionId: "ses_1", sessions: [{ id: "ses_1", title: "Owned session" }] });

    renderApp("/devices/dev_1/projects");

    await userEvent.click(await screen.findByRole("button", { name: /app/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Share session Owned session" }));
    await userEvent.selectOptions(await screen.findByLabelText("Role for alice"), "operator");

    const updateCall = fetchMock.mock.calls.find(([input]) => requestPath(input) === "/api/shares/grant_1");
    expect(updateCall).toBeDefined();
    expect(updateCall?.[1]?.method).toBe("PATCH");
    expect(JSON.parse(String(updateCall?.[1]?.body))).toMatchObject({ role: "operator" });
    expect(await screen.findByDisplayValue("Operator")).toBeInTheDocument();
  });

  it("shares an owned project from the project list", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_raw", worktree: "/workspace/app", vcs: "git" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/shares", body: { shares: [] } },
      { path: "/api/shares", body: { id: "grant_1", resourceType: "project", resourceId: "projmeta_1", userId: "usr_alice", username: "alice", role: "viewer", createdAt: "" } },
      { path: "/api/shares", body: { shares: [{ id: "grant_1", resourceType: "project", resourceId: "projmeta_1", userId: "usr_alice", username: "alice", role: "viewer", createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "projmeta_1", deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", title: "app", accessRole: "owner", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    renderApp("/devices/dev_1/projects");

    await userEvent.click(await screen.findByRole("button", { name: "Share project app" }));
    await userEvent.type(await screen.findByLabelText("User"), "alice");
    await userEvent.click(screen.getByRole("button", { name: "Share project" }));

    expect(await screen.findByText("alice")).toBeInTheDocument();
    const createShareCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes('"resourceType":"project"'));
    expect(createShareCall).toBeDefined();
    expect(JSON.parse(String(createShareCall?.[1]?.body))).toMatchObject({ resourceType: "project", resourceId: "projmeta_1", user: "alice", role: "viewer" });
  });

  it("orders navbar actions as inbox, shared, admin, then user menu", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    renderApp();

    const inbox = await screen.findByRole("button", { name: "Inbox(0)" });
    const shared = screen.getByRole("button", { name: "Shares(0)" });
    const adminLink = screen.getByRole("link", { name: "后台管理" });
    const userMenu = screen.getByRole("button", { name: /admin/ });
    expect(inbox.compareDocumentPosition(shared) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(shared.compareDocumentPosition(adminLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(adminLink.compareDocumentPosition(userMenu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
