import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchRelayConnected, mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

async function renderParentSession() {
  renderApp("/devices/dev_1/projects");
  await userEvent.click(await screen.findByText("app"));
  await userEvent.click((await screen.findAllByRole("button", { name: /Parent session/ }))[0]);
}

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
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_parent/message", body: { ok: true, status: 200, body: [{
        info: { id: "msg_parent", role: "assistant" },
        parts: [{
          id: "part_task",
          type: "tool",
          tool: "task",
          state: {
            status: "running",
            input: { description: "Deploy iOS", subagent_type: "device-deployer" },
            metadata: { sessionId: "ses_child", parentSessionId: "ses_parent" },
          },
        }],
      }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_parent/message", body: { ok: true, status: 200, body: [{
        info: { id: "msg_parent", role: "assistant" },
        parts: [{
          id: "part_task",
          type: "tool",
          tool: "task",
          state: {
            status: "running",
            input: { description: "Deploy iOS", subagent_type: "device-deployer" },
            metadata: { sessionId: "ses_child", parentSessionId: "ses_parent" },
          },
        }],
      }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_parent/message", body: { ok: true, status: 200, body: [{
        info: { id: "msg_parent", role: "assistant" },
        parts: [{ id: "part_task", type: "tool", tool: "task", state: {
          status: "running",
          input: { description: "Deploy iOS", subagent_type: "device-deployer" },
          metadata: { sessionId: "ses_child", parentSessionId: "ses_parent" },
        } }],
      }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_child/message", body: { ok: true, status: 200, body: [{
        info: { id: "msg_child", role: "assistant" },
        parts: [{ id: "part_child", type: "text", text: "Child deployment report" }],
      }] } },
    ], { matchByPath: true });

    await renderParentSession();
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

    await renderParentSession();
    expect(await screen.findByText("Task without child")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View sub-agent messages" })).not.toBeInTheDocument();
  });

  it("waits for relay readiness before showing live status", async () => {
    const eventSources: CapturingEventSource[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(readonly url: string | URL) {
        super();
        if (String(this.url).endsWith("/opencode/events")) eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    mockFetch([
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
            status: "running",
            input: { description: "Deploy iOS", subagent_type: "device-deployer" },
            metadata: { sessionId: "ses_child", parentSessionId: "ses_parent" },
          },
        }],
      }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_child/message", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    await renderParentSession();
    await waitFor(() => expect(eventSources).toHaveLength(1));
    dispatchRelayConnected(eventSources[0]);
    await screen.findByLabelText("Live");
  });

  it("shows cached sub-agent messages immediately and still refreshes", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    let releaseChildFetch!: () => void;
    const childFetchDelay = new Promise<void>((resolve) => {
      releaseChildFetch = resolve;
    });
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
            metadata: { sessionId: "ses_child", parentSessionId: "ses_parent" },
          },
        }],
      }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_child/message", delay: childFetchDelay, body: { ok: true, status: 200, body: [{
        info: { id: "msg_fetched", role: "assistant" },
        parts: [{ id: "part_fetched", type: "text", text: "Fetched child report" }],
      }] } },
    ], { matchByPath: true });

    await renderParentSession();
    useWebStore.setState({
      messagesBySessionKey: {
        ...useWebStore.getState().messagesBySessionKey,
        "dev_1:ses_child": [{
          info: { id: "msg_cached", role: "assistant" },
          parts: [{ id: "part_cached", type: "text", text: "Cached child report" }],
        }],
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "View sub-agent messages" }));

    expect(await screen.findByText("Cached child report")).toBeInTheDocument();
    releaseChildFetch();
    expect(await screen.findByText("Fetched child report")).toBeInTheDocument();
    await waitFor(() => {
      const childCall = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}"))).find((body) => body.path === "/session/ses_child/message");
      expect(childCall).toMatchObject({ projectPath: "/workspace/app", query: "cmTail=30" });
    });
    expect(JSON.stringify(useWebStore.getState().messagesBySessionKey["dev_1:ses_child"])).toContain("Fetched child report");
  });

  it("entry card and modal expose identity, status text, accessible close, and timeline role markers", async () => {
    mockFetch([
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
            output: "done",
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

    await renderParentSession();
    const region = await screen.findByRole("region", { name: /Sub-agent task:/ });
    expect(screen.getByText("Sub-agent execution")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByText("device-deployer")).toBeInTheDocument();
    expect(region.querySelector(".sub-agent-view-btn")).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "View sub-agent messages" }));
    expect(await screen.findByText("Child deployment report")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Close sub-agent execution:/ })).toBeInTheDocument();
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Completed")).toBeInTheDocument();
    expect(dialog.querySelector(".message-card")).not.toBeNull();
    expect(dialog.querySelector(".message-role-badge")).not.toBeNull();
    expect(dialog.querySelector(".sub-agent-execution-list")).toBeNull();
    expect(dialog.querySelector(".sub-agent-message-item")).toBeNull();
    const modalViewport = dialog.querySelector(".sub-agent-modal-viewport");
    expect(modalViewport).not.toBeNull();
    expect(modalViewport?.querySelector(".message-feed")).not.toBeNull();
    expect(modalViewport?.querySelector(".sub-agent-compact-meta")).toBeNull();
    expect(modalViewport?.querySelector(".sub-agent-compact-alert")).toBeNull();
    expect(document.querySelector('[role="status"][aria-live="polite"]')).toBeInTheDocument();
  });
});
