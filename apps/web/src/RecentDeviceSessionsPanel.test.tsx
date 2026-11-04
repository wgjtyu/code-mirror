import { MantineProvider } from "@mantine/core";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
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
  onChange: (pathname: string, search: string, state: unknown) => void;
}) {
  const location = useLocation();
  onChange(location.pathname, location.search, location.state);
  return null;
}

function renderPanel(allDevices: boolean) {
  let pathname = "/";
  let search = "";
  let state: unknown;
  render(
    <MantineProvider>
      <MemoryRouter initialEntries={["/"]}>
        <LocationProbe
          onChange={(nextPathname, nextSearch, nextState) => {
            pathname = nextPathname;
            search = nextSearch;
            state = nextState;
          }}
        />
        <RecentDeviceSessionsPanel
          allDevices={allDevices}
          deviceId="dev_1"
          eventState="live"
          projectResources={projectResources}
          sessionResources={sessionResources}
          showHeader={false}
        />
      </MemoryRouter>
    </MantineProvider>,
  );
  return {
    getPathname: () => pathname,
    getSearch: () => search,
    getState: () => state,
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

describe("RecentDeviceSessionsPanel title links", () => {
  it("opens the device list from the device name", async () => {
    const view = renderPanel(true);
    const link = await screen.findByRole("link", {
      name: "Open device list for Mac One",
    });
    expect(link).toHaveAttribute("href", "/?view=devices");

    await userEvent.click(link);

    await waitFor(() => expect(view.getPathname()).toBe("/"));
    expect(view.getSearch()).toBe("?view=devices");
    expect(view.getState()).toEqual({ showDeviceList: true });
  });

  it("opens the project list from the project name", async () => {
    const view = renderPanel(false);
    expect(
      screen.queryByRole("link", { name: /Open device list/ }),
    ).not.toBeInTheDocument();
    const link = await screen.findByRole("link", {
      name: "Open project list for Project Alpha",
    });
    expect(link).toHaveAttribute("href", "/devices/dev_1/projects");

    await userEvent.click(link);

    await waitFor(() => expect(view.getPathname()).toBe("/devices/dev_1/projects"));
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
