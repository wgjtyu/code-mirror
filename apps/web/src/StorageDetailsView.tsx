import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, Group, Loader, ScrollArea, SegmentedControl, Stack, Text } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import { formatBytes } from "./formatBytes";
import { listCachedSessionMessageSummaries, type CachedSessionMessageSummary } from "./messageCacheDb";
import { useWebStore } from "./store";
import { formatLocalDateTime } from "./timeUtils";

type SortMode = "size" | "recent";

type StorageDetailsState = {
  available: boolean;
  items: CachedSessionMessageSummary[];
  loading: boolean;
};

const EMPTY_STATE: StorageDetailsState = { available: true, items: [], loading: true };

// StorageDetailsView 是设置里 Storage 卡片的二级明细页。它只读取缓存摘要，
// 展示每个会话的条数、空间、设备和最后写入时间。
export function StorageDetailsView({ onBack }: { onBack: () => void }) {
  const [state, setState] = useState<StorageDetailsState>(EMPTY_STATE);
  const [reloadToken, setReloadToken] = useState(0);
  const [sortMode, setSortMode] = useState<SortMode>("size");
  const devices = useWebStore((value) => value.devices);
  const sessions = useWebStore((value) => value.sessions);
  const sessionsByProjectKey = useWebStore((value) => value.sessionsByProjectKey);
  const sessionProjectIndex = useWebStore((value) => value.sessionProjectIndex);

  useEffect(() => {
    let cancelled = false;
    setState((previous) => ({ ...previous, loading: true }));
    void listCachedSessionMessageSummaries().then((result) => {
      if (!cancelled) setState({ ...result, loading: false });
    });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const deviceNames = useMemo(
    () => new Map(devices.map((device) => [device.id, device.name])),
    [devices],
  );
  const sessionTitles = useMemo(
    () => buildSessionTitles(sessions, sessionsByProjectKey, sessionProjectIndex),
    [sessionProjectIndex, sessions, sessionsByProjectKey],
  );
  const sortedItems = useMemo(() => {
    const items = [...state.items];
    items.sort((left, right) => (sortMode === "size"
      ? right.sizeBytes - left.sizeBytes
      : right.updatedAt - left.updatedAt));
    return items;
  }, [sortMode, state.items]);
  const totals = useMemo(
    () => state.items.reduce(
      (sum, item) => ({
        messages: sum.messages + item.messageCount,
        bytes: sum.bytes + item.sizeBytes,
      }),
      { messages: 0, bytes: 0 },
    ),
    [state.items],
  );

  return (
    <Stack gap="md">
      <Group justify="space-between" gap="sm" wrap="wrap">
        <Button
          aria-label="Back to storage"
          leftSection={<IconArrowLeft size={15} />}
          onClick={onBack}
          size="compact-sm"
          variant="subtle"
        >
          Back
        </Button>
        <Group gap="xs">
          <SegmentedControl
            aria-label="Sort storage details"
            data={[
              { label: "Size", value: "size" },
              { label: "Recent", value: "recent" },
            ]}
            onChange={(value) => setSortMode(value as SortMode)}
            size="xs"
            value={sortMode}
          />
          <Button
            loading={state.loading}
            onClick={() => setReloadToken((value) => value + 1)}
            size="compact-sm"
            variant="light"
          >
            Refresh
          </Button>
        </Group>
      </Group>

      <Group gap="xs">
        <Badge variant="light">{state.items.length} sessions</Badge>
        <Badge variant="light">{totals.messages} messages</Badge>
        <Badge variant="light">{formatBytes(totals.bytes)}</Badge>
      </Group>

      {state.loading ? (
        <Group gap="xs">
          <Loader size="sm" />
          <Text c="dimmed" size="sm">Reading cached sessions...</Text>
        </Group>
      ) : !state.available ? (
        <Text c="dimmed" size="sm">IndexedDB is not available in this browser.</Text>
      ) : sortedItems.length === 0 ? (
        <Text c="dimmed" size="sm">No cached sessions.</Text>
      ) : (
        <ScrollArea.Autosize mah={440} type="auto">
          <Stack gap="xs" pr="xs">
            {sortedItems.map((item) => (
              <Card key={item.key} data-testid="storage-detail-row" padding="sm" radius="md" withBorder>
                <Group align="flex-start" justify="space-between" gap="sm" wrap="nowrap">
                  <Stack gap={2} style={{ minWidth: 0 }}>
                    <Text fw={600} lineClamp={1} size="sm">
                      {sessionTitles.get(item.sessionId) || item.sessionId || "Session"}
                    </Text>
                    <Text c="dimmed" lineClamp={1} size="xs">
                      {deviceNames.get(item.deviceId) || item.deviceId || "Unknown device"}
                    </Text>
                  </Stack>
                  <Stack align="flex-end" gap={2}>
                    <Text fw={600} size="sm">{formatBytes(item.sizeBytes)}</Text>
                    <Text c="dimmed" size="xs">{item.messageCount} messages</Text>
                  </Stack>
                </Group>
                {item.updatedAt > 0 && (
                  <Text c="dimmed" mt={4} size="xs">
                    Updated {formatLocalDateTime(item.updatedAt)}
                  </Text>
                )}
              </Card>
            ))}
          </Stack>
        </ScrollArea.Autosize>
      )}

      <Text c="dimmed" size="xs">
        Cached size approximates serialized message JSON and excludes IndexedDB overhead.
      </Text>
    </Stack>
  );
}

function buildSessionTitles(
  sessions: Array<{ id: string; title?: string }>,
  sessionsByProjectKey: Record<string, Array<{ id: string; title?: string }>>,
  sessionProjectIndex: Record<string, { title?: string }>,
) {
  const titles = new Map<string, string>();
  const add = (id: string | undefined, title: string | undefined) => {
    const normalized = title?.trim();
    if (id && normalized && !titles.has(id)) titles.set(id, normalized);
  };
  for (const session of sessions) add(session.id, session.title);
  for (const group of Object.values(sessionsByProjectKey)) {
    for (const session of group) add(session.id, session.title);
  }
  for (const [key, info] of Object.entries(sessionProjectIndex)) {
    add(key, info.title);
    const separator = key.indexOf(":");
    if (separator < 0) continue;
    try {
      add(decodeURIComponent(key.slice(separator + 1)), info.title);
    } catch {
      // 索引键可能包含旧格式；保留原始键即可。
    }
  }
  return titles;
}
