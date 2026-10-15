import { useMemo, useState } from "react";
import { ActionIcon, Badge, Box, Button, Card, Group, Popover, ScrollArea, Stack, Text, UnstyledButton } from "@mantine/core";
import { IconBell, IconTrash } from "@tabler/icons-react";
import { NotificationHistoryItem, SessionProjectInfo } from "./store";
import { resolveNotificationDisplayText, NotificationDisplayText } from "./notificationDisplay";
import { formatCalendarTime } from "./timeUtils";

const NOTIFICATION_PAGE_SIZE = 50;

export type NavbarNotificationsContentProps = {
  notifications: NotificationHistoryItem[];
  unreadCount: number;
  onClear: () => void;
  onDeleteNotification: (notificationID: string) => void;
  onOpen: () => void;
  onOpenNotification?: (item: NotificationHistoryItem) => void;
  onItemActivated?: () => void;
  showHeader?: boolean;
    // 展示时按会话 id 解析最新会话名所需的索引（可选；缺省时保留冻结文本）。
    sessionProjectIndex?: Record<string, SessionProjectInfo>;
    sessionTitles?: Record<string, string>;
};

export function NavbarNotificationsContent({
  notifications,
  unreadCount,
  onClear,
  onDeleteNotification,
  onOpen,
  onOpenNotification,
  onItemActivated,
  showHeader = true,
    sessionProjectIndex,
    sessionTitles,
}: NavbarNotificationsContentProps) {
  const [visibleCount, setVisibleCount] = useState(NOTIFICATION_PAGE_SIZE);
  const isPriority = (item: NotificationHistoryItem) => item.color === "orange" || item.color === "red";
  const visibleNotifications = useMemo(() => {
    const priorityIds = new Set(notifications.filter(isPriority).map((item) => item.id));
    const visibleRegularIds = new Set(notifications.filter((item) => !isPriority(item)).slice(0, visibleCount).map((item) => item.id));
    return notifications.filter((item) => priorityIds.has(item.id) || visibleRegularIds.has(item.id));
  }, [notifications, visibleCount]);
  const totalRegular = notifications.filter((item) => !isPriority(item)).length;
  const visibleRegular = visibleNotifications.filter((item) => !isPriority(item)).length;
  const hiddenRegularCount = totalRegular - visibleRegular;
  const hasMore = hiddenRegularCount > 0;
  const count = notifications.length;

  return (
    <Stack gap="md" className="notifications-content-stack">
      {showHeader && (
        <Group justify="space-between" gap="xs" className="notifications-content-header">
          <Box>
            <Text fw={900}>Notifications ({count})</Text>
            <Text size="xs" c="dimmed">Latest account-synced notifications</Text>
          </Box>
          <Button size="xs" variant="light" disabled={count === 0} onClick={onClear}>Clear</Button>
        </Group>
      )}
      {count === 0 ? (
        <div className="empty-state compact">
          <strong>No notifications yet</strong>
          <span>Task and system notices will appear here.</span>
        </div>
      ) : (
        <Stack gap="xs" className="notifications-content-list">
          {visibleNotifications.map((item) => {
            // 展示时按会话 id 解析最新会话名；aria-label 与正文保持同一份文本。
            const display = resolveNotificationDisplayText(item, { sessionProjectIndex, sessionTitles });
            return (
            <Card
              key={item.id}
              className={`notification-history-card ${notificationToneClass(item.color)}`}
              withBorder
            >
              <Group justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
                {item.target && onOpenNotification ? (
                  <UnstyledButton
                    className="notification-history-content"
                    onClick={() => { onOpenNotification(item); onItemActivated?.(); }}
                  >
                    <NotificationHistoryDetails item={item} display={display} />
                  </UnstyledButton>
                ) : (
                  <Box className="notification-history-content">
                    <NotificationHistoryDetails item={item} display={display} />
                  </Box>
                )}
                <ActionIcon
                  aria-label={`Delete notification: ${display.title}`}
                  color="red"
                  variant="subtle"
                  size="lg"
                  style={{ alignSelf: "flex-start" }}
                  onClick={() => onDeleteNotification(item.id)}
                >
                  <IconTrash size={17} />
                </ActionIcon>
              </Group>
            </Card>
            );
          })}
          {hasMore && (
            <Button
              variant="light"
              size="xs"
              onClick={() => setVisibleCount((current) => current + NOTIFICATION_PAGE_SIZE)}
              aria-label={`Load ${Math.min(NOTIFICATION_PAGE_SIZE, hiddenRegularCount)} more notifications`}
            >
              Load more ({hiddenRegularCount} remaining)
            </Button>
          )}
        </Stack>
      )}
    </Stack>
  );
}

export function NavbarNotificationsPopover({
  notifications,
  unreadCount,
  onClear,
  onDeleteNotification,
  onOpen,
  onOpenNotification,
  compact = false,
  sessionProjectIndex,
  sessionTitles,
}: NavbarNotificationsContentProps & { compact?: boolean }) {
  const [opened, setOpened] = useState(false);
  const count = notifications.length;
  const displayCount = unreadCount > 0 ? unreadCount : count;
  function toggleOpened() {
    setOpened((current) => {
      const next = !current;
      if (next) onOpen();
      return next;
    });
  }
  return (
    <Popover
      width={420}
      position="bottom-end"
      shadow="xl"
      withArrow
      transitionProps={{ duration: 0 }}
      opened={opened}
      onChange={(nextOpened) => {
        setOpened(nextOpened);
        if (nextOpened) onOpen();
      }}
    >
      <Popover.Target>
        {compact ? (
          <ActionIcon aria-label={`Notifications (${displayCount})`} className="navbar-icon-button" variant="light" color={unreadCount > 0 ? "orange" : "green"} size="lg" onClick={toggleOpened}>
            <IconBell size={20} stroke={2.2} />
            {displayCount > 0 && <Badge className="navbar-icon-badge" color={unreadCount > 0 ? "orange" : "green"} size="xs" variant="filled">{displayCount}</Badge>}
          </ActionIcon>
        ) : (
          <Button variant="light" color={unreadCount > 0 ? "orange" : "green"} onClick={toggleOpened}>Notifications ({displayCount})</Button>
        )}
      </Popover.Target>
      <Popover.Dropdown className="navbar-notifications-dropdown">
        <ScrollArea.Autosize mah={520} type="auto" offsetScrollbars>
          <NavbarNotificationsContent
            notifications={notifications}
            unreadCount={unreadCount}
            onClear={onClear}
            onDeleteNotification={onDeleteNotification}
            onOpen={onOpen}
            onOpenNotification={onOpenNotification}
            onItemActivated={() => setOpened(false)}
            sessionProjectIndex={sessionProjectIndex}
            sessionTitles={sessionTitles}
          />
        </ScrollArea.Autosize>
      </Popover.Dropdown>
    </Popover>
  );
}

function NotificationHistoryDetails({ item, display }: { item: NotificationHistoryItem; display: NotificationDisplayText }) {
  return (
    <Group justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
      <Box className="notification-history-details">
        <Text fw={800} size="sm" mb={4}>{display.title}</Text>
        {display.message && <Text size="sm">{display.message}</Text>}
      </Box>
      <Text size="xs" c="dimmed" style={{ flexShrink: 0, whiteSpace: "nowrap" }}>{formatCalendarTime(item.createdAt)}</Text>
    </Group>
  );
}

function notificationToneClass(color?: string) {
  if (color === "green") return "tone-green";
  if (color === "orange") return "tone-orange";
  if (color === "red") return "tone-red";
  return "tone-default";
}
