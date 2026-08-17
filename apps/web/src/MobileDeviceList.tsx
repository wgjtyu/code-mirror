import { Badge, Box, Button, Card, Group, Menu, Progress, Stack, Text, Title } from "@mantine/core";
import {
  IconCircleCheck,
  IconCircleX,
  IconDeviceLaptop,
  IconDots,
  IconRefresh,
  IconTrash,
} from "@tabler/icons-react";
import { Device, Session, supportsOpenCode, supportsPi } from "./api";

export type MobilePane = "devices" | "projects" | "sessions" | "messages";

type MobileDeviceListProps = {
  devices: Device[];
  refreshing: boolean;
  selectedDeviceId: string;
  sharedDeviceIds: Set<string>;
  shareDisabled: boolean;
  canManageLegacyDevices: boolean;
  showShareAction?: boolean;
  title?: string;
  onAddDevice: () => void;
  onRefresh: () => void;
  onSelectDevice: (deviceId: string) => void;
  onShareDevice: () => void;
  onReassociateDevice: (device: Device) => void;
  onDeleteDevice: (device: Device) => void;
};

export function MobileDeviceList({
  devices,
  refreshing,
  selectedDeviceId,
  sharedDeviceIds,
  shareDisabled,
  canManageLegacyDevices,
  showShareAction = false,
  title = "Devices",
  onAddDevice,
  onRefresh,
  onSelectDevice,
  onShareDevice,
  onReassociateDevice,
  onDeleteDevice,
}: MobileDeviceListProps) {
  return (
    <Card className="console-panel mobile-device-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" mb="md" wrap="nowrap">
        <Title order={2} size="h4">{title}</Title>
        <Group gap="xs" wrap="nowrap">
          {showShareAction && <Button size="xs" variant="light" disabled={shareDisabled} onClick={onShareDevice}>Share current</Button>}
          <Button size="xs" variant="light" onClick={onRefresh}>Refresh</Button>
          <Button size="xs" onClick={onAddDevice}>Add</Button>
        </Group>
      </Group>
      {refreshing && <Progress aria-label="Refreshing devices" animated color="blue" mb="sm" radius="xl" size="xs" striped value={100} />}
      <Stack gap="sm" className="mobile-device-list">
        {devices.length === 0 && (
          <div className="empty-state device-empty-state">
            <strong>No devices yet</strong>
            <span>Register an agent device to start a tunnel.</span>
          </div>
        )}
        {devices.map((device) => {
          const active = device.id === selectedDeviceId;
          let iconClassName = "mobile-device-icon";
          let status = "Offline";
          if (device.online) {
            iconClassName += " online";
            status = "Online";
          } else if (device.revoked) {
            iconClassName += " revoked";
            status = "Revoked";
          }

          return (
            <div key={device.id} className={active ? "mobile-device-card active" : "mobile-device-card"}>
              <button type="button" className="mobile-device-select" aria-label={`Select device ${device.name}`} onClick={() => onSelectDevice(device.id)}>
                <Group justify="space-between" gap="sm" wrap="nowrap">
                  <Group gap="sm" wrap="nowrap" className="mobile-device-main">
                    <span className={iconClassName} aria-hidden="true">
                      <IconDeviceLaptop size={20} stroke={2.1} />
                    </span>
                    <Box className="mobile-device-copy">
                      <Text fw={850} className="mobile-device-name">
                         {device.name}
                       </Text>
                       <Group gap={4} align="center" wrap="wrap">
                         <Text size="xs" c="dimmed">
                           {status}
                         </Text>
                         {supportsOpenCode(device.backendKind) && (
                           <Badge color="teal" variant="light" size="xs">OpenCode</Badge>
                         )}
                         {supportsPi(device.backendKind) && (
                           <Badge color="violet" variant="light" size="xs">Pi</Badge>
                         )}
                       </Group>
                     </Box>
                  </Group>
                  <Group gap="xs" wrap="nowrap">
                    {sharedDeviceIds.has(device.id) && (
                      <Badge color="blue" variant="light" size="xs">
                        shared
                      </Badge>
                    )}
                    {active ? (
                      <IconCircleCheck className="mobile-device-state" size={22} stroke={2.2} />
                    ) : (
                      <IconCircleX className="mobile-device-state muted" size={22} stroke={2.2} />
                    )}
                  </Group>
                </Group>
              </button>
               {device.accessRole === "owner" && (device.ownerUserId || canManageLegacyDevices) && (
                <Menu position="bottom-end" shadow="md">
                  <Menu.Target>
                    <Button
                      className="mobile-device-actions"
                      variant="subtle"
                      color="gray"
                      size="compact-sm"
                      aria-label={`Device actions for ${device.name}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <IconDots size={18} />
                    </Button>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Item
                      leftSection={<IconRefresh size={15} />}
                      onClick={(event) => {
                        event.stopPropagation();
                        onReassociateDevice(device);
                      }}
                    >
                      Re-associate
                    </Menu.Item>
                    <Menu.Item
                      color="red"
                      leftSection={<IconTrash size={15} />}
                      onClick={(event) => {
                        event.stopPropagation();
                        onDeleteDevice(device);
                      }}
                    >
                      Delete
                    </Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              )}
            </div>
          );
        })}
      </Stack>
    </Card>
  );
}

export function initialMobilePane(deviceCount: number): MobilePane {
  return deviceCount === 1 ? "projects" : "devices";
}

export function mobilePaneTitle(pane: MobilePane, selectedDevice: Device | undefined, activeDirectory: string, selectedSession: Session | undefined) {
  if (pane === "devices") return "Code Mirror";
  if (pane === "projects") return selectedDevice?.name || "Projects";
  if (pane === "sessions") return projectName(activeDirectory) || "Sessions";
  return selectedSession?.title || "Messages";
}

function projectName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}
