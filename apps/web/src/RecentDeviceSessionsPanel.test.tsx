import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
import { resetStore } from "./App.testUtils";
import { useWebStore } from "./store";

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
const renderPanel = () =>
  render(
    <MantineProvider>
      <MemoryRouter>
        <RecentDeviceSessionsPanel
          deviceId="dev_1"
          sessionResources={[session]}
          projectResources={[project]}
        />
      </MemoryRouter>
    </MantineProvider>,
  );

function LocationDetails() {
  const location = useLocation();
  return (
    <output>
      {location.pathname}|{location.state?.returnTo}
    </output>
  );
}

describe("RecentDeviceSessionsPanel", () => {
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

  it("navigates with the recent page as return state", async () => {
    const user = userEvent.setup();
    getCachedSessionMessages.mockResolvedValue([message("cached")]);
    render(
      <MantineProvider>
        <MemoryRouter initialEntries={["/devices/dev_1/recent"]}>
          <Routes>
            <Route
              path="/devices/dev_1/recent"
              element={
                <RecentDeviceSessionsPanel
                  deviceId="dev_1"
                  sessionResources={[session]}
                  projectResources={[project]}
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
        "/devices/dev_1/projects/project/sessions/session|/devices/dev_1/recent",
      ),
    ).toBeInTheDocument();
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
          />
        </MemoryRouter>
      </MantineProvider>,
    );
    const links = () => screen.getAllByRole("link").map((link) => link.textContent);
    expect(links()[0]).toContain("Work");
    useWebStore.getState().markObservedSessionActivity("dev_1", "second", Date.now() + 1_000);
    await waitFor(() => expect(links()[0]).toContain("Second"));
  });
});
