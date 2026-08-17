import { Alert, Button, Code, Modal, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { FormEvent } from "react";
import type { BackendKind } from "./api";
import { useMobileOverlay } from "./useMobileOverlayHistory";

export function DeviceRegisterModal({
  busy,
  deviceName,
  deviceBackendKind,
  newDeviceId,
  newDeviceToken,
  onClose,
  onBackendKindChange,
  onDeviceNameChange,
  onSubmit,
  opened,
}: {
  busy: boolean;
  deviceName: string;
  deviceBackendKind: BackendKind;
  newDeviceId: string;
  newDeviceToken: string;
  onClose: () => void;
  onBackendKindChange: (value: BackendKind) => void;
  onDeviceNameChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  opened: boolean;
}) {
  const { handleClose } = useMobileOverlay("device-register", opened, onClose);
  return (
    <Modal opened={opened} onClose={handleClose} title="Add device" centered closeButtonProps={{ "aria-label": "Close add device dialog" }}>
      <Stack gap="md">
        {newDeviceToken && (
          <Alert color="cyan" title="Device registered">
            <Stack gap={4}>
              <Text size="sm">Device ID: <Code>{newDeviceId}</Code></Text>
              <Text size="sm">Device token: <Code>{newDeviceToken}</Code></Text>
            </Stack>
          </Alert>
        )}
        <form onSubmit={onSubmit}>
          <Stack gap="sm">
            <SegmentedControl
              value={deviceBackendKind}
              onChange={(value) => onBackendKindChange(value as BackendKind)}
              data={[
                { value: "opencode", label: "OpenCode" },
                { value: "hybrid", label: "OpenCode + Pi" },
                { value: "pi", label: "Pi" },
              ]}
              fullWidth
            />
            <Text size="xs" c="dimmed">The coding backend this device will run. It must match what the device registers with and cannot be changed later.</Text>
            <TextInput label="New device" value={deviceName} onChange={(event) => onDeviceNameChange(event.currentTarget.value)} placeholder="Mac Studio" />
            <Button type="submit" disabled={!deviceName.trim()} loading={busy}>Register device</Button>
          </Stack>
        </form>
      </Stack>
    </Modal>
  );
}
