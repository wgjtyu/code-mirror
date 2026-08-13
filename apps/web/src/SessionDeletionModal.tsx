import { Alert, Button, Code, Group, Modal, Stack, Text, TextInput } from "@mantine/core";
import { FormEvent, useEffect, useState } from "react";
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
  const { handleClose } = useMobileOverlay("session-deletion", opened, onClose);
  const [confirm, setConfirm] = useState("");
  useEffect(() => {
    setConfirm("");
  }, [target?.id]);
  const expected = target?.title?.trim() || target?.id || "";
  const confirmValue = confirm.trim();
  const confirmDisabled = !expected || confirmValue !== expected;
  function close() {
    if (!busy) {
      setConfirm("");
      handleClose();
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!confirmDisabled) onConfirm();
  };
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
      <form onSubmit={submit}>
        <Stack gap="md">
          {error && (
            <Alert color="red" title="Request failed">
              {error}
            </Alert>
          )}
          <Alert color="red" title="This permanently deletes Cloud data">
            <Text size="sm">
              This will permanently delete the session <Code>{target?.id}</Code> and
              any child sessions (sub-agents) it owns. Workspace files on the
              Agent are not deleted.
            </Text>
          </Alert>
          <Text size="sm">
            Type <Code>{expected}</Code> to confirm.
          </Text>
          <TextInput
            aria-label="Confirm session title"
            value={confirm}
            onChange={(event) => setConfirm(event.currentTarget.value)}
            autoFocus
            disabled={busy}
            placeholder={expected}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button
              type="submit"
              color="red"
              loading={busy}
              disabled={confirmDisabled}
            >
              Delete session
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
