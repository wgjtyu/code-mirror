import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DeviceLifecycleModal } from "./DeviceLifecycleModal";
import { useDeviceLifecycleActions } from "./useDeviceLifecycleActions";

const { rotateDeviceCredentials, deleteDevice } = vi.hoisted(() => ({
  rotateDeviceCredentials: vi.fn(),
  deleteDevice: vi.fn(),
}));
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  rotateDeviceCredentials,
  deleteDevice,
}));

const device = {
  id: "dev_1",
  name: "Revoked Mac",
  accessRole: "owner" as const,
  online: false,
  revoked: true,
  createdAt: "",
};

type HarnessCallbacks = Partial<{
  navigateHome: () => void;
  purgeDeviceData: (deviceId: string) => Promise<void>;
  refreshDevices: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
  refreshProjectResources: () => Promise<unknown>;
  refreshSessionResources: () => Promise<void>;
  addNotificationHistory: (item: {
    title: string;
    message: string;
    color?: string;
  }) => void;
}>;

function Harness({
  online = false,
  callbacks = {},
}: {
  online?: boolean;
  callbacks?: HarnessCallbacks;
}) {
  const actions = useDeviceLifecycleActions({
    addNotificationHistory: callbacks.addNotificationHistory || vi.fn(),
    navigateHome: callbacks.navigateHome || vi.fn(),
    purgeDeviceData: callbacks.purgeDeviceData || vi.fn(async () => undefined),
    refreshDevices: callbacks.refreshDevices || vi.fn(async () => undefined),
    refreshMyShares: callbacks.refreshMyShares || vi.fn(async () => undefined),
    refreshProjectResources:
      callbacks.refreshProjectResources || vi.fn(async () => []),
    refreshSessionResources:
      callbacks.refreshSessionResources || vi.fn(async () => undefined),
  });
  const target = { ...device, online };
  return (
    <>
      <button onClick={() => actions.openRotate(target)}>Open rotate</button>
      <button onClick={() => actions.openDelete(target)}>Open delete</button>
      <output data-testid="token">{actions.newToken}</output>
      <DeviceLifecycleModal
        action={actions.action}
        busy={actions.busy}
        error={actions.error}
        newToken={actions.newToken}
        onClose={actions.close}
        onDelete={actions.remove}
        onRotate={actions.rotate}
        target={actions.target}
      />
    </>
  );
}

describe("device lifecycle actions", () => {
  it("re-associates revoked devices, refreshes state, and clears the one-time token on close", async () => {
    const user = userEvent.setup();
    rotateDeviceCredentials.mockResolvedValueOnce({
      device: { ...device, online: false, revoked: false },
      token: "token_once",
    });
    render(
      <MantineProvider>
        <Harness />
      </MantineProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Open rotate" }));
    await user.click(
      await screen.findByRole("button", { name: "Re-associate" }),
    );
    expect(
      await screen.findByText("New Agent credentials"),
    ).toBeInTheDocument();
    expect(screen.getByText("dev_1")).toBeInTheDocument();
    expect(screen.getAllByText("token_once")).not.toHaveLength(0);
    expect(
      screen.getByRole("button", { name: "Copy New token" }),
    ).toBeInTheDocument();
    expect(rotateDeviceCredentials).toHaveBeenCalledWith("dev_1");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("token")).toHaveTextContent("");
  });

  it("keeps an online device modal open after a failure so it can be retried", async () => {
    const user = userEvent.setup();
    rotateDeviceCredentials
      .mockRejectedValueOnce(new Error("offline failure"))
      .mockResolvedValueOnce({ device, token: "retry_token" });
    render(
      <MantineProvider>
        <Harness online />
      </MantineProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Open rotate" }));
    expect(
      await screen.findByText("Agent will disconnect"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Re-associate" }));
    expect(await screen.findByText("offline failure")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Re-associate" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Re-associate" }));
    await waitFor(() =>
      expect(screen.getAllByText("retry_token")).not.toHaveLength(0),
    );
  });

  it("keeps issued credentials visible when the follow-up device refresh fails", async () => {
    const user = userEvent.setup();
    const refreshDevices = vi.fn(async () => {
      throw new Error("refresh failed");
    });
    rotateDeviceCredentials.mockResolvedValueOnce({
      device,
      token: "issued_token",
    });
    render(
      <MantineProvider>
        <Harness callbacks={{ refreshDevices }} />
      </MantineProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Open rotate" }));
    await user.click(
      await screen.findByRole("button", { name: "Re-associate" }),
    );
    expect(
      await screen.findByText("New Agent credentials"),
    ).toBeInTheDocument();
    expect(screen.getAllByText("issued_token")).not.toHaveLength(0);
    expect(screen.queryByText("refresh failed")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Re-associate" }),
    ).not.toBeInTheDocument();
    expect(refreshDevices).toHaveBeenCalledOnce();
  });

  it("requires the exact name before deletion", async () => {
    const user = userEvent.setup();
    render(
      <MantineProvider>
        <Harness />
      </MantineProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Open delete" }));
    const submit = await screen.findByRole("button", { name: "Delete device" });
    expect(submit).toBeDisabled();
    expect(
      screen.getByText(/Agent-local files and OpenCode state are not deleted/),
    ).toBeInTheDocument();
    await user.type(
      screen.getByRole("textbox", { name: "Confirm device name" }),
      "Revoked Mac",
    );
    expect(submit).toBeEnabled();
  });

  it("deletes the device, navigates home, purges it, and refreshes authoritative resources", async () => {
    const user = userEvent.setup();
    const navigateHome = vi.fn();
    const purgeDeviceData = vi.fn(async () => undefined);
    const refreshDevices = vi.fn(async () => {
      throw new Error("devices refresh failed");
    });
    const refreshMyShares = vi.fn(async () => undefined);
    const refreshProjectResources = vi.fn(async () => []);
    const refreshSessionResources = vi.fn(async () => undefined);
    deleteDevice.mockResolvedValueOnce({ ok: true });
    render(
      <MantineProvider>
        <Harness
          callbacks={{
            navigateHome,
            purgeDeviceData,
            refreshDevices,
            refreshMyShares,
            refreshProjectResources,
            refreshSessionResources,
          }}
        />
      </MantineProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Open delete" }));
    await user.type(
      await screen.findByRole("textbox", { name: "Confirm device name" }),
      "Revoked Mac",
    );
    await user.click(screen.getByRole("button", { name: "Delete device" }));
    await waitFor(() => expect(deleteDevice).toHaveBeenCalledWith("dev_1"));
    await waitFor(() => expect(refreshMyShares).toHaveBeenCalled());
    expect(navigateHome).toHaveBeenCalledBefore(purgeDeviceData);
    expect(purgeDeviceData).toHaveBeenCalledWith("dev_1");
    expect(refreshDevices).toHaveBeenCalled();
    expect(refreshProjectResources).toHaveBeenCalled();
    expect(refreshSessionResources).toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("closes after DELETE success and refreshes despite failed local cleanup", async () => {
    const user = userEvent.setup();
    const purgeDeviceData = vi.fn(async () => {
      throw new Error("IndexedDB unavailable");
    });
    const refreshDevices = vi.fn(async () => undefined);
    const refreshMyShares = vi.fn(async () => undefined);
    const refreshProjectResources = vi.fn(async () => []);
    const refreshSessionResources = vi.fn(async () => undefined);
    const addNotificationHistory = vi.fn();
    deleteDevice.mockResolvedValueOnce({ ok: true });
    render(
      <MantineProvider>
        <Harness
          callbacks={{
            purgeDeviceData,
            refreshDevices,
            refreshMyShares,
            refreshProjectResources,
            refreshSessionResources,
            addNotificationHistory,
          }}
        />
      </MantineProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Open delete" }));
    await user.type(
      await screen.findByRole("textbox", { name: "Confirm device name" }),
      "Revoked Mac",
    );
    await user.click(screen.getByRole("button", { name: "Delete device" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(refreshDevices).toHaveBeenCalledOnce();
    expect(refreshMyShares).toHaveBeenCalledOnce();
    expect(refreshProjectResources).toHaveBeenCalledOnce();
    expect(refreshSessionResources).toHaveBeenCalledOnce();
    expect(addNotificationHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Device deleted, local cleanup incomplete",
        color: "yellow",
      }),
    );
  });
});
