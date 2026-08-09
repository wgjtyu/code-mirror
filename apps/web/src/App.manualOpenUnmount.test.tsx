import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { notifications } from "@mantine/notifications";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  notifications.clean();
  localStorage.clear();
  resetStore();
});

it("aborts a pending manual Open on unmount without late errors", async () => {
  let releaseCurrent: (() => void) | undefined;
  const device = { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" };
  const fetchMock = mockFetch([
    { path: "/api/me", body: user("alice", "member") },
    { path: "/api/devices", body: { devices: [device] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
    { path: "/api/resources/projects", body: { projects: [] } },
    { path: "/api/resources/sessions", body: { sessions: [] } },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", delay: new Promise<void>((resolve) => { releaseCurrent = resolve; }), body: { ok: true, status: 200, body: { id: "proj_late", worktree: "/workspace/late", vcs: "git" } } },
  ], { matchByPath: true });
  const showNotification = vi.spyOn(notifications, "show");
  const { unmount } = renderApp("/devices/dev_1/projects");

  await userEvent.type(await screen.findByLabelText("Project path"), "/workspace/late");
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(currentProjectRequests(fetchMock)).toHaveLength(1));
  const signal = currentProjectRequests(fetchMock)[0]?.[1]?.signal as AbortSignal;
  unmount();

  expect(signal.aborted).toBe(true);
  await act(async () => { releaseCurrent?.(); });
  expect(showNotification).not.toHaveBeenCalled();
});

function currentProjectRequests(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.filter(([, init]) => {
    try {
      return JSON.parse(String(init?.body || "{}")).path === "/project/current";
    } catch {
      return false;
    }
  });
}

it("preserves prior project resources when resource list response contains malformed entries", async () => {
  const device = { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" };
  const otherDevice = { ...device, id: "dev_2", name: "Other" };
  const fetchMock = mockFetch([
    { path: "/api/me", body: user("alice", "member") },
    { path: "/api/devices", body: { devices: [device, otherDevice] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
    { path: "/api/resources/projects", body: { projects: [] } },
    { path: "/api/resources/sessions", body: { sessions: [] } },
    { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
    { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project/current", body: { ok: true, status: 200, body: { id: "proj_new", worktree: "/workspace/new", vcs: "git" } } },
    { path: "/api/resources/projects", body: { projects: [null] }, raw: true },
  ], { matchByPath: true });
  const { getPathname } = renderApp("/devices/dev_1/projects");

  const initialCalls = fetchMock.mock.calls.length;
  const openButton = await screen.findByRole("button", { name: "Open" });
  await userEvent.type(await screen.findByLabelText("Project path"), "/workspace/new");
  await userEvent.click(openButton);

  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(initialCalls + 2));
  expect(getPathname()).toBe("/devices/dev_1/projects");
});
