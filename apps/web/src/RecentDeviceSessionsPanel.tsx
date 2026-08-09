import { Badge, Box, Group, Paper, ScrollArea, Text, Title } from "@mantine/core";
import { Link } from "react-router";
import { useEffect, useState } from "react";
import {
  MessageBundle,
  ProjectResource,
  Session,
  SessionResource,
} from "./api";
import { getCachedSessionMessages } from "./messageCacheDb";
import { chatPath, recentSessionsPath } from "./routes";
import {
  messageActivityTime,
  previewMessage,
  projectDisplayName,
  recentSessionCacheKeys,
  recentSessionCandidates,
} from "./recentDeviceSessions";
import { pendingCountForDeviceSession } from "./pending";
import { getSessionCardStatus } from "./sessionCardStatus";
import { SessionStatusBadge } from "./SessionStatusBadge";
import { useWebStore } from "./store";

export type RecentDeviceSessionsEventState =
  | "offline"
  | "connecting"
  | "live"
  | "reconnecting";

type RecentDeviceSessionsPanelProps = {
  deviceId: string;
  sessionResources: SessionResource[];
  projectResources: ProjectResource[];
  eventState: RecentDeviceSessionsEventState;
};

export function RecentDeviceSessionsPanel({
  deviceId,
  sessionResources,
  projectResources,
  eventState,
}: RecentDeviceSessionsPanelProps) {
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
  const mainSessionIDsByProjectKey = useWebStore(
    (state) => state.mainSessionIDsByProjectKey,
  );
  const pendingPermissions = useWebStore((state) => state.pendingPermissions);
  const pendingQuestions = useWebStore((state) => state.pendingQuestions);
  const [cached, setCached] = useState<Record<string, MessageBundle[]>>({});
  const runtimeSessions: SessionResource[] = Object.entries(
    sessionsByProjectKey,
  )
    .filter(([key]) => key.startsWith(`${deviceId}:`))
    .flatMap(([key, sessions]) =>
      sessions.map((session: Session) => ({
        ...session,
        deviceId,
        directory: session.directory || key.slice(deviceId.length + 1),
        ownerUserId: "",
        seenAt: "",
      })),
    );
  const cacheKeys = recentSessionCacheKeys(
    deviceId,
    sessionResources,
    projectResources,
    runtimeSessions,
  );
  const candidates = recentSessionCandidates(
    deviceId,
    sessionResources,
    Date.now(),
    projectResources,
    runtimeSessions,
    { ...cached, ...runtime },
    observedActivity,
  );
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
  const projects = new Map(
    projectResources.map((project) => [project.id, project]),
  );
  const deviceIsOnline = devices.some(
    (device) => device.id === deviceId && device.online,
  );
  const statusVisible = devicesLoaded && deviceIsOnline && eventState === "live";
  return (
    <Box className="recent-sessions-panel">
      <Title order={2}>Recent sessions</Title>
      <Text c="dimmed" size="sm">
        Activity from the last 30 days
      </Text>
      <ScrollArea className="recent-sessions-scroll">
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
              const key = `${deviceId}:${session.id}`;
              const messages = Object.prototype.hasOwnProperty.call(
                runtime,
                key,
              )
                ? runtime[key]
                : cached[key];
              const latest = messages
                ?.slice()
                .sort(
                  (a, b) => messageActivityTime(b) - messageActivityTime(a),
                )[0];
              const preview = previewMessage(latest);
              const projectPath =
                projects.get(session.projectId)?.directory ||
                session.directory ||
                "";
              const projectKey = projectPath ? `${deviceId}:${projectPath}` : "";
              const runtimeStatus = projectKey
                ? runtimeStatusByProjectKey[projectKey]?.[session.id]
                : undefined;
              const isKnownMain = projectKey
                ? mainSessionIDsByProjectKey[projectKey]?.includes(session.id) ?? false
                : false;
              const pendingCount = statusVisible
                ? pendingCountForDeviceSession(
                    deviceId,
                    session.id,
                    pendingPermissions,
                    pendingQuestions,
                  )
                : 0;
              const isAuthoritativeStatus =
                pendingCount > 0 ||
                runtimeStatus === "busy" ||
                runtimeStatus === "retry" ||
                runtimeStatus === "attention";
              const status =
                statusVisible && projectKey && (isAuthoritativeStatus || isKnownMain)
                  ? getSessionCardStatus({
                      runtimeStatus: runtimeStatus ?? "idle",
                      pendingCount,
                      includeIdle: true,
                    })
                  : null;
              return (
                <Paper
                  component={Link}
                  to={chatPath(deviceId, session.projectId, session.id)}
                  state={{
                     returnTo: recentSessionsPath(deviceId),
                  }}
                  withBorder
                  p="sm"
                  key={key}
                  className="recent-session-card"
                  aria-label={`Open ${session.title?.trim() || session.id}`}
                >
                  <Group
                    justify="space-between"
                    gap="xs"
                    wrap="nowrap"
                    className="recent-session-header"
                  >
                    <Text fw={600} className="recent-session-title">
                      {projectDisplayName(
                        projects.get(session.projectId),
                        session.directory,
                      )}{" "}
                      / {session.title?.trim() || session.id.slice(0, 8)}
                    </Text>
                    {status && <SessionStatusBadge status={status} />}
                  </Group>
                  <Text size="xs" c="dimmed">
                    <time
                      dateTime={new Date(session.activityTime).toISOString()}
                    >
                      {new Date(session.activityTime).toLocaleString()}
                    </time>
                  </Text>
                  <Box className="recent-session-preview">
                    <Badge size="xs">{preview.role}</Badge>
                    <Text size="xs">{preview.text}</Text>
                    <Text aria-hidden="true">›</Text>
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
