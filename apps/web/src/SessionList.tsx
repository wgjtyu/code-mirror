import { useEffect, useRef } from "react";
import {
  ActionIcon,
  Badge,
  Button,
  Card,
  Code,
  Group,
  Loader,
  Progress,
  ScrollArea,
  Stack,
  Text,
  Title,
  Tooltip,
} from "@mantine/core";
import { useClipboard } from "@mantine/hooks";
import {
  IconArrowLeft,
  IconPlus,
  IconRefresh,
  IconShare3,
} from "@tabler/icons-react";
import { Device, ResourceAccessRole, Session, logFrontend } from "./api";
import { PendingPermission, PendingQuestion } from "./store";
import { pendingCountForDeviceSession } from "./pending";
import { getSessionCardStatus } from "./sessionCardStatus";
import { SessionStatusBadge } from "./SessionStatusBadge";
import { SessionStatusType } from "./useOpencodeEvents";
import { canOperate, canShare } from "./accessRoles";
import {
  SessionActivity,
  SessionPreferenceActions,
} from "./SessionPreferenceActions";

function canDeleteSession(role: ResourceAccessRole | undefined) {
  return role === "owner" || role === "operator";
}

export function SessionList({
  activeDirectory,
  devicePendingPermissions,
  devicePendingQuestions,
  hasOlderSessions = false,
  incompleteActive = false,
  archivedCount = 0,
  archivedSessions = [],
  archivedExpanded = false,
  archivedLoading = false,
  hasOlderArchivedSessions = false,
  incompleteArchived = false,
  idleSessionIds,
  canCreateSession = false,
  createSessionBusy = false,
  loading,
  olderSessionsLoading = false,
  onLoadMoreSessions,
  onLoadMoreArchivedSessions,
  onToggleArchived,
  onPreferenceChange,
  preferencePendingSessionIds = new Set(),
  onBack,
    backLabel = "Back to projects",
  onLoadMessages,
  onCreateSession,
  onShareSession,
  onRegenerateSessionTitle,
  regeneratingSessionIds = new Set(),
  onDeleteSession,
  deletePendingSessionIds = new Set(),
  onVisibleSessionKeysChange,
  refreshing = false,
  selectedDevice,
  selectedSessionId,
  sessionAccessRoles,
  sessionRuntimeStatuses = {},
  sessions,
  title,
}: {
  activeDirectory: string;
  devicePendingPermissions: PendingPermission[];
  devicePendingQuestions: PendingQuestion[];
  hasOlderSessions?: boolean;
  incompleteActive?: boolean;
  archivedCount?: number;
  archivedSessions?: Session[];
  archivedExpanded?: boolean;
  archivedLoading?: boolean;
  hasOlderArchivedSessions?: boolean;
  incompleteArchived?: boolean;
  idleSessionIds?: Set<string>;
  canCreateSession?: boolean;
  createSessionBusy?: boolean;
  loading: boolean;
  olderSessionsLoading?: boolean;
  onLoadMoreSessions?: () => void;
  onLoadMoreArchivedSessions?: () => void;
  onToggleArchived?: () => void;
  onPreferenceChange?: (
    session: Session,
    state: "normal" | "starred" | "archived",
  ) => void;
  preferencePendingSessionIds?: Set<string>;
  onBack?: () => void;
    backLabel?: string;
  onLoadMessages: (session: Session) => void;
  onCreateSession?: () => void;
  onShareSession: (session: Session) => void;
  onRegenerateSessionTitle?: (session: Session) => void;
  regeneratingSessionIds?: Set<string>;
  onDeleteSession?: (session: Session) => void;
  deletePendingSessionIds?: Set<string>;
  onVisibleSessionKeysChange?: (keys: string[]) => void;
  refreshing?: boolean;
  selectedDevice?: Device;
  selectedSessionId: string;
  sessionAccessRoles: Record<string, ResourceAccessRole>;
  sessionRuntimeStatuses?: Record<string, SessionStatusType>;
  sessions: Session[];
  title?: string;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadMoreRequestedRef = useRef(false);
  const previousListStateRef = useRef({
    olderSessionsLoading,
    sessionCount: sessions.length,
  });
  useEffect(() => {
    const viewport = viewportRef.current;
    const sentinel = loadMoreSentinelRef.current;
    if (!viewport || !onLoadMoreSessions) return;
    const canLoadMore = () =>
      !loadMoreRequestedRef.current &&
      !loading &&
      !olderSessionsLoading &&
      hasOlderSessions &&
      !incompleteActive &&
      sessions.length > 0;
    const requestLoadMore = () => {
      loadMoreRequestedRef.current = true;
      onLoadMoreSessions();
    };
    if (sentinel && "IntersectionObserver" in window) {
      const observer = new IntersectionObserver(
        (entries) => {
          const intersecting = entries.some((entry) => entry.isIntersecting);
          if (intersecting) {
            void logFrontend(
              "info",
              "session list sentinel intersected",
              sessionViewportDebug(viewport, {
                activeDirectory,
                hasOlderSessions,
                incompleteActive,
                loading,
                olderSessionsLoading,
                sessionCount: sessions.length,
              }),
            );
          }
          if (intersecting && canLoadMore()) requestLoadMore();
        },
        { root: viewport, rootMargin: "96px 0px", threshold: 0 },
      );
      observer.observe(sentinel);
      return () => observer.disconnect();
    }
    const handleScroll = () => {
      if (
        loading ||
        olderSessionsLoading ||
        !hasOlderSessions ||
        incompleteActive ||
        sessions.length === 0
      )
        return;
      const distanceFromBottom =
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      void logFrontend(
        "info",
        "session list fallback scroll near bottom",
        sessionViewportDebug(viewport, {
          activeDirectory,
          distanceFromBottom,
          hasOlderSessions,
          loading,
          olderSessionsLoading,
          sessionCount: sessions.length,
        }),
      );
      if (distanceFromBottom <= 96 && canLoadMore()) requestLoadMore();
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", handleScroll);
  }, [
    activeDirectory,
    hasOlderSessions,
    incompleteActive,
    loading,
    olderSessionsLoading,
    onLoadMoreSessions,
    sessions.length,
  ]);

  useEffect(() => {
    const previous = previousListStateRef.current;
    const sessionCountIncreased = sessions.length > previous.sessionCount;
    const loadMoreFinished =
      previous.olderSessionsLoading && !olderSessionsLoading;
    if (sessionCountIncreased || loadMoreFinished) {
      requestAnimationFrame(() => {
        void logFrontend(
          "info",
          "session list post-load viewport",
          sessionViewportDebug(viewportRef.current, {
            activeDirectory,
            firstSessionIDs: compactIDs(
              sessions.slice(0, 3).map((session) => session.id),
            ),
            hasOlderSessions,
            incompleteActive,
            lastSessionIDs: compactIDs(
              sessions.slice(-3).map((session) => session.id),
            ),
            loadMoreFinished,
            olderSessionsLoading,
            previousOlderSessionsLoading: previous.olderSessionsLoading,
            previousSessionCount: previous.sessionCount,
            sessionCount: sessions.length,
            sessionCountIncreased,
          }),
        );
      });
    }
    previousListStateRef.current = {
      olderSessionsLoading,
      sessionCount: sessions.length,
    };
  }, [activeDirectory, hasOlderSessions, incompleteActive, olderSessionsLoading, sessions]);

  useEffect(() => {
    if (!olderSessionsLoading) loadMoreRequestedRef.current = false;
  }, [olderSessionsLoading]);

  useEffect(() => {
    if (!onVisibleSessionKeysChange) return;
    const viewport = viewportRef.current;
    if (!viewport || !("IntersectionObserver" in window)) {
      onVisibleSessionKeysChange(sessions.map(sessionKey));
      return;
    }
    const visibleKeys = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.sessionKey || "";
          if (!key) continue;
          if (entry.isIntersecting) visibleKeys.add(key);
          else visibleKeys.delete(key);
        }
        onVisibleSessionKeysChange([...visibleKeys]);
      },
      { root: viewport, rootMargin: "80px 0px", threshold: 0 },
    );
    const elements = Array.from(
      viewport.querySelectorAll<HTMLElement>("[data-session-key]"),
    );
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [onVisibleSessionKeysChange, sessions]);

  return (
    <Card
      className="console-panel session-list-panel"
      shadow="sm"
      padding="md"
      radius="xl"
      withBorder
    >
      <Group justify="space-between" mb="sm">
        <Group gap="xs" wrap="nowrap">
          {onBack && (
            <Tooltip label={backLabel} openDelay={300} withArrow>
              <ActionIcon
                aria-label={backLabel}
                variant="subtle"
                onClick={onBack}
              >
                <IconArrowLeft size={18} stroke={2.1} />
              </ActionIcon>
            </Tooltip>
          )}
          <Title order={2} size="h4">
            {title || selectedDevice?.name || "No device"}
          </Title>
        </Group>
        <Group gap="xs" wrap="nowrap">
          {onCreateSession && (
            <Tooltip
              label={
                canCreateSession ? "New session" : "Operator access required"
              }
              openDelay={300}
              withArrow
            >
              <ActionIcon
                aria-label="New session"
                color="blue"
                disabled={!canCreateSession || createSessionBusy}
                loading={createSessionBusy}
                variant="light"
                onClick={onCreateSession}
              >
                <IconPlus size={16} stroke={2.2} />
              </ActionIcon>
            </Tooltip>
          )}
          <Badge
            color={selectedDevice?.online ? "green" : "gray"}
            variant="light"
          >
            {selectedDevice?.online ? "tunnel live" : "waiting"}
          </Badge>
        </Group>
      </Group>
      <Progress
        aria-hidden={!refreshing}
        aria-label={refreshing ? "Refreshing sessions" : undefined}
        className="refresh-indicator-slot"
        data-refreshing={refreshing ? "true" : "false"}
        animated={refreshing}
        color="blue"
        mb="sm"
        radius="xl"
        size="xs"
        striped={refreshing}
        value={100}
      />
      <ScrollArea
        className="session-scroll-area"
        offsetScrollbars
        viewportRef={viewportRef}
      >
        <Stack gap="sm" pr="xs">
          {loading && (
            <div
              className="empty-state session-loading-state"
              role="status"
              aria-live="polite"
            >
              <Loader size="sm" />
              <strong>Loading sessions...</strong>
              <span>Fetching the session list for the selected project.</span>
            </div>
          )}
          {!loading && sessions.length === 0 && (
            <div className="empty-state">
              <strong>No sessions loaded</strong>
              <span>
                {canCreateSession
                  ? "Create a session to start working in this project."
                  : "Choose a recent project or enter a path from the Project card."}
              </span>
            </div>
          )}
          {!loading &&
            sessions.map((session) => {
              const sessionPendingCount = pendingCountForDeviceSession(
                selectedDevice?.id || "",
                session.id,
                activeDirectory,
                devicePendingPermissions,
                devicePendingQuestions,
              );
              const status = getSessionCardStatus({
                pendingCount: sessionPendingCount,
                runtimeStatus: sessionRuntimeStatuses[session.id],
              });
              const recentlyIdle =
                !status && Boolean(idleSessionIds?.has(session.id));
              const accessRole = sessionAccessRoles[session.id];
              const className = [
                "select-card",
                "session-card",
                session.id === selectedSessionId ? "active" : "",
                accessRole ? `role-${accessRole}` : "",
              ]
                .filter(Boolean)
                .join(" ");
              const hasPreferenceActions = Boolean(
                onPreferenceChange ||
                  (onDeleteSession && canDeleteSession(accessRole)),
              );
              const showShareAction = canShare(accessRole);
              const showRegenerateAction = Boolean(
                onRegenerateSessionTitle && canOperate(accessRole) && session.id,
              );
              return (
                <Card
                  key={session.id}
                  data-session-key={sessionKey(session)}
                  className={className}
                  withBorder
                >
                  {accessRole && (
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
                      <Group
                        gap={6}
                        wrap="nowrap"
                        className="session-card-title-group"
                      >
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
                            disabled={preferencePendingSessionIds.has(session.id)}
                            onPreferenceChange={onPreferenceChange}
                            onDeleteSession={
                              onDeleteSession && canDeleteSession(accessRole)
                                ? onDeleteSession
                                : undefined
                            }
                            deletePending={deletePendingSessionIds.has(session.id)}
                            deleteDisabled={
                              sessionRuntimeStatuses[session.id] === "busy" ||
                              sessionRuntimeStatuses[session.id] === "retry"
                            }
                            deleteTooltip={
                              deletePendingSessionIds.has(session.id)
                                ? "Deleting session…"
                                : sessionRuntimeStatuses[session.id] === "busy" ||
                                    sessionRuntimeStatuses[session.id] === "retry"
                                  ? "Stop the session before deleting"
                                  : `Delete session ${session.title || session.id}`
                            }
                          />
                        </div>
                      )}
                      {(showShareAction || showRegenerateAction) && (
                        <div className="session-card-side-row">
                          {showShareAction && (
                            <Tooltip
                              label="Share session"
                              openDelay={300}
                              withArrow
                            >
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
                                loading={regeneratingSessionIds.has(session.id)}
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
            })}
          {onToggleArchived && (
            <div className="archived-disclosure">
              <button
                type="button"
                aria-expanded={archivedExpanded}
                aria-controls="archived-session-list"
                onClick={onToggleArchived}
              >
                Archived sessions ({archivedCount})
              </button>
            </div>
          )}
          {archivedExpanded && (
            <Stack id="archived-session-list" gap="sm">
              {archivedSessions.map((session) => (
                <Card
                  key={session.id}
                  data-session-key={sessionKey(session)}
                  className={`select-card session-card archived ${session.id === selectedSessionId ? "active" : ""}`}
                  withBorder
                >
                  <Group justify="space-between" wrap="nowrap">
                    <button
                      type="button"
                      className="session-card-main-button"
                      onClick={() => onLoadMessages(session)}
                    >
                      <Group
                        gap={6}
                        wrap="nowrap"
                        className="session-card-title-group"
                      >
                        <Text className="session-card-title" fw={700}>
                          {session.title || "Untitled session"}
                        </Text>
                        <SessionActivity session={session} />
                      </Group>
                      <SessionIdChip sessionId={session.id} />
                    </button>
                    <div className="session-card-side-actions">
                      <div className="session-card-side-row">
                        <SessionPreferenceActions
                          session={session}
                          disabled={preferencePendingSessionIds.has(session.id)}
                          onPreferenceChange={onPreferenceChange}
                          onDeleteSession={
                            onDeleteSession &&
                            canDeleteSession(sessionAccessRoles[session.id])
                              ? onDeleteSession
                              : undefined
                          }
                          deletePending={deletePendingSessionIds.has(session.id)}
                          deleteDisabled={false}
                          deleteTooltip={`Delete session ${session.title || session.id}`}
                        />
                      </div>
                    </div>
                  </Group>
                </Card>
              ))}
              {archivedLoading && <Loader size="xs" />}
              {hasOlderArchivedSessions &&
                !archivedLoading &&
                !incompleteArchived && (
                  <Button
                    variant="subtle"
                    size="xs"
                    onClick={onLoadMoreArchivedSessions}
                  >
                    Load more archived sessions
                  </Button>
                )}
            </Stack>
          )}
          {!loading && olderSessionsLoading && (
            <div
              className="empty-state session-loading-state"
              role="status"
              aria-live="polite"
            >
              <Loader size="xs" />
              <span>Loading more sessions...</span>
            </div>
          )}
          <div
            ref={loadMoreSentinelRef}
            className="session-load-more-sentinel"
            aria-hidden="true"
          />
        </Stack>
      </ScrollArea>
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

function sessionKey(session: Session) {
  return session.id;
}

function sessionViewportDebug(
  viewport: HTMLDivElement | null,
  extra: Record<string, unknown>,
) {
  if (!viewport) return { ...extra, viewportMissing: true };
  const distanceFromBottom =
    viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  return {
    ...extra,
    clientHeight: viewport.clientHeight,
    distanceFromBottom,
    scrollHeight: viewport.scrollHeight,
    scrollTop: viewport.scrollTop,
  };
}

function compactIDs(ids: string[]) {
  return ids.filter(Boolean);
}
