import { Alert, Button, Code, CopyButton, Group, Modal, Stack, Text, TextInput } from "@mantine/core";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { FormEvent, useEffect, useState } from "react";
import { Device } from "./api";
import { DeviceLifecycleAction } from "./useDeviceLifecycleActions";
import { useMobileOverlay } from "./useMobileOverlayHistory";

type Props = {
  action: DeviceLifecycleAction | null;
  busy: boolean;
  error: string;
  newToken: string;
  onClose: () => void;
  onDelete: () => void;
  onRotate: () => void;
  target: Device | null;
};

export function DeviceLifecycleModal({
  action,
  busy,
  error,
  newToken,
  onClose,
  onDelete,
  onRotate,
  target,
}: Props) {
  const [confirmName, setConfirmName] = useState("");
  const opened = Boolean(action && target);
  const { handleClose } = useMobileOverlay("device-lifecycle", opened, onClose);
  const isDelete = action === "delete";
  const completedRotation = action === "rotate" && Boolean(newToken);
  useEffect(() => {
    setConfirmName("");
  }, [action, target?.id]);
  function close() {
    if (!busy) {
      setConfirmName("");
      handleClose();
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isDelete) {
      onDelete();
    } else {
      onRotate();
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={close}
      centered
      closeOnClickOutside={!busy}
      closeOnEscape={!busy}
      withCloseButton={!busy}
      title={isDelete ? "Delete device" : "Re-associate device"}
      closeButtonProps={{ "aria-label": "Close device lifecycle dialog" }}
    >
      <form onSubmit={submit}>
        <Stack gap="md">
          {error && (
            <Alert color="red" title="Request failed">
              {error}
            </Alert>
          )}
          {completedRotation ? (
            <Alert color="cyan" title="New Agent credentials">
              <Stack gap="xs">
                <Text size="sm">
                  Device ID (unchanged): <Code>{target?.id}</Code>
                </Text>
                <Credential label="New token" value={newToken} />
                <Text size="xs">Copy this token now. It will not be shown again after this dialog is closed.</Text>
              </Stack>
            </Alert>
          ) : isDelete ? (
            <>
              <Alert color="red" title="This permanently deletes Cloud data">
                <Text size="sm">Cloud project and session metadata, plus all shares for this device, will be deleted. Agent-local files and OpenCode state are not deleted.</Text>
              </Alert>
              <Text size="sm">
                Type <Code>{target?.name}</Code> to confirm.
              </Text>
              <TextInput
                aria-label="Confirm device name"
                value={confirmName}
                onChange={(event) => setConfirmName(event.currentTarget.value)}
                autoFocus
                disabled={busy}
              />
              <Group justify="flex-end">
                <Button variant="default" onClick={close} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" color="red" loading={busy} disabled={confirmName !== target?.name}>
                  Delete device
                </Button>
              </Group>
            </>
          ) : (
            <>
              {target?.online && (
                <Alert color="yellow" title="Agent will disconnect">
                  Re-associating immediately disconnects the currently connected Agent.
                </Alert>
              )}
              <Text size="sm">This keeps the Device ID and Cloud resources, but revokes the old Agent token and creates a new one.</Text>
              <Group justify="flex-end">
                <Button variant="default" onClick={close} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" loading={busy}>
                  Re-associate
                </Button>
              </Group>
            </>
          )}
          {completedRotation && (
            <Group justify="flex-end">
              <Button onClick={close} disabled={busy}>
                Close
              </Button>
            </Group>
          )}
        </Stack>
      </form>
    </Modal>
  );
}

function Credential({ label, value }: { label: string; value: string }) {
  return (
    <Group gap="xs" wrap="nowrap">
      <Text size="sm">
        {label}: <Code>{value}</Code>
      </Text>
      <CopyButton value={value}>
        {({ copied, copy }) => (
          <Button
            size="compact-xs"
            variant="subtle"
            aria-label={`Copy ${label}`}
            onClick={copy}
            leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        )}
      </CopyButton>
    </Group>
  );
}
