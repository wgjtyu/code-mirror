import { ActionIcon, Badge, Box, Button, Card, Group, Popover, ScrollArea, Stack, Text } from "@mantine/core";
import { IconBell } from "@tabler/icons-react";
import { NotificationHistoryItem } from "./store";

export function NavbarNotificationsPopover({
  notifications,
  unreadCount,
  onClear,
  onOpen,
  compact = false,
}: {
  notifications: NotificationHistoryItem[];
  unreadCount: number;
  onClear: () => void;
  onOpen: () => void;
  compact?: boolean;
}) {
  const count = notifications.length;
  const displayCount = unreadCount > 0 ? unreadCount : count;
  return (
    <Popover width={420} position="bottom-end" shadow="xl" withArrow transitionProps={{ duration: 0 }} onChange={(opened) => { if (opened) onOpen(); }}>
      <Popover.Target>
        {compact ? (
          <ActionIcon aria-label={`Notifications (${displayCount})`} className="navbar-icon-button" variant="light" color={unreadCount > 0 ? "orange" : "green"} size="lg">
            <IconBell size={20} stroke={2.2} />
            {displayCount > 0 && <Badge className="navbar-icon-badge" color={unreadCount > 0 ? "orange" : "green"} size="xs" variant="filled">{displayCount}</Badge>}
          </ActionIcon>
        ) : (
          <Button variant="light" color={unreadCount > 0 ? "orange" : "green"}>Notifications ({displayCount})</Button>
        )}
      </Popover.Target>
      <Popover.Dropdown className="navbar-notifications-dropdown">
        <Group justify="space-between" mb="md" gap="xs">
          <Box>
            <Text fw={900}>Notifications</Text>
            <Text size="xs" c="dimmed">Latest local notification history</Text>
          </Box>
          <Button size="xs" variant="light" disabled={count === 0} onClick={onClear}>Clear</Button>
        </Group>
        {count === 0 ? (
          <div className="empty-state compact">
            <strong>No notifications yet</strong>
            <span>Task, permission, and system notices will appear here.</span>
          </div>
        ) : (
          <ScrollArea.Autosize mah={520} type="auto" offsetScrollbars>
            <Stack gap="xs">
              {notifications.map((item) => (
                <Card key={item.id} className="notification-history-card" withBorder>
                  <Group justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
                    <Box>
                      <Group gap="xs" mb={4}>
                        {item.color && <Badge color={item.color} variant="light" size="xs">{item.color}</Badge>}
                        <Text fw={800} size="sm">{item.title}</Text>
                      </Group>
                      {item.message && <Text size="sm">{item.message}</Text>}
                    </Box>
                    <Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>{formatTime(item.createdAt)}</Text>
                  </Group>
                </Card>
              ))}
            </Stack>
          </ScrollArea.Autosize>
        )}
      </Popover.Dropdown>
    </Popover>
  );
}

function formatTime(value: number) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
