import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App attachments", () => {
  it("uploads image attachments before sending prompt", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", accessRole: "owner", revoked: false, online: true, createdAt: "" }] } },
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

    renderApp();

    await screen.findByRole("button", { name: "Image" });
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
});
