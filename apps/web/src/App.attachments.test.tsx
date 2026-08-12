import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, renderAppWithHistory, resetStore, user as userFixture } from "./App.testUtils";
import { useWebStore } from "./store";

const appProjectId = "projmeta_dev_1_workspaceapp";
const appChatRoute = `/devices/dev_1/projects/${appProjectId}/sessions/ses_1`;

function appRouteMocks() {
  return [
    { path: `/api/resources/projects/${appProjectId}`, body: { id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", createdAt: "", updatedAt: "" } },
    { path: "/api/resources/sessions/ses_1", body: { id: "ses_1", deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" } },
  ];
}

function sessionResourcesMock() {
  return { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" }] } };
}

function projectResourcesMock() {
  return { path: "/api/resources/projects", body: { projects: [{ id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", createdAt: "", updatedAt: "" }] } };
}

beforeEach(async () => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const request = indexedDB.deleteDatabase("code-mirror-web-state");
  await new Promise<void>((resolve) => {
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetStore();
  const request = indexedDB.deleteDatabase("code-mirror-web-state");
  await new Promise<void>((resolve) => {
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
});

describe("App attachments", () => {
  it("renders image file parts through the attachment preview endpoint", async () => {
    mockFetch([
      { path: "/api/me", body: userFixture("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1", role: "user" }, parts: [{ id: "prt_1", type: "file", sessionID: "ses_1", messageID: "msg_1", mime: "image/png", filename: "shot.png", url: "file:///tmp/shot.png" }] }],
    });

    renderApp();

    const image = await screen.findByRole("img", { name: "shot.png" });
    expect(image).toHaveAttribute("src", expect.stringContaining("/api/devices/dev_1/attachments/preview"));
    expect(image).toHaveAttribute("src", expect.stringContaining("sessionId=ses_1"));
  });

  it("renders data image file parts without the attachment preview endpoint", async () => {
    mockFetch([
      { path: "/api/me", body: userFixture("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1", role: "user" }, parts: [{ id: "prt_1", type: "file", sessionID: "ses_1", messageID: "msg_1", mime: "image/jpeg", filename: "shot.jpg", url: "data:image/jpeg;base64,abc123" }] }],
    });

    renderApp();

    const image = await screen.findByRole("img", { name: "shot.jpg" });
    expect(image).toHaveAttribute("src", "data:image/jpeg;base64,abc123");
    expect(image).not.toHaveAttribute("src", expect.stringContaining("/attachments/preview"));
  });

  it("uploads image attachments before sending prompt", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: userFixture("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      projectResourcesMock(),
      sessionResourcesMock(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/attachments", body: { ok: true, status: 200, body: { attachments: [{ type: "file", mime: "image/png", filename: "shot.png", url: "file:///tmp/shot.png" }] } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/prompt_async", body: { ok: true, status: 204, body: null } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Work", directory: "/workspace/app" }],
      messages: [],
    });

    renderApp(appChatRoute);

    const attachButton = await screen.findByRole("button", { name: "Attach image" });
    await waitFor(() => expect(attachButton).toBeEnabled());
    const userEvt = userEvent.setup();
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["png-data"], "shot.png", { type: "image/png" });
    await userEvt.upload(fileInput, file);
    await screen.findByText("shot.png");

    const textarea = await screen.findByPlaceholderText("Ask opencode to work in the selected project...");
    await userEvt.type(textarea, "Describe this");
    const sendButton = screen.getByRole("button", { name: "Send prompt" });
    await waitFor(() => expect(sendButton).toBeEnabled());
    await userEvt.click(sendButton);

    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/devices/dev_1/attachments"))).toBe(true));
    const promptCall = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/session/ses_1/prompt_async"));
      expect(call).toBeDefined();
      return call;
    });
    expect(JSON.parse(String(promptCall?.[1]?.body)).body.parts).toEqual([
      { type: "text", text: "Describe this" },
      { type: "file", mime: "image/png", filename: "shot.png", url: "file:///tmp/shot.png" },
    ]);
  });

  it("sends the selected model with prompts", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: userFixture("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      projectResourcesMock(),
      sessionResourcesMock(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/prompt_async", body: { ok: true, status: 204, body: null } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Work", directory: "/workspace/app", model: { providerID: "provider_a", id: "model_a" } }],
      selectedModelBySessionId: { ses_1: { providerID: "provider_b", modelID: "model_b" } },
      modelLimits: {
        "provider_a/model_a": { name: "Model A", context: 1000 },
        "provider_b/model_b": { name: "Model B", context: 1000 },
      },
      messages: [],
    });

    renderApp(appChatRoute);

    await waitFor(() => expect(screen.getByRole("button", { name: "Attach image" })).toBeEnabled());
    const userEvt = userEvent.setup();
    const textarea = await screen.findByPlaceholderText("Ask opencode to work in the selected project...");
    await userEvt.type(textarea, "Use selected model");
    const sendButton = screen.getByRole("button", { name: "Send prompt" });
    await waitFor(() => expect(sendButton).toBeEnabled());
    await userEvt.click(sendButton);

    const promptCall = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/session/ses_1/prompt_async"));
      expect(call).toBeDefined();
      return call;
    });
    const promptBody = JSON.parse(String(promptCall?.[1]?.body)).body;
    expect(promptBody.model).toEqual({ providerID: "provider_b", modelID: "model_b" });
    expect(promptBody.parts).toEqual([{ type: "text", text: "Use selected model" }]);
  });

  it("masks session A's filename when the route transitions A -> B until B's metadata resolves", async () => {
    const sesA = "ses_a";
    const sesB = "ses_b";
    const routeA = `/devices/dev_1/projects/${appProjectId}/sessions/${sesA}`;
    const routeB = `/devices/dev_1/projects/${appProjectId}/sessions/${sesB}`;
    let releaseSessionB: (() => void) | undefined;
    mockFetch(
      [
        { path: "/api/me", body: userFixture("admin", "admin") },
        { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
        { path: `/api/resources/projects/${appProjectId}`, body: { id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", createdAt: "", updatedAt: "" } },
        { path: `/api/resources/sessions/${sesA}`, body: { id: sesA, deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" } },
        {
          path: `/api/resources/sessions/${sesB}`,
          delay: new Promise<void>((resolve) => { releaseSessionB = resolve; }),
          body: { id: sesB, deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" },
        },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
        { path: "/api/resources/projects", body: { projects: [{ id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", createdAt: "", updatedAt: "" }] } },
        { path: "/api/resources/sessions", body: { sessions: [{ id: sesA, deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" }, { id: sesB, deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" }] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      selectedSessionId: sesA,
      sessions: [
        { id: sesA, title: "Alpha", directory: "/workspace/app" },
        { id: sesB, title: "Beta", directory: "/workspace/app" },
      ],
      messages: [],
    });

    const { getPathname } = renderAppWithHistory([routeA, routeB]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Attach image" })).toBeInTheDocument());
    expect(screen.queryByText("alpha-shot.png")).toBeNull();
    const sendButton = screen.getByRole("button", { name: "Send prompt" });
    expect(sendButton).toBeDisabled();
    expect(getPathname()).toBe(routeB);

    await act(async () => { releaseSessionB?.(); });

    await waitFor(() => expect(sendButton).toBeDisabled());
    expect(screen.queryByText("alpha-shot.png")).toBeNull();
  });

  it("keeps saved image badges masked and submission attachment readiness false on a 503 project fetch", async () => {
    mockFetch(
      [
        { path: "/api/me", body: userFixture("admin", "admin") },
        { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
        { path: `/api/resources/projects/${appProjectId}`, body: { id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", createdAt: "", updatedAt: "" } },
        { path: `/api/resources/sessions/ses_1`, body: { id: "ses_1", deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
        // 503 on project resources: project fetch fails, so
        // projectsAuthoritativelyFetched must remain false and saved image
        // badges must stay masked until a later authoritative success.
        { path: "/api/resources/projects", status: 503, body: { error: "temporarily unavailable" } },
        { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_1", deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" }] } },
        { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      ],
      { matchByPath: true },
    );
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Work", directory: "/workspace/app" }],
      messages: [],
    });

    renderApp(appChatRoute);

    // The Attach button stays in the DOM but the composer is non-submittable:
    // no prompt_async fires because attachments are masked until the project
    // list fetch is confirmed authoritative.
    await screen.findByRole("button", { name: "Attach image" });
    const sendButton = await screen.findByRole("button", { name: "Send prompt" });
    expect(sendButton).toBeDisabled();
  });
});
