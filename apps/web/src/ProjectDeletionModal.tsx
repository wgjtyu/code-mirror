import { Alert, Button, Code, Group, Modal, Stack, Text } from "@mantine/core";
import { ProjectDeletionState } from "./useProjectDeletion";
import { useMobileOverlay } from "./useMobileOverlayHistory";

type Props = {
    state: ProjectDeletionState;
    onClose: () => void;
    onConfirm: () => void;
};

export function ProjectDeletionModal({ state, onClose, onConfirm }: Props) {
    const { target, busy, error } = state;
    const opened = Boolean(target);
    const { handleClose } = useMobileOverlay("project-deletion", opened, onClose);
    function close() {
        if (!busy) handleClose();
    }
    return (
        <Modal
            opened={opened}
            onClose={close}
            centered
            closeOnClickOutside={!busy}
            closeOnEscape={!busy}
            withCloseButton={!busy}
            title="Delete project"
            closeButtonProps={{ "aria-label": "Close project deletion dialog" }}
        >
            <Stack gap="md">
                {error && (
                    <Alert color="red" title="Request failed">
                        {error}
                    </Alert>
                )}
                <Alert color="red" title="This permanently deletes project data">
                    <Text size="sm">
                        This deletes the OpenCode project <Code>{target?.directory || target?.name}</Code>,
                        all of its sessions and child sessions, project and session shares,
                        preferences, push watches, and notifications. Workspace files on the
                        Agent are not deleted.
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
                        Delete project
                    </Button>
                </Group>
            </Stack>
        </Modal>
    );
}
