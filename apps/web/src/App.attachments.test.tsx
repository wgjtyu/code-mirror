import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

const appProjectId = "projmeta_dev_1_workspaceapp";
const appChatRoute = `/devices/dev_1/projects/${appProjectId}/sessions/ses_1`;

function appRouteMocks() {
  return [
    { path: `/api/resources/projects/${appProjectId}`, body: { id: appProjectId, deviceId: "dev_1", ownerUserId: "usr_admin", directory: "/workspace/app", createdAt: "", updatedAt: "" } },
    { path: "/api/resources/sessions/ses_1", body: { id: "ses_1", deviceId: "dev_1", projectId: appProjectId, ownerUserId: "usr_admin", directory: "/workspace/app", seenAt: "" } },
  ];
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App attachments", () => {
  it("renders image file parts through the attachment preview endpoint", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Work", directory: "/workspace/app" }],
      messages: [{ info: { id: "msg_1", role: "user" }, parts: [{ id: "prt_1", type: "file", sessionID: "ses_1", messageID: "msg_1", mime: "image/png", filename: "shot.png", url: "file:///tmp/shot.png" }] }],
    });

    renderApp();

    const image = await screen.findByRole("img", { name: "shot.png" });
    expect(image).toHaveAttribute("src", expect.stringContaining("/api/devices/dev_1/attachments/preview"));
    expect(image).toHaveAttribute("src", expect.stringContaining("sessionId=ses_1"));
  });

  it("renders data image file parts without the attachment preview endpoint", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Work", directory: "/workspace/app" }],
      messages: [{ info: { id: "msg_1", role: "user" }, parts: [{ id: "prt_1", type: "file", sessionID: "ses_1", messageID: "msg_1", mime: "image/jpeg", filename: "shot.jpg", url: "data:image/jpeg;base64,abc123" }] }],
    });

    renderApp();

    const image = await screen.findByRole("img", { name: "shot.jpg" });
    expect(image).toHaveAttribute("src", "data:image/jpeg;base64,abc123");
    expect(image).not.toHaveAttribute("src", expect.stringContaining("/attachments/preview"));
  });

  it("uploads image attachments before sending prompt", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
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

    await screen.findByRole("button", { name: "Attach image" });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).toBeTruthy();
    await userEvent.upload(input!, new File(["png-data"], "shot.png", { type: "image/png" }));
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText("Ask opencode to work in the selected project..."), "Describe this{Shift>}{Enter}{/Shift}");

    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/devices/dev_1/attachments"))).toBe(true));
    const promptCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/session/ses_1/prompt_async"));
    expect(promptCall).toBeDefined();
    expect(JSON.parse(String(promptCall?.[1]?.body))).toMatchObject({
      body: {
        parts: [
          { type: "text", text: "Describe this" },
          { type: "file", mime: "image/png", filename: "shot.png", url: "file:///tmp/shot.png" },
        ],
      },
    });
  });

  it("sends the selected model with prompts", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
      ...appRouteMocks(),
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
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

    await userEvent.type(await screen.findByPlaceholderText("Ask opencode to work in the selected project..."), "Use selected model{Shift>}{Enter}{/Shift}");

    const promptCall = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes("/session/ses_1/prompt_async"));
      expect(call).toBeDefined();
      return call;
    });
    expect(JSON.parse(String(promptCall?.[1]?.body))).toMatchObject({
      body: {
        model: { providerID: "provider_b", modelID: "model_b" },
        parts: [{ type: "text", text: "Use selected model" }],
      },
    });
  });
});
