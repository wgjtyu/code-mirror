import { ActionIcon, Menu, Text, Tooltip } from "@mantine/core";
import {
  IconArchive,
  IconDots,
  IconRefresh,
  IconRestore,
  IconShare3,
  IconStar,
  IconStarFilled,
  IconTrash,
} from "@tabler/icons-react";
import { Session } from "./api";
import { formatCalendarTime } from "./timeUtils";

export function SessionActivity({ session }: { session: Session }) {
  const label = formatCalendarTime(session.lastActivityTime);
  if (!label || !session.lastActivityTime) return null;
  return (
    <Text
      component="time"
      className="session-activity"
      dateTime={new Date(session.lastActivityTime).toISOString()}
      aria-label={`Last activity ${label}`}
      size="xs"
    >
      {label}
    </Text>
  );
}

export function SessionPreferenceActions({
  session,
  disabled,
  mobile,
  compact = false,
  onPreferenceChange,
  onDeleteSession,
  deleteDisabled,
  deletePending,
  onShareSession,
  onRegenerateSessionTitle,
  regeneratePending = false,
}: {
  session: Session;
  disabled?: boolean;
  mobile?: boolean;
  // 移动端卡片空间紧张：把星标、分享、重命名一起收进溢出菜单，
  // 右侧只保留一个操作入口，给标题留出足够宽度。
  compact?: boolean;
  onPreferenceChange?: (
    session: Session,
    state: "normal" | "starred" | "archived",
  ) => void;
  onDeleteSession?: (session: Session) => void;
  deleteDisabled?: boolean;
  deletePending?: boolean;
  onShareSession?: (session: Session) => void;
  onRegenerateSessionTitle?: (session: Session) => void;
  regeneratePending?: boolean;
}) {
  const showStarButton = Boolean(onPreferenceChange) && !compact;
  const showMenu = Boolean(
    onPreferenceChange ||
      onDeleteSession ||
      onShareSession ||
      onRegenerateSessionTitle,
  );
  if (!showStarButton && !showMenu) return null;
  const starred = session.preferenceState === "starred";
  const archived = session.preferenceState === "archived";
  const name = session.title || session.id;
  const starLabel = `${starred ? "Unstar" : "Star"} session ${name}`;
  const archiveLabel = archived ? "Restore" : "Archive";
  // 菜单项只展示动作名，会话名保留在 aria-label 中供读屏区分。
  const deleteLabel = deletePending
    ? "Deleting session…"
    : deleteDisabled
      ? "Stop the session before deleting"
      : "Delete";
  const regenerateLabel = regeneratePending
    ? "Regenerating name…"
    : "Regenerate name";
  const size = mobile ? "lg" : "sm";
  return (
    <>
      {showStarButton && onPreferenceChange && (
        <Tooltip
          label={starLabel}
          openDelay={300}
          withArrow
        >
          <ActionIcon
            size={size}
            variant="subtle"
            className={`session-star-action${starred ? " starred" : ""}`}
            aria-label={starLabel}
            aria-pressed={starred}
            disabled={disabled}
            loading={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onPreferenceChange(session, starred ? "normal" : "starred");
            }}
          >
            {starred ? <IconStarFilled size={16} /> : <IconStar size={16} />}
          </ActionIcon>
        </Tooltip>
      )}
      {showMenu && (
        <Menu shadow="md" width={180} position="bottom-end">
          <Menu.Target>
            <ActionIcon
              size={size}
              variant="subtle"
              className="session-overflow-action"
              aria-label={`Session menu for ${name}`}
              disabled={disabled || deletePending}
              loading={deletePending}
              onClick={(event) => event.stopPropagation()}
            >
              <IconDots size={16} />
            </ActionIcon>
          </Menu.Target>
          <Menu.Dropdown onClick={(event) => event.stopPropagation()}>
            {compact && onPreferenceChange && (
              <Menu.Item
                aria-label={starLabel}
                leftSection={
                  starred ? <IconStarFilled size={15} /> : <IconStar size={15} />
                }
                onClick={() =>
                  onPreferenceChange(session, starred ? "normal" : "starred")
                }
              >
                {starred ? "Unstar" : "Star"}
              </Menu.Item>
            )}
            {onPreferenceChange && (
              <Menu.Item
                aria-label={`${archiveLabel} session ${name}`}
                leftSection={
                  archived ? <IconRestore size={15} /> : <IconArchive size={15} />
                }
                onClick={() =>
                  onPreferenceChange(session, archived ? "normal" : "archived")
                }
              >
                {archiveLabel}
              </Menu.Item>
            )}
            {onShareSession && (
              <Menu.Item
                aria-label={`Share session ${name}`}
                leftSection={<IconShare3 size={15} />}
                onClick={() => onShareSession(session)}
              >
                Share
              </Menu.Item>
            )}
            {onRegenerateSessionTitle && (
              <Menu.Item
                aria-label={`Regenerate session name for ${session.id}`}
                leftSection={<IconRefresh size={15} />}
                disabled={regeneratePending}
                onClick={() => onRegenerateSessionTitle(session)}
              >
                {regenerateLabel}
              </Menu.Item>
            )}
            {onDeleteSession && (
              <Menu.Item
                aria-label={`Delete session ${name}`}
                color="red"
                leftSection={<IconTrash size={15} />}
                disabled={deleteDisabled || deletePending}
                onClick={() => onDeleteSession(session)}
              >
                {deleteLabel}
              </Menu.Item>
            )}
          </Menu.Dropdown>
        </Menu>
      )}
    </>
  );
}
