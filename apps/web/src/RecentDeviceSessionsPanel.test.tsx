import { MantineProvider } from "@mantine/core";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
import type { SessionResource } from "./api";
import { useWebStore } from "./store";

const now = Date.now();

const devices = [
  {
    id: "dev_1",
    name: "Mac One",
    revoked: false,
    online: true,
    createdAt: "",
  },
];

const projectResources = [
  {
    id: "proj_1",
    deviceId: "dev_1",
    ownerUserId: "usr_1",
    directory: "pi-project:proj_1",
    title: "Project Alpha",
    createdAt: "",
    updatedAt: "",
  },
];

const sessionResources = [
  {
    id: "ses_1",
    deviceId: "dev_1",
    projectId: "proj_1",
    ownerUserId: "usr_1",
    directory: "pi-project:proj_1",
    title: "Session One",
    seenAt: "",
    lastActivityTime: now,
  },
];

function LocationProbe({
  onChange,
}: {
  onChange: (pathname: string) => void;
}) {
  const location = useLocation();
  onChange(location.pathname);
  return null;
}

function renderPanel(allDevices: boolean, resources: SessionResource[] = sessionResources) {
  let pathname = "/";
  render(
    <MantineProvider>
      <MemoryRouter initialEntries={["/"]}>
        <LocationProbe
          onChange={(nextPathname) => {
            pathname = nextPathname;
          }}
        />
        <RecentDeviceSessionsPanel
          allDevices={allDevices}
          deviceId="dev_1"
          eventState="live"
          projectResources={projectResources}
          sessionResources={resources}
          showHeader={false}
        />
      </MemoryRouter>
    </MantineProvider>,
  );
  return {
    getPathname: () => pathname,
  };
}

beforeEach(() => {
  useWebStore.setState({
    devices,
    devicesLoaded: true,
    messagesBySessionKey: {},
    observedSessionActivityByKey: {},
    pendingPiApprovals: [],
    sessionsByProjectKey: {},
    sessionRuntimeStatusByProjectKey: {},
  });
});

afterEach(() => {
  cleanup();
  useWebStore.setState({
    devices: [],
    devicesLoaded: false,
    messagesBySessionKey: {},
    observedSessionActivityByKey: {},
    pendingPiApprovals: [],
    sessionsByProjectKey: {},
    sessionRuntimeStatusByProjectKey: {},
  });
});

describe("RecentDeviceSessionsPanel", () => {
    it("shows the backend from resources or the project catalog, with Pi for legacy sessions", async () => {
        const pi = sessionResources[0];
        const agy = { ...pi, id: "ses_agy" };
        const codex = { ...pi, id: "ses_codex", backend: "codex" };
        useWebStore.setState({
            sessionsByProjectKey: {
                [`dev_1:${agy.directory}`]: [{ id: agy.id, backend: "agy" }],
            },
        });

        renderPanel(false, [pi, agy, codex]);

        await waitFor(() => {
            expect(screen.getByText("Pi").closest(".recent-session-card"))
                .toHaveAttribute("data-session-key", "dev_1:ses_1");
            expect(screen.getByText("Agy").closest(".recent-session-card"))
                .toHaveAttribute("data-session-key", "dev_1:ses_agy");
            expect(screen.getByText("Codex").closest(".recent-session-card"))
                .toHaveAttribute("data-session-key", "dev_1:ses_codex");
        });
    });

  it("opens the device project list from the device name", async () => {
    const view = renderPanel(true);
    const link = await screen.findByRole("link", {
      name: "Open project list for device Mac One",
    });
    expect(link).toHaveAttribute("href", "/devices/dev_1/projects");

    await userEvent.click(link);

    await waitFor(() =>
      expect(view.getPathname()).toBe("/devices/dev_1/projects"),
    );
  });

  it("opens the project session list from the project name", async () => {
    const view = renderPanel(false);
    expect(
      screen.queryByRole("link", { name: /Open project list for device/ }),
    ).not.toBeInTheDocument();
    const link = await screen.findByRole("link", {
      name: "Open session list for Project Alpha",
    });
    expect(link).toHaveAttribute(
      "href",
      "/devices/dev_1/projects/proj_1/sessions",
    );

    await userEvent.click(link);

    await waitFor(() =>
      expect(view.getPathname()).toBe(
        "/devices/dev_1/projects/proj_1/sessions",
      ),
    );
  });

  it("keeps opening the session from the card overlay", async () => {
    const view = renderPanel(true);
    const link = await screen.findByRole("link", { name: "Open Session One" });
    expect(link).toHaveAttribute(
      "href",
      "/devices/dev_1/projects/proj_1/sessions/ses_1",
    );

    await userEvent.click(link);

    await waitFor(() =>
      expect(view.getPathname()).toBe(
        "/devices/dev_1/projects/proj_1/sessions/ses_1",
      ),
    );
  });
});
