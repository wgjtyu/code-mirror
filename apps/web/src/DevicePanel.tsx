import { Badge, Box, Button, Card, Group, Popover, ScrollArea, Stack, Text, Title, Tooltip } from "@mantine/core";
import { Device } from "./api";

export function DevicePanel({
  busy,
  devices,
  onAddDevice,
  onRefresh,
  onShareDevice,
  onSelectDevice,
  shareDisabled,
  sharedDeviceIds,
  selectedDeviceId,
}: {
  busy: boolean;
  devices: Device[];
  onAddDevice: () => void;
  onRefresh: () => void;
  onShareDevice: () => void;
  onSelectDevice: (deviceId: string) => void;
  shareDisabled: boolean;
  sharedDeviceIds: Set<string>;
  selectedDeviceId: string;
}) {
  const selectedDevice = devices.find((device) => device.id === selectedDeviceId) || devices[0];
  return (
    <Card className="console-panel device-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" wrap="nowrap">
        <Group gap="xs">
          <Title order={2} size="h4">Device</Title>
          <Badge variant="light">{devices.length}</Badge>
        </Group>
      {selectedDevice ? (
        <Popover width={400} position="bottom-start" shadow="xl" withArrow>
          <Popover.Target>
            <div role="button" tabIndex={0} className="device-summary-button" aria-label={`Select device ${selectedDevice.name}`}>
              <DeviceSummary device={selectedDevice} shared={sharedDeviceIds.has(selectedDevice.id)} />
              <Button
                aria-label="Refresh devices"
                className="device-refresh-icon"
                loading={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  onRefresh();
                }}
                size="compact-xs"
                variant="subtle"
              >
                ↻
              </Button>
              <span className="device-chevron" aria-hidden="true">▸</span>
            </div>
          </Popover.Target>
          <Popover.Dropdown className="device-popover-dropdown">
            <Stack gap="md">
              <Group justify="space-between" align="center">
                <Box>
                  <Text fw={900}>Manage devices</Text>
                  <Text size="xs" c="dimmed">Switch active Agent tunnel</Text>
                </Box>
                <Badge variant="light">{devices.length} total</Badge>
              </Group>
              <Group gap="xs" wrap="nowrap" className="device-popover-actions">
                <Button size="xs" variant="light" onClick={onShareDevice} disabled={shareDisabled}>Share current</Button>
                <Button size="xs" variant="light" onClick={onRefresh} loading={busy}>Refresh</Button>
                <Button size="xs" onClick={onAddDevice}>Add device</Button>
              </Group>
              <ScrollArea.Autosize mah={320} type="auto">
                <Stack gap="xs" className="device-popover-list">
                  {devices.map((device) => (
                    <button
                      key={device.id}
                      type="button"
                      className={device.id === selectedDeviceId ? "device-popover-row active" : "device-popover-row"}
                      onClick={() => onSelectDevice(device.id)}
                    >
                      <DeviceSummary device={device} shared={sharedDeviceIds.has(device.id)} showAccessRole />
                    </button>
                  ))}
                </Stack>
              </ScrollArea.Autosize>
            </Stack>
          </Popover.Dropdown>
        </Popover>
      ) : (
          <Button size="xs" onClick={onAddDevice}>Add device</Button>
        )}
      </Group>
      {!selectedDevice && (
        <div className="empty-state device-empty-state">
          <strong>No devices yet</strong>
          <span>Register an agent device to start a tunnel.</span>
        </div>
      )}
    </Card>
  );
}

function DeviceSummary({ device, shared, showAccessRole = false }: { device: Device; shared: boolean; showAccessRole?: boolean }) {
  return (
    <Group justify="space-between" align="center" gap="xs" wrap="nowrap" className="device-summary-content">
      <Group gap="xs" wrap="nowrap" className="device-summary-main">
        <DeviceStatusDot device={device} />
        <Text fw={800} className="device-summary-name">{device.name}</Text>
      </Group>
      <Group gap={6} justify="flex-end" className="device-summary-badges">
        {shared && <Badge color="blue" variant="light" size="xs">shared with me</Badge>}
        {showAccessRole && device.accessRole && <Badge color={device.accessRole === "owner" ? "green" : device.accessRole === "operator" ? "blue" : "gray"} variant="light" size="xs">{device.accessRole}</Badge>}
      </Group>
    </Group>
  );
}

function DeviceStatusDot({ device }: { device: Device }) {
  const status = device.online ? "Online" : device.revoked ? "Revoked" : "Offline";
  return (
    <Tooltip label={status} withArrow position="top">
      <span className={device.online ? "device-dot online" : device.revoked ? "device-dot revoked" : "device-dot"} aria-label={status} />
    </Tooltip>
  );
}
