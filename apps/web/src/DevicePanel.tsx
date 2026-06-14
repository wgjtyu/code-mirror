import { Badge, Box, Button, Card, Code, Group, Stack, Text, Title } from "@mantine/core";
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
  return (
    <Card className="console-panel device-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" mb="md">
        <Group gap="xs">
          <Title order={2} size="h4">Devices</Title>
          <Badge variant="light">{devices.length}</Badge>
        </Group>
        <Group gap="xs">
          <Button size="xs" variant="light" onClick={onShareDevice} disabled={shareDisabled}>Share</Button>
          <Button size="xs" variant="light" onClick={onRefresh} loading={busy}>Refresh</Button>
          <Button size="xs" onClick={onAddDevice}>Add device</Button>
        </Group>
      </Group>
      <Stack gap="sm">
        {devices.length === 0 && (
          <div className="empty-state">
            <strong>No devices yet</strong>
            <span>Register an agent device to start a tunnel.</span>
          </div>
        )}
        {devices.map((device) => (
          <Card key={device.id} component="button" type="button" className={device.id === selectedDeviceId ? "select-card active" : "select-card"} onClick={() => onSelectDevice(device.id)} withBorder>
            <Group justify="space-between" align="flex-start" gap="xs" wrap="nowrap">
              <Box>
                <Group gap="xs"><span className={device.online ? "device-dot online" : "device-dot"} /><Text fw={700}>{device.name}</Text></Group>
                <Code className="wrap-code">{device.id}</Code>
              </Box>
              <Group gap="xs" justify="flex-end">
                {sharedDeviceIds.has(device.id) && <Badge color="blue" variant="light">shared with me</Badge>}
                <Badge color={device.online ? "green" : device.revoked ? "red" : "gray"} variant="light">
                  {device.online ? "online" : device.revoked ? "revoked" : "offline"}
                </Badge>
              </Group>
            </Group>
          </Card>
        ))}
      </Stack>
    </Card>
  );
}
