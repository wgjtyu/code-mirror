import { useEffect, useRef } from "react";
import {
  ActionIcon,
  Badge,
  Button,
  Card,
  Group,
  Loader,
  Progress,
  ScrollArea,
  Stack,
  Title,
  Tooltip,
} from "@mantine/core";
import { IconArrowLeft, IconPlus } from "@tabler/icons-react";
import { Device, ResourceAccessRole, Session, logFrontend } from "./api";
import { PendingPiApproval } from "./store";
import { pendingCountForDeviceSession } from "./pending";
import { getSessionCardStatus } from "./sessionCardStatus";
import { SessionCard } from "./SessionCard";
import { SessionStatusType } from "./sessionStatus";

export function SessionList({
  activeDirectory,
  devicePendingPiApprovals,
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
  devicePendingPiApprovals: PendingPiApproval[];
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
  // 父组件每次渲染都会重建 onLoadMoreSessions。用 ref 保存最新引用，
  // 让下面的 effect 不必因回调标识变化而重建 IntersectionObserver。
  const onLoadMoreSessionsRef = useRef(onLoadMoreSessions);
  onLoadMoreSessionsRef.current = onLoadMoreSessions;
  const previousListStateRef = useRef({
    olderSessionsLoading,
    sessionCount: sessions.length,
  });
  useEffect(() => {
    const viewport = viewportRef.current;
    const sentinel = loadMoreSentinelRef.current;
    if (!viewport || !onLoadMoreSessionsRef.current) return;
    const canLoadMore = () =>
      !loadMoreRequestedRef.current &&
      !loading &&
      !olderSessionsLoading &&
      hasOlderSessions &&
      !incompleteActive &&
      sessions.length > 0;
    const requestLoadMore = () => {
      loadMoreRequestedRef.current = true;
      onLoadMoreSessionsRef.current?.();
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
                devicePendingPiApprovals,
              );
              const status = getSessionCardStatus({
                pendingCount: sessionPendingCount,
                runtimeStatus: sessionRuntimeStatuses[session.id],
              });
              const recentlyIdle =
                !status && Boolean(idleSessionIds?.has(session.id));
              return (
                <SessionCard
                  key={session.id}
                  session={session}
                  selected={session.id === selectedSessionId}
                  accessRole={sessionAccessRoles[session.id]}
                  status={status}
                  recentlyIdle={recentlyIdle}
                  preferencePending={preferencePendingSessionIds.has(session.id)}
                  deletePending={deletePendingSessionIds.has(session.id)}
                  deleteDisabled={
                    sessionRuntimeStatuses[session.id] === "busy" ||
                    sessionRuntimeStatuses[session.id] === "retry"
                  }
                  regenerating={regeneratingSessionIds.has(session.id)}
                  onLoadMessages={onLoadMessages}
                  onPreferenceChange={onPreferenceChange}
                  onShareSession={onShareSession}
                  onRegenerateSessionTitle={onRegenerateSessionTitle}
                  onDeleteSession={onDeleteSession}
                />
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
                <SessionCard
                  key={session.id}
                  session={session}
                  archived
                  selected={session.id === selectedSessionId}
                  accessRole={sessionAccessRoles[session.id]}
                  preferencePending={preferencePendingSessionIds.has(session.id)}
                  deletePending={deletePendingSessionIds.has(session.id)}
                  onLoadMessages={onLoadMessages}
                  onPreferenceChange={onPreferenceChange}
                  onDeleteSession={onDeleteSession}
                />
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
