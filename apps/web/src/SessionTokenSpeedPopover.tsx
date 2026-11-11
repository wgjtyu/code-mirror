import { useMemo, useState } from "react";
import { Badge, Group, Popover, ScrollArea, Stack, Text } from "@mantine/core";
import { MessageBundle } from "./api";
import { formatTokenCount } from "./contextUsage";
import { sessionPiTokenSpeed } from "./piEvent";
import { formatLocalTime } from "./timeUtils";

// SessionTokenSpeedPopover 展示会话的平均生成速度。点击徽章展开每轮助手消息的
// 输出 token 与实测速度；没有可用指标时不渲染徽章。
export function SessionTokenSpeedPopover({ messages }: { messages: MessageBundle[] }) {
  const [opened, setOpened] = useState(false);
  // 父组件会因输入草稿等无关状态频繁重渲染，统计只依赖消息列表。
  const stats = useMemo(() => sessionPiTokenSpeed(messages), [messages]);
  if (!stats) return null;
  // 最新一轮排在最前，长会话无需滚动到底部才能看到当前速度。
  const rows = stats.turns.map((turn, index) => ({ turn, number: index + 1 })).reverse();
  return (
    <Popover opened={opened} onChange={setOpened} position="bottom-start" shadow="md" width={320} withArrow>
      <Popover.Target>
        <Badge
          className="chat-token-speed chat-token-speed-trigger"
          color="gray"
          component="button"
          type="button"
          variant="light"
          aria-expanded={opened}
          aria-haspopup="dialog"
          aria-label={`Session average token speed ${formatTokenSpeed(stats.tokensPerSecond)} tokens per second across ${stats.turns.length} turns. Show details`}
          onClick={() => setOpened((value) => !value)}
        >
          avg {formatTokenSpeed(stats.tokensPerSecond)} tok/s
        </Badge>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap="xs">
          <Stack gap={2}>
            <Text fw={700} size="sm">Token speed</Text>
            <Text c="dimmed" size="xs">
              Session average {stats.tokensPerSecond.toFixed(1)} tok/s · {stats.turns.length} turns · {formatTokenCount(stats.outputTokens)} output tokens
            </Text>
          </Stack>
          <ScrollArea.Autosize mah={260} type="auto" offsetScrollbars>
            <Stack gap={0}>
              {rows.map(({ turn, number }) => {
                const completedAt = turn.completedAt === undefined ? "" : formatLocalTime(turn.completedAt, { seconds: true });
                return (
                  <Group key={turn.messageId} className="token-speed-row" gap="md" justify="space-between" wrap="nowrap">
                    <Text c="dimmed" size="xs">Turn {number}</Text>
                    <Stack align="flex-end" gap={0}>
                      <Text className="token-speed-value" size="xs">
                        {formatTokenCount(turn.outputTokens)} tokens · {formatTokenSpeed(turn.tokensPerSecond)} tok/s
                      </Text>
                      {completedAt && <Text c="dimmed" size="xs">Completed {completedAt}</Text>}
                    </Stack>
                  </Group>
                );
              })}
            </Stack>
          </ScrollArea.Autosize>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

function formatTokenSpeed(value: number) {
  // 流式速度每次快照都会变化，10 tok/s 以上取整避免徽章抖动。
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1);
}
