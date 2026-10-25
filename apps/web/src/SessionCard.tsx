import { ActionIcon, Card, Code, Group, Text, Tooltip } from "@mantine/core";
import { useClipboard } from "@mantine/hooks";
import { IconRefresh, IconShare3 } from "@tabler/icons-react";
import { ResourceAccessRole, Session } from "./api";
import { canDeleteSession, canOperate, canShare } from "./accessRoles";
import { SessionStatusBadge } from "./SessionStatusBadge";
import { SessionCardStatus } from "./sessionCardStatus";
import {
  SessionActivity,
  SessionPreferenceActions,
} from "./SessionPreferenceActions";

type SessionCardProps = {
  session: Session;
  selected: boolean;
  accessRole?: ResourceAccessRole;
  status?: SessionCardStatus | null;
  recentlyIdle?: boolean;
  archived?: boolean;
  preferencePending?: boolean;
  deletePending?: boolean;
  deleteDisabled?: boolean;
  regenerating?: boolean;
  onLoadMessages: (session: Session) => void;
  onPreferenceChange?: (
    session: Session,
    state: "normal" | "starred" | "archived",
  ) => void;
  onShareSession?: (session: Session) => void;
  onRegenerateSessionTitle?: (session: Session) => void;
  onDeleteSession?: (session: Session) => void;
};

export function SessionCard({
  session,
  selected,
  accessRole,
  status,
  recentlyIdle = false,
  archived = false,
  preferencePending = false,
  deletePending = false,
  deleteDisabled = false,
  regenerating = false,
  onLoadMessages,
  onPreferenceChange,
  onShareSession,
  onRegenerateSessionTitle,
  onDeleteSession,
}: SessionCardProps) {
  const hasPreferenceActions = Boolean(
    onPreferenceChange || (onDeleteSession && canDeleteSession(accessRole)),
  );
  const showShareAction =
    !archived && Boolean(onShareSession) && canShare(accessRole);
  const showRegenerateAction =
    !archived &&
    Boolean(onRegenerateSessionTitle) &&
    canOperate(accessRole) &&
    Boolean(session.id);
  const className = [
    "select-card",
    "session-card",
    selected ? "active" : "",
    !archived && accessRole ? `role-${accessRole}` : "",
    archived ? "archived" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Card data-session-key={session.id} className={className} withBorder>
      {!archived && accessRole && (
        <span className="session-role-watermark" aria-hidden="true">
          {accessRole}
        </span>
      )}
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <button
          type="button"
          className="session-card-main-button"
          onClick={() => onLoadMessages(session)}
        >
          <Group gap={6} wrap="nowrap" className="session-card-title-group">
            <Text className="session-card-title" fw={700}>
              {session.title || "Untitled session"}
            </Text>
            <SessionActivity session={session} />
            {recentlyIdle && (
              <span
                className="idle-notice-dot"
                aria-label="Recently idle"
                title="Recently idle"
              />
            )}
          </Group>
          <SessionIdChip sessionId={session.id} />
        </button>
        <div className="session-card-side-actions">
          {(status || hasPreferenceActions) && (
            <div className="session-card-side-row">
              {status && <SessionStatusBadge status={status} />}
              <SessionPreferenceActions
                session={session}
                disabled={preferencePending}
                onPreferenceChange={onPreferenceChange}
                onDeleteSession={
                  onDeleteSession && canDeleteSession(accessRole)
                    ? onDeleteSession
                    : undefined
                }
                deletePending={deletePending}
                deleteDisabled={deleteDisabled}
              />
            </div>
          )}
          {(showShareAction || showRegenerateAction) && (
            <div className="session-card-side-row">
              {showShareAction && onShareSession && (
                <Tooltip label="Share session" openDelay={300} withArrow>
                  <ActionIcon
                    size="sm"
                    variant="subtle"
                    className="resource-share-button"
                    aria-label={`Share session ${session.title || session.id}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onShareSession(session);
                    }}
                  >
                    <IconShare3 size={16} stroke={2} />
                  </ActionIcon>
                </Tooltip>
              )}
              {showRegenerateAction && onRegenerateSessionTitle && (
                <Tooltip
                  label="Regenerate session name"
                  openDelay={300}
                  withArrow
                >
                  <ActionIcon
                    size="sm"
                    variant="subtle"
                    aria-label={`Regenerate session name for ${session.id}`}
                    loading={regenerating}
                    onClick={(event) => {
                      event.stopPropagation();
                      onRegenerateSessionTitle(session);
                    }}
                  >
                    <IconRefresh size={16} stroke={2} />
                  </ActionIcon>
                </Tooltip>
              )}
            </div>
          )}
        </div>
      </Group>
    </Card>
  );
}

function SessionIdChip({ sessionId }: { sessionId: string }) {
  const clipboard = useClipboard({ timeout: 1600 });
  const copied = clipboard.copied;
  const failed = Boolean(clipboard.error);
  return (
    <Tooltip
      events={{ hover: true, focus: true, touch: true }}
      label={
        failed
          ? "Copy failed, retry"
          : copied
            ? "Copied to clipboard"
            : "Click to copy session ID"
      }
      openDelay={300}
      withArrow
    >
      <Code
        aria-label={`Copy session ID ${sessionId}`}
        className="session-card-id"
        data-copied={copied ? "true" : undefined}
        data-copy-failed={failed ? "true" : undefined}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          clipboard.copy(sessionId);
        }}
      >
        {copied ? "Copied" : sessionId}
      </Code>
    </Tooltip>
  );
}
