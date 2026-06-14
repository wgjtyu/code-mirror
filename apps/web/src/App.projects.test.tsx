import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App project interactions", () => {
  it("shows recent opencode projects and fills project path", async () => {
    let resolveMessages: (() => void) | undefined;
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/Users/alice/work/code-mirror", vcs: "git", time: { created: 1 } }] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Project session" }] } },
      { path: "/api/devices/dev_1/opencode", delay: new Promise<void>((resolve) => { resolveMessages = resolve; }), body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "part_1", type: "text", text: "Loaded first session" }] }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: {} } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });

    renderApp();

    expect(await screen.findByText("code-mirror")).toBeInTheDocument();
    await userEvent.click(screen.getByText("code-mirror"));
    expect(screen.getByLabelText("Project path")).toHaveValue("/Users/alice/work/code-mirror");
    expect(await screen.findAllByText("Project session")).not.toHaveLength(0);
    expect(await screen.findByText("Loading messages...")).toBeInTheDocument();
    resolveMessages?.();
    expect(await screen.findByText("Loaded first session")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Loading messages...")).not.toBeInTheDocument());
    const sessionListCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes('"path":"/session"'));
    expect(JSON.parse(String(sessionListCall?.[1]?.body))).toMatchObject({
      path: "/session",
      query: "directory=%2FUsers%2Falice%2Fwork%2Fcode-mirror",
      projectPath: "/Users/alice/work/code-mirror",
    });
    const messageCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes('"path":"/session/ses_1/message"'));
    expect(JSON.parse(String(messageCall?.[1]?.body))).toMatchObject({
      path: "/session/ses_1/message",
      query: "cmTail=50",
      projectPath: "/Users/alice/work/code-mirror",
    });
  });
});
