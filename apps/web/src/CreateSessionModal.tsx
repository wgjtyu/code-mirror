import { useEffect, useState } from "react";
import {
  Button,
  Group,
  Modal,
  Radio,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import type { SessionBackend } from "./sessionBackend";

type CreateSessionModalProps = {
  opened: boolean;
  busy?: boolean;
  projectLabel?: string;
  availableBackends?: string[] | null;
  availabilityLoading?: boolean;
  onClose: () => void;
  onCreate: (backend: SessionBackend, title: string) => void;
};

// 创建会话时选择后端。后端是会话属性，创建后不可修改（ADR-0163）。
export function CreateSessionModal({
  opened,
  busy = false,
  projectLabel = "",
  availableBackends = null,
  availabilityLoading = false,
  onClose,
  onCreate,
}: CreateSessionModalProps) {
  const [backend, setBackend] = useState<SessionBackend>("pi");
  const [title, setTitle] = useState("");

  const backendAvailable = (id: SessionBackend) =>
    availableBackends === null || availableBackends.includes(id);
  const piAvailable = backendAvailable("pi");
  const agyAvailable = backendAvailable("agy");
  const codexAvailable = backendAvailable("codex");

  useEffect(() => {
    if (opened) {
      setBackend("pi");
      setTitle("");
    }
  }, [opened]);

  return (
    <Modal
      opened={opened}
      onClose={busy ? () => undefined : onClose}
      title="New session"
      centered
    >
      <Stack gap="md">
        {projectLabel && (
          <Text size="sm" c="dimmed">
            Project: {projectLabel}
          </Text>
        )}
        <Radio.Group
          label="Backend"
          value={backend}
          onChange={(value) => setBackend(value as SessionBackend)}
        >
          <Stack gap="xs" mt="xs">
            <Radio
              value="pi"
              disabled={!piAvailable}
              label="Pi"
              description="Local Pi SDK runtime. Supports forks and model catalog."
            />
            <Radio
              value="agy"
              disabled={!agyAvailable}
              label="Antigravity"
              description="Google Antigravity CLI. Uses your signed-in plan and quota."
            />
            <Radio
                value="codex"
                disabled={!codexAvailable}
                label="Codex"
                description="OpenAI Codex CLI. Supports images, forks, and session approvals."
            />
          </Stack>
        </Radio.Group>
        {availabilityLoading && (
          <Text size="xs" c="dimmed">
            Checking available backends…
          </Text>
        )}
        {availableBackends !== null && !agyAvailable && (
          <Text size="xs" c="dimmed">
            Antigravity is not available on this device. Install and sign in to
            `agy` to enable it.
          </Text>
        )}
        {availableBackends !== null && !codexAvailable && (
            <Text size="xs" c="dimmed">
                Codex is not available on this device. Install and sign in to
                `codex` (`codex login`) to enable it.
            </Text>
        )}
        <TextInput
          label="Title"
          placeholder="Optional"
          value={title}
          onChange={(event) => setTitle(event.currentTarget.value)}
          maxLength={256}
        />
        <Group justify="flex-end" gap="sm">
          <Button variant="subtle" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            loading={busy}
            onClick={() => onCreate(backend, title.trim())}
          >
            Create
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
