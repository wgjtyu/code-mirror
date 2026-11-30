import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { notifications } from "@mantine/notifications";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";

const device = {
  id: "dev_1",
  name: "Mac",
  revoked: false,
  online: true,
  createdAt: "",
};
const piProjectId = "pi_proj_1";
const piProjectResource = {
  id: piProjectId,
  deviceId: "dev_1",
  ownerUserId: "usr_alice",
  directory: `pi-project:${piProjectId}`,
  title: "Pi project",
  createdAt: "",
  updatedAt: "",
};
const piSessionId = "native_1";
const piSessionResource = {
  id: piSessionId,
  deviceId: "dev_1",
  projectId: piProjectId,
  ownerUserId: "usr_alice",
  directory: `pi-project:${piProjectId}`,
  title: "Pi session",
  seenAt: "",
  accessRole: "owner",
};
const piProject = {
  id: piProjectId,
  deviceId: "dev_1",
  title: "Pi project",
};
const piSession = {
  id: piSessionId,
  deviceId: "dev_1",
  projectId: piProjectId,
  title: "Pi session",
  messageCount: 0,
  persisted: true,
  active: false,
};

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  notifications.clean();
  localStorage.clear();
  resetStore();
});

it.each([
    ["project list", ""],
    ["chat link", `/${piSessionId}`],
])("loads the active catalog once from a %s while project resources are pending", async (_entry, suffix) => {
    let releaseProjectResources!: () => void;
    const pendingProjectResources = new Promise<void>((resolve) => {
        releaseProjectResources = resolve;
    });
    const catalogPath = `/api/resources/projects/${piProjectId}/sessions`;
    const fetchMock = mockFetch([
        { path: "/api/me", body: user("alice", "member") },
        { path: "/api/devices", body: { devices: [device] } },
        { path: "/api/resources/projects", delay: pendingProjectResources, body: { projects: [piProjectResource] } },
        { path: "/api/resources/sessions", body: { sessions: [piSessionResource] } },
        { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [piProject] } },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "session.get", body: { session: piSession } },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "chat.history", body: { messages: [] } },
        {
            path: "/api/devices/dev_1/coding-agent",
            codingAgentOperation: "session.list",
            body: { sessions: [piSession, { ...piSession, id: "native_archived", title: "Archived Pi session" }] },
        },
        {
            path: catalogPath,
            section: "active",
            body: {
                items: [
                    { ...piSession, directory: piProjectResource.directory, preferenceState: "normal" },
                    {
                        ...piSession,
                        id: "native_second",
                        title: "Second active Pi session",
                        directory: piProjectResource.directory,
                        preferenceState: "normal",
                    },
                ],
                archivedCount: 1,
                preferenceRevision: "1",
                catalogRevision: "rev",
                truncated: false,
            },
        },
    ], { matchByPath: true });

    try {
        renderApp(`/devices/dev_1/projects/${piProjectId}/sessions${suffix}`);

        expect(await screen.findByText("Second active Pi session")).toBeInTheDocument();
        expect(screen.queryByText("Archived Pi session")).not.toBeInTheDocument();
        expect(await screen.findByRole("button", { name: "Archived sessions (1)" })).toBeInTheDocument();
        const activeCatalogCalls = fetchMock.mock.calls.filter(([input]) => {
            const url = new URL(String(input), "http://localhost");
            return url.pathname === catalogPath && url.searchParams.get("section") === "active";
        });
        expect(activeCatalogCalls).toHaveLength(1);
        expect(fetchMock.mock.calls.some(([, init]) =>
            String(init?.body ?? "").includes('"operation":"session.list"'),
        )).toBe(false);
    } finally {
        releaseProjectResources();
    }
});

describe("Pi session deletion", () => {
  it("opens the shared delete menu and issues the resource DELETE", async () => {
    const fetchMock = mockFetch(
      [
        { path: "/api/me", body: user("alice", "member") },
        { path: "/api/devices", body: { devices: [device] } },
        {
          path: "/api/resources/projects",
          body: { projects: [piProjectResource] },
        },
        {
          path: `/api/resources/projects/${piProjectId}`,
          body: piProjectResource,
        },
        {
          path: "/api/resources/sessions",
          body: { sessions: [piSessionResource] },
        },
        {
          path: `/api/resources/sessions/${piSessionId}`,
          body: piSessionResource,
        },
        { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
        {
          path: `/api/resources/projects/${piProjectId}/sessions`,
          body: {
            items: [{ ...piSession, directory: `pi-project:${piProjectId}` }],
            archivedCount: 0,
            preferenceRevision: 1,
            catalogRevision: "rev",
            truncated: false,
          },
        },
        {
          path: "/api/devices/dev_1/coding-agent",
          codingAgentOperation: "project.list",
          body: { projects: [piProject] },
        },
        {
          path: "/api/devices/dev_1/coding-agent",
          codingAgentOperation: "session.list",
          body: { sessions: [piSession] },
        },
      ],
      { matchByPath: true },
    );
    renderApp(`/devices/dev_1/projects/${piProjectId}/sessions`);

    expect(await screen.findByText("Pi session")).toBeInTheDocument();
    await userEvent.click(
      await screen.findByRole("button", { name: "Session menu for Pi session" }),
    );
    const menuItems = await waitFor(() => {
      const items = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      );
      expect(items.length).toBeGreaterThan(0);
      return items;
    });
    // 菜单只展示动作名，会话名留在 aria-label 中。
    const archiveItem = menuItems.find(
      (item) => item.textContent === "Archive",
    );
    const deleteItem = menuItems.find((item) => item.textContent === "Delete");
    expect(archiveItem).toHaveAttribute(
      "aria-label",
      "Archive session Pi session",
    );
    expect(deleteItem).toHaveAttribute(
      "aria-label",
      "Delete session Pi session",
    );

    await userEvent.click(deleteItem!);
    await userEvent.click(
      await screen.findByRole("button", { name: "Delete session" }),
    );
    await waitFor(() => {
      const deleteCalls = fetchMock.mock.calls.filter(
        ([input, init]) =>
          new URL(String(input), window.location.origin).pathname ===
            `/api/resources/sessions/${piSessionId}` &&
          init?.method === "DELETE",
      );
      expect(deleteCalls).toHaveLength(1);
    });
  });
});
