import { Alert, Button, Code, Group, Modal, Stack, Text } from "@mantine/core";
import { isValidPiSessionId } from "./api";
import { SessionDeletionState } from "./useSessionDeletion";
import { useMobileOverlay } from "./useMobileOverlayHistory";

type Props = {
  state: SessionDeletionState;
  onClose: () => void;
  onConfirm: () => void;
};

export function SessionDeletionModal({ state, onClose, onConfirm }: Props) {
  const { target, busy, error } = state;
  const opened = Boolean(target);
  const piSession = isValidPiSessionId(target?.id);
  const { handleClose } = useMobileOverlay("session-deletion", opened, onClose);
  function close() {
    if (!busy) {
      handleClose();
    }
  }
  return (
    <Modal
      opened={opened}
      onClose={close}
      centered
      closeOnClickOutside={!busy}
      closeOnEscape={!busy}
      withCloseButton={!busy}
      title="Delete session"
      closeButtonProps={{ "aria-label": "Close session deletion dialog" }}
    >
      <Stack gap="md">
        {error && (
          <Alert color="red" title="Request failed">
            {error}
          </Alert>
        )}
        <Alert color="red" title={piSession ? "This closes the Pi session" : "This permanently deletes Cloud data"}>
          <Text size="sm">
            {piSession ? (
              <>This will close and remove the session <Code>{target?.id}</Code> from Code Mirror. Workspace files are not deleted.</>
            ) : (
              <>This will permanently delete the session <Code>{target?.id}</Code> and any child sessions (sub-agents) it owns. Workspace files on the Agent are not deleted.</>
            )}
          </Text>
        </Alert>
        <Group justify="flex-end">
          <Button variant="default" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            color="red"
            loading={busy}
            disabled={busy}
            onClick={onConfirm}
          >
            Delete session
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
