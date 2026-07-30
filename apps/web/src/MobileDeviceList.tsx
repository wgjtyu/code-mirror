import { Badge, Button, Card, Group, Progress, Stack, Text, Title, Box } from "@mantine/core";
import { IconCircleCheck, IconCircleX, IconDeviceLaptop } from "@tabler/icons-react";
import { Device, Session } from "./api";

export type MobilePane = "devices" | "projects" | "sessions" | "messages";

type MobileDeviceListProps = {
  devices: Device[];
  refreshing: boolean;
  selectedDeviceId: string;
  sharedDeviceIds: Set<string>;
  shareDisabled: boolean;
  showShareAction?: boolean;
  title?: string;
  onAddDevice: () => void;
  onRefresh: () => void;
  onSelectDevice: (deviceId: string) => void;
  onShareDevice: () => void;
};

export function MobileDeviceList({ devices, refreshing, selectedDeviceId, sharedDeviceIds, shareDisabled, showShareAction = false, title = "Devices", onAddDevice, onRefresh, onSelectDevice, onShareDevice }: MobileDeviceListProps) {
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
          return (
            <button key={device.id} type="button" className={active ? "mobile-device-card active" : "mobile-device-card"} onClick={() => onSelectDevice(device.id)}>
              <Group justify="space-between" gap="sm" wrap="nowrap">
                <Group gap="sm" wrap="nowrap" className="mobile-device-main">
                  <span className={device.online ? "mobile-device-icon online" : device.revoked ? "mobile-device-icon revoked" : "mobile-device-icon"} aria-hidden="true">
                    <IconDeviceLaptop size={20} stroke={2.1} />
                  </span>
                  <Box className="mobile-device-copy">
                    <Text fw={850} className="mobile-device-name">{device.name}</Text>
                    <Text size="xs" c="dimmed">{device.online ? "Online" : device.revoked ? "Revoked" : "Offline"}</Text>
                  </Box>
                </Group>
                <Group gap="xs" wrap="nowrap">
                  {sharedDeviceIds.has(device.id) && <Badge color="blue" variant="light" size="xs">shared</Badge>}
                  {active ? <IconCircleCheck className="mobile-device-state" size={22} stroke={2.2} /> : <IconCircleX className="mobile-device-state muted" size={22} stroke={2.2} />}
                </Group>
              </Group>
            </button>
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
