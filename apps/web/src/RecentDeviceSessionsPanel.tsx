import { Badge, Box, Group, Paper, ScrollArea, Text, Title } from "@mantine/core";
import { Link, useLocation } from "react-router";
import { useEffect, useRef, useState } from "react";
import {
  MessageBundle,
  ProjectResource,
  Session,
  SessionResource,
  isValidPiSessionId,
} from "./api";
import { getCachedSessionMessages } from "./messageCacheDb";
import {
  chatPath,
  projectListPath,
  recentSessionsPath,
  sessionListPath,
  trustedReturnToForRecent,
} from "./routes";
import {
  messageActivityTime,
  previewMessage,
  projectDisplayName,
  recentSessionCacheKeys,
  recentSessionCandidates,
} from "./recentDeviceSessions";
import { pendingCountForDeviceSession } from "./pending";
import { normalizeSessionBackend, sessionBackendColor, sessionBackendLabel } from "./sessionBackend";
import { getSessionCardStatus } from "./sessionCardStatus";
import { SessionStatusBadge } from "./SessionStatusBadge";
import { useWebStore } from "./store";
import { formatLocalDateTime } from "./timeUtils";

export type RecentDeviceSessionsEventState =
  | "offline"
  | "connecting"
  | "live"
  | "reconnecting"
  | "syncing";

type RecentDeviceSessionsPanelProps = {
  deviceId: string;
  allDevices?: boolean;
  showHeader?: boolean;
  sessionResources: SessionResource[];
  projectResources: ProjectResource[];
  eventState: RecentDeviceSessionsEventState;
  // 上报视口内可见的会话 key，供最近会话的正文预取使用。
  onVisibleSessionKeysChange?: (keys: string[]) => void;
};

export function RecentDeviceSessionsPanel({
  deviceId,
  allDevices = false,
  showHeader = true,
  sessionResources,
  projectResources,
  eventState,
  onVisibleSessionKeysChange,
}: RecentDeviceSessionsPanelProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
    const location = useLocation();
  const runtime = useWebStore((state) => state.messagesBySessionKey);
  const observedActivity = useWebStore(
    (state) => state.observedSessionActivityByKey,
  );
  const sessionsByProjectKey = useWebStore(
    (state) => state.sessionsByProjectKey,
  );
  const devices = useWebStore((state) => state.devices);
  const devicesLoaded = useWebStore((state) => state.devicesLoaded);
  const runtimeStatusByProjectKey = useWebStore(
    (state) => state.sessionRuntimeStatusByProjectKey,
  );
  const pendingPiApprovals = useWebStore((state) => state.pendingPiApprovals);
  const [cached, setCached] = useState<Record<string, MessageBundle[]>>({});
  const scopedDeviceIds = allDevices
    ? devices.map((device) => device.id)
    : [deviceId];
  const runtimeSessionsByDevice = new Map<string, SessionResource[]>();
  for (const [key, sessions] of Object.entries(sessionsByProjectKey)) {
    const separator = key.indexOf(":");
    const runtimeDeviceId = separator >= 0 ? key.slice(0, separator) : "";
    if (!scopedDeviceIds.includes(runtimeDeviceId)) continue;
    const directory = separator >= 0 ? key.slice(separator + 1) : "";
    const current = runtimeSessionsByDevice.get(runtimeDeviceId) || [];
    current.push(
      ...sessions.map((session: Session) => ({
        ...session,
        deviceId: runtimeDeviceId,
        directory: session.directory || directory,
        ownerUserId: "",
        seenAt: "",
      })),
    );
    runtimeSessionsByDevice.set(runtimeDeviceId, current);
  }
  const cacheKeys = scopedDeviceIds.flatMap((scopedDeviceId) =>
    recentSessionCacheKeys(
      scopedDeviceId,
      sessionResources,
      projectResources,
      runtimeSessionsByDevice.get(scopedDeviceId) || [],
    ),
  );
  const candidates = scopedDeviceIds.flatMap((scopedDeviceId) =>
    recentSessionCandidates(
      scopedDeviceId,
      sessionResources,
      Date.now(),
      projectResources,
      runtimeSessionsByDevice.get(scopedDeviceId) || [],
      { ...cached, ...runtime },
      observedActivity,
    ),
  ).sort((a, b) => b.activityTime - a.activityTime || a.deviceId!.localeCompare(b.deviceId!));
  useEffect(() => {
    let canceled = false;
    void Promise.all(
      cacheKeys.map(async (key) => {
        return [key, await getCachedSessionMessages(key)] as const;
      }),
    ).then((entries) => {
      if (!canceled) setCached(Object.fromEntries(entries));
    });
    return () => {
      canceled = true;
    };
  }, [deviceId, cacheKeys.join("\0"), Object.keys(runtime).join("\0")]);
  const candidateKeys = candidates.map((session) => `${session.deviceId || deviceId}:${session.id}`);
  const candidateKeysSignature = candidateKeys.join("\u0000");
  useEffect(() => {
    if (!onVisibleSessionKeysChange) return;
    const viewport = viewportRef.current;
    if (!viewport || !("IntersectionObserver" in window)) {
      onVisibleSessionKeysChange(candidateKeys);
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
    const elements = Array.from(viewport.querySelectorAll<HTMLElement>("[data-session-key]"));
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [candidateKeysSignature, onVisibleSessionKeysChange]);
  // 离开列表页后清空可见集合，避免预取继续使用旧视口。
  useEffect(() => () => onVisibleSessionKeysChange?.([]), [onVisibleSessionKeysChange]);
  const projects = new Map(
    projectResources.map((project) => [project.id, project]),
  );
  const deviceNames = new Map(devices.map((device) => [device.id, device.name]));
  return (
    <Box className="recent-sessions-panel">
      {showHeader && (
        <>
          <Title order={2}>Recent sessions</Title>
          <Text c="dimmed" size="sm">
            Activity from the last 30 days
          </Text>
        </>
      )}
      <ScrollArea className="recent-sessions-scroll" viewportRef={viewportRef}>
        <Box className="recent-sessions-list">
          {candidates.length === 0 ? (
            <Text c="dimmed" py="xl">
              No recent sessions
              <br />
              <small>
                Sessions active in the last 30 days will appear here.
              </small>
            </Text>
          ) : (
            candidates.map((session) => {
              const sessionDeviceId = session.deviceId || deviceId;
              const key = `${sessionDeviceId}:${session.id}`;
              const messages = Object.prototype.hasOwnProperty.call(
                runtime,
                key,
              )
                ? runtime[key]
                : cached[key];
              const latest = messages
                ?.slice()
                .reverse()
                .sort(
                  (a, b) => messageActivityTime(b) - messageActivityTime(a),
                )[0];
              const preview = previewMessage(latest);
              const projectPath =
                projects.get(session.projectId)?.directory ||
                session.directory ||
                "";
              const projectKey = projectPath ? `${sessionDeviceId}:${projectPath}` : "";
              const sessionDeviceOnline = devices.some((device) => device.id === sessionDeviceId && device.online);
              const statusVisible = devicesLoaded && sessionDeviceOnline
                && (isValidPiSessionId(session.id) || (sessionDeviceId === deviceId && eventState === "live"));
              const runtimeStatus = statusVisible
                ? projectKey
                  ? runtimeStatusByProjectKey[projectKey]?.[session.id]
                  : undefined
                : undefined;
              const pendingCount = projectPath
                ? pendingCountForDeviceSession(
                    sessionDeviceId,
                    session.id,
                    projectPath,
                    pendingPiApprovals,
                  )
                : 0;
              const hasExplicitStatus =
                runtimeStatus === "busy" ||
                runtimeStatus === "retry" ||
                runtimeStatus === "attention" ||
                runtimeStatus === "idle";
              const status =
                projectKey && (pendingCount > 0 || (statusVisible && hasExplicitStatus))
                  ? getSessionCardStatus({
                      runtimeStatus,
                      pendingCount,
                      includeIdle: true,
                    })
                  : null;
              const deviceName = deviceNames.get(sessionDeviceId) || sessionDeviceId;
              const projectName = projectDisplayName(
                projects.get(session.projectId),
                session.directory,
              );
              const sessionTitle = session.title?.trim() || session.id.slice(0, 8);
                const backend = normalizeSessionBackend(session.backend);
              const recentReturnTo =
                trustedReturnToForRecent(
                  sessionDeviceId,
                  location.pathname + location.search,
                ) || recentSessionsPath(sessionDeviceId);
              return (
                <Paper
                  withBorder
                  p="sm"
                  key={key}
                  data-session-key={key}
                  className="recent-session-card"
                >
                  {/* 整卡打开会话；设备名和项目名链接位于打开层之上。 */}
                  <Link
                    className="recent-session-open-overlay"
                    to={chatPath(sessionDeviceId, session.projectId, session.id)}
                    state={{
                      returnTo: recentReturnTo,
                      recentReturnTo:
                        trustedReturnToForRecent(
                          sessionDeviceId,
                          location.pathname + location.search,
                        ) ||
                        trustedReturnToForRecent(
                          sessionDeviceId,
                          location.state?.returnTo,
                        ),
                    }}
                    aria-label={`Open ${sessionTitle}`}
                  />
                  <Box className="recent-session-card-body">
                    <Group
                      justify="space-between"
                      gap="xs"
                      wrap="nowrap"
                      className="recent-session-header"
                    >
                      <Text fw={600} className="recent-session-title">
                        {allDevices && (
                          <>
                            <Link
                              className="recent-session-title-link"
                              to={projectListPath(sessionDeviceId)}
                              aria-label={`Open project list for device ${deviceName}`}
                            >
                              {deviceName}
                            </Link>
                            {" / "}
                          </>
                        )}
                        <Link
                          className="recent-session-title-link"
                          to={sessionListPath(
                            sessionDeviceId,
                            session.projectId,
                          )}
                          aria-label={`Open session list for ${projectName}`}
                        >
                          {projectName}
                        </Link>
                        {" / "}
                        <span>{sessionTitle}</span>
                      </Text>
                      {status && <SessionStatusBadge status={status} />}
                    </Group>
                    <Group gap={6}>
                        <Badge
                            color={sessionBackendColor(backend)}
                            size="xs"
                            variant="light"
                        >
                            {backend === "agy" ? "Agy" : sessionBackendLabel(backend)}
                        </Badge>
                        <Text size="xs" c="dimmed">
                            <time dateTime={new Date(session.activityTime).toISOString()}>
                                {formatLocalDateTime(session.activityTime)}
                            </time>
                        </Text>
                    </Group>
                    <Box className="recent-session-preview">
                      <Badge size="xs">{preview.role}</Badge>
                      <Text size="xs">{preview.text}</Text>
                      <Text aria-hidden="true">›</Text>
                    </Box>
                  </Box>
                </Paper>
              );
            })
          )}
        </Box>
      </ScrollArea>
    </Box>
  );
}
