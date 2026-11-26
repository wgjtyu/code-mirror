import { ActionIcon, Badge, Card, Group, Text, Tooltip } from "@mantine/core";
import { useClipboard } from "@mantine/hooks";
import {
  IconCheck,
  IconCopy,
  IconRefresh,
  IconShare3,
} from "@tabler/icons-react";
import { ResourceAccessRole, Session } from "./api";
import { canDeleteSession, canOperate, canShare } from "./accessRoles";
import { SessionStatusBadge } from "./SessionStatusBadge";
import {
  normalizeSessionBackend,
  sessionBackendColor,
  sessionBackendLabel,
} from "./sessionBackend";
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
  const showShareAction =
    !archived && Boolean(onShareSession) && canShare(accessRole);
  // Antigravity 自动生成标题，不提供重命名或重新生成入口（ADR-0163）。
  const showRegenerateAction =
    normalizeSessionBackend(session.backend) === "pi" &&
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
      <button
        type="button"
        className="session-card-open-overlay"
        aria-label={`Open session ${session.title || session.id}`}
        onClick={() => onLoadMessages(session)}
      />
      <div className="session-card-body">
        <div className="session-card-header">
          <Group gap={6} wrap="nowrap" className="session-card-title-group">
            <Text className="session-card-title" fw={700}>
              {session.title || "Untitled session"}
            </Text>
            <Badge
              className="session-backend-badge"
              color={sessionBackendColor(session.backend)}
              size="xs"
              variant="light"
            >
              {sessionBackendLabel(session.backend)}
            </Badge>
            {recentlyIdle && (
              <span
                className="idle-notice-dot"
                aria-label="Recently idle"
                title="Recently idle"
              />
            )}
          </Group>
          {status && <SessionStatusBadge status={status} />}
        </div>
        <div className="session-card-footer">
          <SessionActivity session={session} />
          <div className="session-card-actions">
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
            <CopySessionIdButton sessionId={session.id} />
          </div>
        </div>
      </div>
    </Card>
  );
}

function CopySessionIdButton({ sessionId }: { sessionId: string }) {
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
            : "Copy session ID"
      }
      openDelay={300}
      withArrow
    >
      <ActionIcon
        size="sm"
        variant="subtle"
        className="session-copy-id-action"
        aria-label={`Copy session ID ${sessionId}`}
        data-copied={copied ? "true" : undefined}
        data-copy-failed={failed ? "true" : undefined}
        onClick={(event) => {
          event.stopPropagation();
          clipboard.copy(sessionId);
        }}
      >
        {copied ? (
          <IconCheck size={16} stroke={2} />
        ) : (
          <IconCopy size={16} stroke={2} />
        )}
      </ActionIcon>
    </Tooltip>
  );
}
