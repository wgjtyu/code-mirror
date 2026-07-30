import { ActionIcon, Menu, Text, Tooltip } from "@mantine/core";
import {
  IconArchive,
  IconDots,
  IconRestore,
  IconStar,
  IconStarFilled,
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
}: {
  session: Session;
  disabled?: boolean;
  mobile?: boolean;
  onPreferenceChange?: (
    session: Session,
    state: "normal" | "starred" | "archived",
  ) => void;
}) {
  if (!onPreferenceChange) return null;
  const starred = session.preferenceState === "starred";
  const archived = session.preferenceState === "archived";
  const name = session.title || session.id;
  const starLabel = `${starred ? "Unstar" : "Star"} session ${name}`;
  const archiveLabel = `${archived ? "Restore" : "Archive"} session ${name}`;
  const size = mobile ? "lg" : "sm";
  return (
    <>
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
      <Menu shadow="md" width={150} position="bottom-end">
        <Menu.Target>
          <ActionIcon
            size={size}
            variant="subtle"
            className="session-overflow-action"
            aria-label={`Session menu for ${name}`}
            disabled={disabled}
            onClick={(event) => event.stopPropagation()}
          >
            <IconDots size={16} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown onClick={(event) => event.stopPropagation()}>
          <Menu.Item
            leftSection={
              archived ? <IconRestore size={15} /> : <IconArchive size={15} />
            }
            onClick={() =>
              onPreferenceChange(session, archived ? "normal" : "archived")
            }
          >
            {archiveLabel}
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </>
  );
}
