import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
import { resetStore } from "./App.testUtils";
import { useWebStore } from "./store";

const onlineDevice = {
  id: "dev_1",
  name: "Mac",
  ownerUserId: "user",
  accessRole: "owner" as const,
  revoked: false,
  online: true,
  createdAt: "",
};

const offlineDevice = { ...onlineDevice, online: false };

const { getCachedSessionMessages } = vi.hoisted(() => ({
  getCachedSessionMessages: vi.fn(),
}));
vi.mock("./messageCacheDb", () => ({
  getCachedSessionMessages,
  PERSISTED_SESSION_MESSAGE_LIMIT: 500,
}));

const project = {
  id: "project",
  deviceId: "dev_1",
  ownerUserId: "user",
  directory: "/app",
  title: "App",
  createdAt: "",
  updatedAt: "",
};
const session = {
  id: "session",
  deviceId: "dev_1",
  projectId: "project",
  ownerUserId: "user",
  directory: "/app",
  title: "Work",
  seenAt: "",
  parentState: "root" as const,
  lastActivityTime: Date.now(),
};
const message = (text: string) => ({
  info: { id: text, role: "assistant", time: Date.now() },
  parts: [{ type: "text", text }],
});
const renderPanel = (
  eventState: "offline" | "connecting" | "live" | "reconnecting" = "live",
) =>
  render(
    <MantineProvider>
      <MemoryRouter>
        <RecentDeviceSessionsPanel
          deviceId="dev_1"
          sessionResources={[session]}
          projectResources={[project]}
          eventState={eventState}
        />
      </MemoryRouter>
    </MantineProvider>,
  );

function LocationDetails() {
  const location = useLocation();
  return (
    <output>
      {location.pathname}|{location.state?.returnTo}|{location.state?.recentReturnTo}
    </output>
  );
}

const knownMainSessions = { "dev_1:/app": ["session"] };

function seedLiveOnline(overrides: Record<string, unknown> = {}) {
  useWebStore.setState({
    devices: [onlineDevice],
    devicesLoaded: true,
    mainSessionIDsByProjectKey: knownMainSessions,
    ...overrides,
  });
  getCachedSessionMessages.mockResolvedValue([]);
}

function seedOfflineMain(overrides: Record<string, unknown> = {}) {
  useWebStore.setState({
    devices: [offlineDevice],
    devicesLoaded: true,
    mainSessionIDsByProjectKey: knownMainSessions,
    ...overrides,
  });
  getCachedSessionMessages.mockResolvedValue([]);
}

describe("RecentDeviceSessionsPanel", () => {
    it("prefers the later assistant message when timestamps tie", async () => {
        const time = Date.now();
        getCachedSessionMessages.mockResolvedValue([]);
        useWebStore.setState({ messagesBySessionKey: { "dev_1:session": [
            { info: { id: "user", role: "user", time }, parts: [{ type: "text", text: "Earlier question" }] },
            { info: { id: "assistant", role: "assistant", time }, parts: [{ type: "text", text: "Final assistant preview" }] },
        ] } });
        renderPanel();
        expect(await screen.findByText("Final assistant preview")).toBeInTheDocument();
        expect(screen.queryByText("Earlier question")).not.toBeInTheDocument();
    });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetStore();
  });

  it("falls back to IndexedDB and prefers runtime messages", async () => {
    getCachedSessionMessages.mockResolvedValue([message("cached")]);
    renderPanel();
    expect(await screen.findByText("cached")).toBeInTheDocument();
    useWebStore.setState({
      messagesBySessionKey: { "dev_1:session": [message("runtime")] },
    });
    expect(await screen.findByText("runtime")).toBeInTheDocument();
    expect(getCachedSessionMessages).toHaveBeenCalledWith("dev_1:session");
  });

  it("falls back after the runtime key is deleted without fetching messages", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    getCachedSessionMessages.mockResolvedValue([message("cached")]);
    renderPanel();
    await screen.findByText("cached");
    useWebStore.setState({
      messagesBySessionKey: { "dev_1:session": [message("runtime")] },
    });
    await screen.findByText("runtime");
    useWebStore.setState({ messagesBySessionKey: {} });
    await waitFor(() => expect(screen.getByText("cached")).toBeInTheDocument());
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(screen.getByRole("link")).toHaveAttribute(
      "href",
      "/devices/dev_1/projects/project/sessions/session",
    );
  });

  it.each([undefined, "/", "/devices/dev_1/projects"])("navigates with the recent page and its origin %s as return state", async (origin) => {
    const user = userEvent.setup();
    getCachedSessionMessages.mockResolvedValue([message("cached")]);
    render(
      <MantineProvider>
        <MemoryRouter initialEntries={[{ pathname: "/devices/dev_1/recent", state: { returnTo: origin } }]}>
          <Routes>
            <Route
              path="/devices/dev_1/recent"
              element={
                <RecentDeviceSessionsPanel
                  deviceId="dev_1"
                  sessionResources={[session]}
                  projectResources={[project]}
                  eventState="live"
                />
              }
            />
            <Route
              path="/devices/:deviceId/projects/:projectId/sessions/:sessionId"
              element={<LocationDetails />}
            />
          </Routes>
        </MemoryRouter>
      </MantineProvider>,
    );
    await user.click(await screen.findByRole("link", { name: "Open Work" }));
    expect(
      await screen.findByText(
        `/devices/dev_1/projects/project/sessions/session|/devices/dev_1/recent|${origin || ""}`,
      ),
    ).toBeInTheDocument();
  });

  it("uses the session device in cross-device links", async () => {
    const otherDevice = { ...onlineDevice, id: "dev_2", name: "Other" };
    const otherProject = { ...project, id: "project-2", deviceId: "dev_2", directory: "/other" };
    const otherSession = { ...session, id: "session-2", deviceId: "dev_2", projectId: "project-2", directory: "/other" };
    useWebStore.setState({ devices: [onlineDevice, otherDevice], devicesLoaded: true });
    getCachedSessionMessages.mockResolvedValue([]);
    render(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            allDevices
            deviceId="dev_1"
            sessionResources={[otherSession]}
            projectResources={[otherProject]}
            eventState="live"
          />
        </MemoryRouter>
      </MantineProvider>,
    );

    expect(await screen.findByRole("link", { name: "Open Work" })).toHaveAttribute(
      "href",
      "/devices/dev_2/projects/project-2/sessions/session-2",
    );
  });

  it("shows account-synced Pi status for another online device", async () => {
    const otherDevice = { ...onlineDevice, id: "dev_2", name: "Other" };
    const otherProject = { ...project, id: "project-2", deviceId: "dev_2", directory: "pi-project:project-2" };
    const otherSession = { ...session, id: "pis_session-2", deviceId: "dev_2", projectId: "project-2", directory: "pi-project:project-2" };
    useWebStore.setState({
      devices: [offlineDevice, otherDevice],
      devicesLoaded: true,
      sessionRuntimeStatusByProjectKey: { "dev_2:pi-project:project-2": { "pis_session-2": "busy" } },
    });
    getCachedSessionMessages.mockResolvedValue([]);
    render(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            allDevices
            deviceId="dev_1"
            sessionResources={[otherSession]}
            projectResources={[otherProject]}
            eventState="offline"
          />
        </MemoryRouter>
      </MantineProvider>,
    );

    expect(await screen.findByText("Busy")).toBeInTheDocument();
  });

  it("uses a recent cached message when metadata is outside the activity window", async () => {
    const oldSession = {
      ...session,
      lastActivityTime: Date.now() - 31 * 24 * 60 * 60 * 1000,
    };
    getCachedSessionMessages.mockResolvedValue([message("cached recent")]);
    render(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            deviceId="dev_1"
            sessionResources={[oldSession]}
            projectResources={[project]}
            eventState="live"
          />
        </MemoryRouter>
      </MantineProvider>,
    );
    expect(await screen.findByText("cached recent")).toBeInTheDocument();
  });

  it("does not fall back when runtime explicitly has an empty message list", async () => {
    getCachedSessionMessages.mockResolvedValue([message("cached")]);
    useWebStore.setState({ messagesBySessionKey: { "dev_1:session": [] } });
    renderPanel();
    expect(await screen.findByText("No recent message")).toBeInTheDocument();
    expect(screen.queryByText("cached")).not.toBeInTheDocument();
  });

  it("does not read or show revoked runtime sessions sharing an authorized project", async () => {
    getCachedSessionMessages.mockResolvedValue([message("revoked cached")]);
    useWebStore.setState({
      sessionsByProjectKey: {
        "dev_1:/app": [{ ...session, id: "revoked", title: "Revoked" }],
      },
    });
    renderPanel();
    await waitFor(() => expect(screen.queryByText("Revoked")).not.toBeInTheDocument());
    expect(getCachedSessionMessages).toHaveBeenCalledWith("dev_1:session");
    expect(getCachedSessionMessages).not.toHaveBeenCalledWith("dev_1:revoked");
  });

  it("reorders cards when observed activity changes", async () => {
    const second = { ...session, id: "second", title: "Second", lastActivityTime: session.lastActivityTime - 1_000 };
    getCachedSessionMessages.mockResolvedValue([]);
    render(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            deviceId="dev_1"
            sessionResources={[session, second]}
            projectResources={[project]}
            eventState="live"
          />
        </MemoryRouter>
      </MantineProvider>,
    );
    const links = () => screen.getAllByRole("link").map((link) => link.textContent);
    expect(links()[0]).toContain("Work");
    useWebStore.getState().markObservedSessionActivity("dev_1", "second", Date.now() + 1_000);
    await waitFor(() => expect(links()[0]).toContain("Second"));
  });

  it("renders Busy for an online device whose known main session is busy", async () => {
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "busy" } },
    });
    renderPanel();
    expect(await screen.findByText("Busy")).toBeInTheDocument();
    expect(screen.getByLabelText("Session is busy")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Work" })).toHaveAttribute(
      "href",
      "/devices/dev_1/projects/project/sessions/session",
    );
  });

  it("switches the badge live from Busy to Idle when runtime becomes idle", async () => {
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "busy" } },
    });
    renderPanel();
    await screen.findByText("Busy");
    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/app", "session", "idle");
    await waitFor(() => expect(screen.getByText("Idle")).toBeInTheDocument());
    expect(screen.queryByText("Busy")).not.toBeInTheDocument();
  });

  it("renders Idle only when explicit idle is present in runtime status", async () => {
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "idle" } },
    });
    renderPanel();
    expect(await screen.findByText("Idle")).toBeInTheDocument();
    expect(screen.getByLabelText("Session is idle")).toBeInTheDocument();
  });

  it("does not render Idle when runtime status is absent (enrichment failure)", async () => {
    seedLiveOnline();
    renderPanel();
    await screen.findByRole("link", { name: "Open Work" });
    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
    expect(screen.queryByText("Busy")).not.toBeInTheDocument();
  });

  it("renders no Idle badge for a known main session while device is not live", async () => {
    seedLiveOnline();
    renderPanel("reconnecting");
    await screen.findByRole("link", { name: "Open Work" });
    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
  });

  it("hides a previously shown stale Busy badge when eventState transitions to reconnecting", async () => {
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "busy" } },
    });
    const { rerender } = renderPanel("live");
    await screen.findByText("Busy");
    rerender(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            deviceId="dev_1"
            sessionResources={[session]}
            projectResources={[project]}
            eventState="reconnecting"
          />
        </MemoryRouter>
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.queryByText("Busy")).not.toBeInTheDocument());
    expect(screen.getByRole("link", { name: "Open Work" })).toBeInTheDocument();
  });

  it("keeps pending attention visible while reconnecting even when runtime status is repopulated", async () => {
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "busy" } },
      pendingPermissions: [
        {
          id: "perm_1",
          deviceId: "dev_1",
          projectPath: "/app",
          sessionID: "session",
          title: "Approve",
          createdAt: 0,
        },
      ],
    });
    const { rerender } = renderPanel("live");
    await screen.findByText("Needs input");
    rerender(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            deviceId="dev_1"
            sessionResources={[session]}
            projectResources={[project]}
            eventState="reconnecting"
          />
        </MemoryRouter>
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.queryByText("Busy")).not.toBeInTheDocument());
    expect(screen.getByText("Needs input")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Work" })).toBeInTheDocument();
  });

  it("keeps pending attention visible while offline", async () => {
    seedOfflineMain({
      pendingPermissions: [
        {
          id: "perm_1",
          deviceId: "dev_1",
          projectPath: "/app",
          sessionID: "session",
          title: "Approve",
          createdAt: 0,
        },
      ],
    });
    renderPanel("offline");
    expect(await screen.findByText("Needs input")).toBeInTheDocument();
    expect(screen.queryByText("Busy")).not.toBeInTheDocument();
    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
  });

  it("renders Busy even when mainSessionIDs snapshot is missing", async () => {
    seedLiveOnline({
      mainSessionIDsByProjectKey: {},
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "busy" } },
    });
    renderPanel();
    expect(await screen.findByText("Busy")).toBeInTheDocument();
  });

  it("renders Needs input for a pending question even when no runtime status is stored", async () => {
    seedLiveOnline({
      pendingQuestions: [
        {
          id: "q_1",
          deviceId: "dev_1",
          projectPath: "/app",
          sessionID: "session",
          questions: [{ question: "Continue?", header: "Continue?", options: [] }],
          createdAt: Date.now(),
        },
      ],
    });
    renderPanel();
    expect(await screen.findByText("Needs input")).toBeInTheDocument();
    expect(screen.getByLabelText("1 input needed")).toBeInTheDocument();
  });

  it("renders Needs input even when mainSessionIDs snapshot is missing", async () => {
    seedLiveOnline({
      mainSessionIDsByProjectKey: {},
      pendingPermissions: [
        {
          id: "p_1",
          deviceId: "dev_1",
          projectPath: "/app",
          sessionID: "session",
          title: "Bash",
          createdAt: Date.now(),
        },
      ],
    });
    renderPanel();
    expect(await screen.findByText("Needs input")).toBeInTheDocument();
  });

  it("ignores pending entries that share the session ID on a different device", async () => {
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "idle" } },
      pendingPermissions: [
        {
          id: "p_other",
          deviceId: "dev_other",
          projectPath: "/elsewhere",
          sessionID: "session",
          title: "Bash",
          createdAt: Date.now(),
        },
      ],
      pendingQuestions: [
        {
          id: "q_other",
          deviceId: "dev_other",
          projectPath: "/elsewhere",
          sessionID: "session",
          questions: [{ question: "Continue?", header: "Continue?", options: [] }],
          createdAt: Date.now(),
        },
      ],
    });
    renderPanel();
    await screen.findByText("Idle");
    expect(screen.queryByText("Needs input")).not.toBeInTheDocument();
  });

  it("hides stale Busy and Idle badges when the device is offline", async () => {
    seedOfflineMain({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "busy" } },
    });
    renderPanel();
    await screen.findByRole("link", { name: "Open Work" });
    expect(screen.queryByText("Busy")).not.toBeInTheDocument();
    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/app", "session", "idle");
    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
  });

  it("preserves existing card title and preview when status is shown", async () => {
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "retry" } },
    });
    getCachedSessionMessages.mockResolvedValue([message("cached preview")]);
    renderPanel();
    expect(await screen.findByText("App / Work")).toBeInTheDocument();
    expect(await screen.findByText("Retry")).toBeInTheDocument();
    expect(await screen.findByText("cached preview")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open Work" }),
    ).toBeInTheDocument();
  });

  it("renders Busy and Idle badges for a non-Git workspace card without mainSessionIDs", async () => {
    const manualProject = {
      ...project,
      id: "manual_proj",
      directory: "/manual/ws",
      title: "Manual",
    };
    const manualSession = {
      ...session,
      id: "manual_ses",
      projectId: "manual_proj",
      directory: "/manual/ws",
      title: "Manual Work",
    };
    seedLiveOnline({
      mainSessionIDsByProjectKey: {},
      sessionsByProjectKey: { "dev_1:/manual/ws": [{ ...manualSession, parentState: "root" as const }] },
    });
    getCachedSessionMessages.mockResolvedValue([]);
    render(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            deviceId="dev_1"
            sessionResources={[manualSession]}
            projectResources={[manualProject]}
            eventState="live"
          />
        </MemoryRouter>
      </MantineProvider>,
    );
    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/manual/ws", "manual_ses", "busy");
    expect(await screen.findByText("Busy")).toBeInTheDocument();
    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/manual/ws", "manual_ses", "idle");
    await waitFor(() => expect(screen.getByText("Idle")).toBeInTheDocument());
    expect(screen.queryByText("Busy")).not.toBeInTheDocument();
  });

  it("does not bleed pending count across workspaces sharing the same session ID", async () => {
    const otherProject = {
      ...project,
      id: "other_proj",
      directory: "/other/ws",
      title: "Other",
    };
    seedLiveOnline({
      sessionRuntimeStatusByProjectKey: { "dev_1:/app": { session: "idle" } },
      pendingPermissions: [
        {
          id: "p_other_ws",
          deviceId: "dev_1",
          projectPath: "/other/ws",
          sessionID: "session",
          title: "Bash",
          createdAt: Date.now(),
        },
      ],
    });
    render(
      <MantineProvider>
        <MemoryRouter>
          <RecentDeviceSessionsPanel
            deviceId="dev_1"
            sessionResources={[session]}
            projectResources={[project, otherProject]}
            eventState="live"
          />
        </MemoryRouter>
      </MantineProvider>,
    );
    expect(await screen.findByText("Idle")).toBeInTheDocument();
    expect(screen.queryByText("Needs input")).not.toBeInTheDocument();
  });
});
