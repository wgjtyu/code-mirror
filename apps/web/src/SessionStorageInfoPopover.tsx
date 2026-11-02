import { useEffect, useState } from "react";
import { ActionIcon, Code, Group, Loader, Popover, Stack, Text } from "@mantine/core";
import { IconInfoCircle } from "@tabler/icons-react";
import { getPiSession } from "./api";
import { formatBytes } from "./formatBytes";
import { getCachedSessionMessageStats, type CachedSessionMessageStats } from "./messageCacheDb";
import { sessionKey } from "./sessionKeys";

type PiSessionStorage = {
  messageCount: number;
  sizeBytes?: number;
};

type Loadable<T> = {
  loading: boolean;
  value?: T;
  error?: boolean;
};

type SessionStorageInfo = {
  pi: Loadable<PiSessionStorage>;
  cache: Loadable<CachedSessionMessageStats>;
};

// SessionStorageInfoPopover 展示同一会话在 Pi 端和 Web IndexedDB 缓存中的
// 消息条数与占用空间。Pi 数据在每次打开时重新读取，避免显示过期的目录快照。
// Web 缓存与 Pi 请求互相独立：缓存先返回时立即展示，不等待 Pi。
export function SessionStorageInfoPopover({
  deviceId,
  piTextOnly = true,
  sessionId,
}: {
  deviceId: string;
  piTextOnly?: boolean;
  sessionId?: string;
}) {
  const [opened, setOpened] = useState(false);
  const [info, setInfo] = useState<SessionStorageInfo>({
    pi: { loading: false },
    cache: { loading: false },
  });

  useEffect(() => {
    if (!opened || !deviceId || !sessionId) return;
    let cancelled = false;
    setInfo({
      pi: { loading: piTextOnly },
      cache: { loading: true },
    });

    void getCachedSessionMessageStats(sessionKey(deviceId, sessionId)).then(
      (cache) => {
        if (cancelled) return;
        setInfo((current) => ({ ...current, cache: { loading: false, value: cache } }));
      },
      () => {
        if (cancelled) return;
        setInfo((current) => ({ ...current, cache: { loading: false, error: true } }));
      },
    );

    if (piTextOnly) {
      void getPiSession(deviceId, sessionId).then(
        (session) => {
          if (cancelled) return;
          const pi = session
            ? {
                messageCount: normalizeCount(session.messageCount),
                sizeBytes: normalizeSize(session.sizeBytes),
              }
            : undefined;
          setInfo((current) => ({ ...current, pi: { loading: false, value: pi } }));
        },
        () => {
          if (cancelled) return;
          setInfo((current) => ({ ...current, pi: { loading: false, error: true } }));
        },
      );
    }

    return () => {
      cancelled = true;
    };
  }, [deviceId, opened, piTextOnly, sessionId]);

  if (!sessionId) return null;

  return (
    <Popover
      opened={opened}
      onChange={setOpened}
      position="bottom-start"
      shadow="md"
      width={300}
      withArrow
    >
      <Popover.Target>
        <ActionIcon
          aria-label="Session storage information"
          className="session-storage-info-action"
          color="gray"
          size="sm"
          variant="subtle"
          onClick={() => setOpened((value) => !value)}
        >
          <IconInfoCircle size={16} stroke={1.8} />
        </ActionIcon>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap="sm">
          <Text fw={700} size="sm">Session storage</Text>
          {piTextOnly && (
            <StorageSection
              label="Pi"
              loading={info.pi.loading}
              messageCount={info.pi.value?.messageCount}
              sizeBytes={info.pi.value?.sizeBytes}
            />
          )}
          <StorageSection
            available={info.cache.value?.available}
            label="Web cache"
            loading={info.cache.loading}
            messageCount={info.cache.value?.messageCount}
            sizeBytes={info.cache.value?.sizeBytes}
          />
          {(info.pi.error || info.cache.error) && (
            <Text c="red" size="xs">Some session storage data is unavailable.</Text>
          )}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

function StorageSection({
  available = true,
  label,
  loading = false,
  messageCount,
  sizeBytes,
}: {
  available?: boolean;
  label: string;
  loading?: boolean;
  messageCount?: number;
  sizeBytes?: number;
}) {
  const countAvailable = available !== false && messageCount !== undefined;
  const sizeAvailable = available !== false && sizeBytes !== undefined;
  return (
    <Stack gap={4}>
      <Text c="dimmed" fw={700} size="xs" tt="uppercase">{label}</Text>
      {loading ? (
        <Group gap="xs">
          <Loader size="xs" />
          <Text c="dimmed" size="xs">Reading...</Text>
        </Group>
      ) : (
        <>
          <Group justify="space-between" gap="xs">
            <Text size="sm">Messages</Text>
            <Code>{countAvailable && messageCount !== undefined ? messageCount : "Unavailable"}</Code>
          </Group>
          <Group justify="space-between" gap="xs">
            <Text size="sm">Storage</Text>
            <Code>{sizeAvailable && sizeBytes !== undefined ? formatBytes(sizeBytes) : "Unavailable"}</Code>
          </Group>
        </>
      )}
    </Stack>
  );
}

function normalizeCount(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function normalizeSize(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}
