import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { mockFetch, renderAppWithHistory, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("InboxInteractionPage direct routes", () => {
  it("loads a cold Pi approval using the session query", async () => {
    resetStore();
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", backendKind: "pi", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "proj_pi", deviceId: "dev_1", ownerUserId: "usr_test", directory: "pi-project:pip_1", title: "Pi project", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "pis_1", deviceId: "dev_1", projectId: "proj_pi", ownerUserId: "usr_test", directory: "pi-project:pip_1", seenAt: "" }] } },
      { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "approval.list", body: { approvals: [{ id: "pia_cold", sessionId: "pis_1", tool: "write", path: "/private/file.ts", createdAt: "2026-08-21T09:00:00Z", expiresAt: "2026-08-21T09:05:00Z" }], cursor: { epoch: "abcdefghijklmnop", sequence: 1 } } },
    ], { matchByPath: true });

    renderAppWithHistory(["/inbox/dev_1/pi-approval/pia_cold?sessionId=pis_1"]);

    await waitFor(() => expect(fetchMock.mock.calls.map(([input, init]) => ({ path: new URL(String(input), "http://localhost").pathname, operation: JSON.parse(String(init?.body || "{}")).operation }))).toContainEqual({ path: "/api/devices/dev_1/coding-agent", operation: "approval.list" }));
    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals.map((approval) => approval.id)).toEqual(["pia_cold"]));
    await waitFor(() => expect(screen.getByText("Pi requests tool approval")).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.getByText("write")).toBeInTheDocument();
    expect(screen.getByText("/private/file.ts")).toBeInTheDocument();
  });

  it("loads a cold permission using the project query", async () => {
    resetStore();
    useWebStore.setState({ selectedDeviceId: "dev_1", projectPath: "/workspace/app", activeProjectPath: "/workspace/app" });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "p_cold", sessionID: "s1", title: "Cold request" }] } },
    ], { matchByPath: true });
    renderAppWithHistory(["/inbox/dev_1/permission/p_cold?projectPath=%2Fworkspace%2Fapp"]);
    await waitFor(() => expect(screen.getByText("Cold request")).toBeInTheDocument(), { timeout: 3000 });
  });

  it("shows confirmed stale state when no project context is available", async () => {
    resetStore();
    useWebStore.setState({ selectedDeviceId: "dev_1" });
    mockFetch([{ path: "/api/me", body: user("alice", "member") }, { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } }], { matchByPath: true });
    renderAppWithHistory(["/inbox/dev_1/permission/missing"]);
    await waitFor(() => expect(screen.getByTestId("inbox-interaction-stale")).toBeInTheDocument());
  });

  it("responds to permission via digit shortcut on the direct page route", async () => {
    resetStore();
    useWebStore.setState({ selectedDeviceId: "dev_1", projectPath: "/workspace/app", activeProjectPath: "/workspace/app" });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "p_cold", sessionID: "s1", title: "Cold request" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "p_cold", sessionID: "s1", title: "Cold request" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/s1/permissions/p_cold", body: { ok: true, status: 200, body: true } },
    ], { matchByPath: true });
    const { getPathname } = renderAppWithHistory(["/inbox/dev_1/permission/p_cold?projectPath=%2Fworkspace%2Fapp"]);
    await waitFor(() => expect(screen.getByText("Cold request")).toBeInTheDocument(), { timeout: 3000 });

    fireEvent.keyDown(window, { key: "3" });
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(window, { key: "2" });

    await waitFor(() => {
      const responseCalls = fetchMock.mock.calls.filter((call: any[]) => {
        const init = call[1];
        if (!init?.body) return false;
        const body = JSON.parse(String(init.body));
        return body.path === "/session/s1/permissions/p_cold";
      });
      expect(responseCalls).toHaveLength(1);
      const call = responseCalls[0]!;
      const body = JSON.parse(String(call[1]?.body));
      expect(body.body.response).toBe("reject");
    });
    await waitFor(() => expect(getPathname()).toBe("/inbox"));
  });

  it("cold direct permission route mocks /session/s1, renders its title, and does not display raw s1 as a separate value", async () => {
    resetStore();
    useWebStore.setState({ selectedDeviceId: "dev_1", projectPath: "/workspace/app", activeProjectPath: "/workspace/app" });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "proj_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/workspace/app", opencodeProjectId: "opencode_proj_app", title: "app", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "s1", deviceId: "dev_1", projectId: "proj_app", ownerUserId: "usr_test", directory: "/workspace/app", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "p_cold", sessionID: "s1", title: "Cold request" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/s1", body: { ok: true, status: 200, body: { id: "s1", title: "Direct session title", directory: "/workspace/app" } } },
    ], { matchByPath: true });
    renderAppWithHistory(["/inbox/dev_1/permission/p_cold?projectPath=%2Fworkspace%2Fapp"]);

    await waitFor(() => expect(screen.getByText("Direct session title")).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.queryByText("ID")).not.toBeInTheDocument();
    expect(screen.queryByText("s1")).not.toBeInTheDocument();
  });

  it("cold direct question route mocks /session/s1, renders its title, and does not display raw s1 as a separate value", async () => {
    resetStore();
    useWebStore.setState({ selectedDeviceId: "dev_1", projectPath: "/workspace/app", activeProjectPath: "/workspace/app" });
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [{ id: "proj_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/workspace/app", opencodeProjectId: "opencode_proj_app", title: "app", createdAt: "", updatedAt: "" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "s1", deviceId: "dev_1", projectId: "proj_app", ownerUserId: "usr_test", directory: "/workspace/app", seenAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_cold", sessionID: "s1", questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }] }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/s1", body: { ok: true, status: 200, body: { id: "s1", title: "Question session title", directory: "/workspace/app" } } },
    ], { matchByPath: true });
    renderAppWithHistory(["/inbox/dev_1/question/q_cold?projectPath=%2Fworkspace%2Fapp"]);

    await waitFor(() => expect(screen.getByText("Question session title")).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.queryByText("ID")).not.toBeInTheDocument();
    expect(screen.queryByText("s1")).not.toBeInTheDocument();
    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/s1");
    expect(sessionCalls).toHaveLength(1);
  });
});
