import { MantineProvider } from "@mantine/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MobileDeviceList } from "./MobileDeviceList";

const devices = [
  { id: "owner", name: "Owner Mac", ownerUserId: "user_owner", accessRole: "owner" as const, backendKind: "opencode" as const, online: true, revoked: false, createdAt: "" },
  { id: "viewer", name: "Viewer Mac", accessRole: "viewer" as const, backendKind: "pi" as const, online: false, revoked: false, createdAt: "" },
  { id: "operator", name: "Operator Mac", accessRole: "operator" as const, backendKind: "hybrid" as const, online: false, revoked: true, createdAt: "" },
];

describe("MobileDeviceList lifecycle menu", () => {
  it("shows lifecycle actions only to owners without selecting from the menu", async () => {
    const user = userEvent.setup();
    const onSelectDevice = vi.fn();
    const onReassociateDevice = vi.fn();
    const onDeleteDevice = vi.fn();
    render(<MantineProvider><MobileDeviceList devices={devices} refreshing={false} selectedDeviceId="" sharedDeviceIds={new Set(["viewer"])} shareDisabled={false} canManageLegacyDevices={false} onAddDevice={vi.fn()} onRefresh={vi.fn()} onSelectDevice={onSelectDevice} onShareDevice={vi.fn()} onReassociateDevice={onReassociateDevice} onDeleteDevice={onDeleteDevice} /></MantineProvider>);

    expect(screen.getByRole("button", { name: "Device actions for Owner Mac" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Device actions for Viewer Mac" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Device actions for Operator Mac" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Device actions for Owner Mac" }));
    await user.click(await screen.findByRole("menuitem", { name: "Re-associate" }));
    expect(onReassociateDevice).toHaveBeenCalledWith(devices[0]);
    expect(onSelectDevice).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Select device Owner Mac" }));
    expect(onSelectDevice).toHaveBeenCalledWith("owner");
  });

  it("hides ownerless legacy lifecycle actions from members but shows them to admins", () => {
    const legacyDevice = [{ id: "legacy", name: "Legacy Mac", accessRole: "owner" as const, online: false, revoked: false, createdAt: "" }];
    const props = { devices: legacyDevice, refreshing: false, selectedDeviceId: "", sharedDeviceIds: new Set<string>(), shareDisabled: false, onAddDevice: vi.fn(), onRefresh: vi.fn(), onSelectDevice: vi.fn(), onShareDevice: vi.fn(), onReassociateDevice: vi.fn(), onDeleteDevice: vi.fn() };
    const { rerender } = render(<MantineProvider><MobileDeviceList {...props} canManageLegacyDevices={false} /></MantineProvider>);

    expect(screen.queryByRole("button", { name: "Device actions for Legacy Mac" })).not.toBeInTheDocument();
    rerender(<MantineProvider><MobileDeviceList {...props} canManageLegacyDevices /></MantineProvider>);
    expect(screen.getByRole("button", { name: "Device actions for Legacy Mac" })).toBeInTheDocument();
  });
});

describe("MobileDeviceList backend badges", () => {
  it("renders an OpenCode badge for an opencode device", () => {
    render(<MantineProvider><MobileDeviceList devices={devices} refreshing={false} selectedDeviceId="" sharedDeviceIds={new Set<string>()} shareDisabled={false} canManageLegacyDevices={false} onAddDevice={vi.fn()} onRefresh={vi.fn()} onSelectDevice={vi.fn()} onShareDevice={vi.fn()} onReassociateDevice={vi.fn()} onDeleteDevice={vi.fn()} /></MantineProvider>);
    const ownerCard = screen.getByRole("button", { name: "Select device Owner Mac" });
    expect(ownerCard).toHaveTextContent("OpenCode");
    expect(ownerCard).not.toHaveTextContent("Pi");
  });

  it("renders a Pi badge for a pi device", () => {
    render(<MantineProvider><MobileDeviceList devices={devices} refreshing={false} selectedDeviceId="" sharedDeviceIds={new Set<string>()} shareDisabled={false} canManageLegacyDevices={false} onAddDevice={vi.fn()} onRefresh={vi.fn()} onSelectDevice={vi.fn()} onShareDevice={vi.fn()} onReassociateDevice={vi.fn()} onDeleteDevice={vi.fn()} /></MantineProvider>);
    const viewerCard = screen.getByRole("button", { name: "Select device Viewer Mac" });
    expect(viewerCard).toHaveTextContent("Pi");
    expect(viewerCard).not.toHaveTextContent("OpenCode");
  });

  it("renders both OpenCode and Pi badges for a hybrid device", () => {
    render(<MantineProvider><MobileDeviceList devices={devices} refreshing={false} selectedDeviceId="" sharedDeviceIds={new Set<string>()} shareDisabled={false} canManageLegacyDevices={false} onAddDevice={vi.fn()} onRefresh={vi.fn()} onSelectDevice={vi.fn()} onShareDevice={vi.fn()} onReassociateDevice={vi.fn()} onDeleteDevice={vi.fn()} /></MantineProvider>);
    const operatorCard = screen.getByRole("button", { name: "Select device Operator Mac" });
    expect(operatorCard).toHaveTextContent("OpenCode");
    expect(operatorCard).toHaveTextContent("Pi");
  });

  it("renders an OpenCode badge for a legacy device with no backendKind", () => {
    const legacy = [{ id: "legacy", name: "Legacy Mac", accessRole: "owner" as const, online: true, revoked: false, createdAt: "" }];
    render(<MantineProvider><MobileDeviceList devices={legacy} refreshing={false} selectedDeviceId="" sharedDeviceIds={new Set<string>()} shareDisabled={false} canManageLegacyDevices={false} onAddDevice={vi.fn()} onRefresh={vi.fn()} onSelectDevice={vi.fn()} onShareDevice={vi.fn()} onReassociateDevice={vi.fn()} onDeleteDevice={vi.fn()} /></MantineProvider>);
    const legacyCard = screen.getByRole("button", { name: "Select device Legacy Mac" });
    expect(legacyCard).toHaveTextContent("OpenCode");
    expect(legacyCard).not.toHaveTextContent("Pi");
  });
});
