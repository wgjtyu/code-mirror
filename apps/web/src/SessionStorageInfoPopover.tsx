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

type SessionStorageInfo = {
  loading: boolean;
  pi?: PiSessionStorage;
  cache?: CachedSessionMessageStats;
  error?: string;
};

// SessionStorageInfoPopover 展示同一会话在 Pi 端和 Web IndexedDB 缓存中的
// 消息条数与占用空间。Pi 数据在每次打开时重新读取，避免显示过期的目录快照。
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
  const [info, setInfo] = useState<SessionStorageInfo>({ loading: false });

  useEffect(() => {
    if (!opened || !deviceId || !sessionId) return;
    let cancelled = false;
    setInfo({ loading: true });
    void (async () => {
      const [piResult, cacheResult] = await Promise.allSettled([
        piTextOnly ? getPiSession(deviceId, sessionId) : Promise.resolve(undefined),
        getCachedSessionMessageStats(sessionKey(deviceId, sessionId)),
      ]);
      if (cancelled) return;
      const pi = piResult.status === "fulfilled" && piResult.value
        ? {
            messageCount: normalizeCount(piResult.value.messageCount),
            sizeBytes: normalizeSize(piResult.value.sizeBytes),
          }
        : undefined;
      const cache = cacheResult.status === "fulfilled" ? cacheResult.value : undefined;
      setInfo({
        loading: false,
        pi,
        cache,
        error: piResult.status === "rejected" || cacheResult.status === "rejected"
          ? "Some session storage data is unavailable."
          : undefined,
      });
    })();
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
          {info.loading ? (
            <Group gap="xs">
              <Loader size="xs" />
              <Text c="dimmed" size="xs">Reading session storage...</Text>
            </Group>
          ) : (
            <>
              {piTextOnly && (
                <StorageSection
                  label="Pi"
                  messageCount={info.pi?.messageCount}
                  sizeBytes={info.pi?.sizeBytes}
                />
              )}
              <StorageSection
                available={info.cache?.available}
                label="Web cache"
                messageCount={info.cache?.messageCount}
                sizeBytes={info.cache?.sizeBytes}
              />
            </>
          )}
          {info.error && <Text c="red" size="xs">{info.error}</Text>}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

function StorageSection({
  available = true,
  label,
  messageCount,
  sizeBytes,
}: {
  available?: boolean;
  label: string;
  messageCount?: number;
  sizeBytes?: number;
}) {
  const countAvailable = available !== false && messageCount !== undefined;
  const sizeAvailable = available !== false && sizeBytes !== undefined;
  return (
    <Stack gap={4}>
      <Text c="dimmed" fw={700} size="xs" tt="uppercase">{label}</Text>
      <Group justify="space-between" gap="xs">
        <Text size="sm">Messages</Text>
        <Code>{countAvailable && messageCount !== undefined ? messageCount : "Unavailable"}</Code>
      </Group>
      <Group justify="space-between" gap="xs">
        <Text size="sm">Storage</Text>
        <Code>{sizeAvailable && sizeBytes !== undefined ? formatBytes(sizeBytes) : "Unavailable"}</Code>
      </Group>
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
