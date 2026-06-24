import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App sub-agent task messages", () => {
  it("shows sub-agent task progress and opens child session messages", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/workspace/app", vcs: "git", lastActivityAt: "2026-06-24T00:00:00Z" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_parent", title: "Parent session", directory: "/workspace/app" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_parent/message", body: { ok: true, status: 200, body: [{
        info: { id: "msg_parent", role: "assistant" },
        parts: [{
          id: "part_task",
          type: "tool",
          tool: "task",
          state: {
            status: "completed",
            input: { description: "Deploy iOS", subagent_type: "device-deployer" },
            metadata: { sessionId: "ses_child", parentSessionId: "ses_parent", model: { providerID: "tinycat-openai", modelID: "mimo-v2.5-pro" } },
            output: "task_id: ses_child\n\n<task_result>done</task_result>",
          },
        }],
      }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_child/message", body: { ok: true, status: 200, body: [{
        info: { id: "msg_child", role: "assistant" },
        parts: [{ id: "part_child", type: "text", text: "Child deployment report" }],
      }] } },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("app"));
    expect(await screen.findByText("Deploy iOS")).toBeInTheDocument();
    expect(screen.getAllByText(/device-deployer/).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("button", { name: "View sub-agent messages" }));
    expect(await screen.findByText("Child deployment report")).toBeInTheDocument();
    await waitFor(() => {
      const childCall = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}"))).find((body) => body.path === "/session/ses_child/message");
      expect(childCall).toMatchObject({ projectPath: "/workspace/app", query: "cmTail=30" });
    });
  });

  it("keeps task tools without child session as normal tool output", async () => {
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/workspace/app", vcs: "git", lastActivityAt: "2026-06-24T00:00:00Z" }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_parent", title: "Parent session", directory: "/workspace/app" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_parent/message", body: { ok: true, status: 200, body: [{
        info: { id: "msg_parent", role: "assistant" },
        parts: [{ id: "part_task", type: "tool", tool: "task", state: { status: "completed", input: { description: "Task without child" }, output: "done" } }],
      }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    renderApp();

    await userEvent.click(await screen.findByText("app"));
    expect(await screen.findByText("Task without child")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View sub-agent messages" })).not.toBeInTheDocument();
  });
});
