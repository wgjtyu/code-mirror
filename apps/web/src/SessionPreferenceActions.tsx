import { ActionIcon, Menu, Text, Tooltip } from "@mantine/core";
import {
  IconArchive,
  IconDots,
  IconRestore,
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
  onPreferenceChange,
  onDeleteSession,
  deleteDisabled,
  deletePending,
}: {
  session: Session;
  disabled?: boolean;
  mobile?: boolean;
  onPreferenceChange?: (
    session: Session,
    state: "normal" | "starred" | "archived",
  ) => void;
  onDeleteSession?: (session: Session) => void;
  deleteDisabled?: boolean;
  deletePending?: boolean;
}) {
  const showActions = onPreferenceChange || onDeleteSession;
  if (!showActions) return null;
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
  const size = mobile ? "lg" : "sm";
  return (
    <>
      {onPreferenceChange && (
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
      {(onPreferenceChange || onDeleteSession) && (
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