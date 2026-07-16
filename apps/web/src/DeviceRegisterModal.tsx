import { Alert, Button, Code, Modal, Stack, Text, TextInput } from "@mantine/core";
import { FormEvent } from "react";
import { useMobileOverlay } from "./useMobileOverlayHistory";

export function DeviceRegisterModal({
  busy,
  deviceName,
  newDeviceId,
  newDeviceToken,
  onClose,
  onDeviceNameChange,
  onSubmit,
  opened,
}: {
  busy: boolean;
  deviceName: string;
  newDeviceId: string;
  newDeviceToken: string;
  onClose: () => void;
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
            <TextInput label="New device" value={deviceName} onChange={(event) => onDeviceNameChange(event.currentTarget.value)} placeholder="Mac Studio" />
            <Button type="submit" disabled={!deviceName.trim()} loading={busy}>Register device</Button>
          </Stack>
        </form>
      </Stack>
    </Modal>
  );
}
