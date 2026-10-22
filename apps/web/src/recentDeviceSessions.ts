import { MessageBundle, ProjectResource, SessionResource } from "./api";
import { projectDirectoryName } from "./routes";
import { sessionActivityTimeWithoutSeenAt } from "./sessionActivity";

export type RecentCandidate = SessionResource & {
  projectId: string;
  activityTime: number;
};

function dateValue(value?: string): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

export function recentSessionCandidates(
  deviceId: string,
  resources: SessionResource[],
  now = Date.now(),
  projectResources: ProjectResource[] = [],
  union: SessionResource[] = [],
  messagesBySessionKey: Record<string, MessageBundle[]> = {},
  observedSessionActivityByKey: Record<string, number> = {},
): RecentCandidate[] {
  const sessions = mergedSessionResources(
    deviceId,
    resources,
    projectResources,
    union,
  );
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  return sessions
    .map((session) => ({
      ...session,
      projectId: session.projectId!,
      activityTime: Math.max(
        session.lastActivityTime || 0,
        sessionActivityTimeWithoutSeenAt(session) || 0,
        observedSessionActivityByKey[`${deviceId}:${session.id}`] || 0,
        ...(messagesBySessionKey[`${deviceId}:${session.id}`] || []).map(
          messageActivityTime,
        ),
      ),
    }))
    .filter((session) => isRecentSession(session, cutoff, now))
    .sort(compareRecentSessions);
}

export function recentSessionCacheKeys(
  deviceId: string,
  resources: SessionResource[],
  projectResources: ProjectResource[] = [],
  union: SessionResource[] = [],
): string[] {
  return mergedSessionResources(deviceId, resources, projectResources, union)
    .filter((session) => session.preferenceState !== "archived")
    .map((session) => `${deviceId}:${session.id}`);
}

function mergedSessionResources(
  deviceId: string,
  resources: SessionResource[],
  projectResources: ProjectResource[],
  union: SessionResource[],
): SessionResource[] {
  const projectsByDirectory = new Map(
    projectResources
      .filter((project) => project.deviceId === deviceId)
      .map((project) => [`${project.deviceId}:${project.directory}`, project]),
  );
  const byKey = new Map<string, SessionResource>();
  for (const session of resources) {
    if (session.deviceId !== deviceId) continue;
    if (session.parentID || session.parentId || session.parent_id) continue;
    const hasKnownEmptyParent = (["parentID", "parentId", "parent_id"] as const).some(
      (key) => key in session && session[key] === "",
    );
    // Pi catalog sessions do not include parent metadata; they are root sessions
    // unless the catalog explicitly marks them otherwise.
    if (
      session.parentState !== "root" &&
      !hasKnownEmptyParent &&
      !session.id.startsWith("pis_")
    ) continue;
    if (
      session.parentState === "child" ||
      (session.parentState === "unknown" && !session.id.startsWith("pis_"))
    ) continue;
    const project = session.projectId
      ? projectResources.find(
          (item) => item.id === session.projectId && item.deviceId === deviceId,
        )
      : projectsByDirectory.get(`${deviceId}:${session.directory || ""}`);
    if (!project) continue;
    byKey.set(`${deviceId}:${session.id}`, { ...session, projectId: project.id });
  }
  for (const session of union) {
    if (session.deviceId !== deviceId) continue;
    const existing = byKey.get(`${deviceId}:${session.id}`);
    if (!existing && !session.id.startsWith("pis_")) continue;
    const project = existing
      ? projectResources.find(
          (item) => item.id === existing.projectId && item.deviceId === deviceId,
        )
      : session.projectId
        ? projectResources.find(
            (item) => item.id === session.projectId && item.deviceId === deviceId,
          )
        : projectsByDirectory.get(`${deviceId}:${session.directory || ""}`);
    if (!project) continue;
    if (!existing) {
      byKey.set(`${deviceId}:${session.id}`, { ...session, projectId: project.id });
      continue;
    }
    const existingTime = Math.max(
      existing?.lastActivityTime || 0,
      sessionActivityTimeWithoutSeenAt(existing || {}) || 0,
    );
    const sessionTime = Math.max(
      session.lastActivityTime || 0,
      sessionActivityTimeWithoutSeenAt(session) || 0,
    );
    byKey.set(`${deviceId}:${session.id}`, {
      ...existing,
      title:
        sessionTime >= existingTime
          ? session.title || existing.title
          : existing.title || session.title,
      lastActivityTime: Math.max(
        existing.lastActivityTime || 0,
        session.lastActivityTime || 0,
      ),
      updatedAt:
        sessionTime >= existingTime
          ? session.updatedAt || existing.updatedAt
          : existing.updatedAt || session.updatedAt,
    });
  }
  return [...byKey.values()];
}

export function messageActivityTime(message: MessageBundle): number {
  return Math.max(
    message.info.completedTime || 0,
    message.info.createdTime || 0,
    message.info.time || 0,
  );
}
export function previewMessage(message?: MessageBundle): {
  text: string;
  role: string;
  time: number;
} {
  if (!message) return { text: "No recent message", role: "Activity", time: 0 };
  const role = messageRole(message);
  for (const part of message.parts || []) {
    // 压缩摘要是最近活动中最有信息量的文本，优先展示。
    if (part.type === "text" || part.type === "compaction") {
      const text = textPartValue(part);
      if (typeof text === "string")
        return {
          text: text.trim().slice(0, 240),
          role,
          time: messageActivityTime(message),
        };
    }
    if (
      part.type === "tool" ||
      part.type === "file" ||
      ["retry", "step-finish"].includes(String(part.type))
    ) {
      return {
        text: `${role} activity`,
        role,
        time: messageActivityTime(message),
      };
    }
  }
  return { text: `${role} activity`, role, time: messageActivityTime(message) };
}

function isRecentSession(
  session: RecentCandidate,
  cutoff: number,
  now: number,
): boolean {
  return (
    session.preferenceState !== "archived" &&
    session.activityTime > 0 &&
    session.activityTime >= cutoff &&
    session.activityTime <= now + 5 * 60 * 1000
  );
}

function compareRecentSessions(a: RecentCandidate, b: RecentCandidate): number {
  return (
    b.activityTime - a.activityTime ||
    a.projectId.localeCompare(b.projectId) ||
    a.id.localeCompare(b.id)
  );
}

function messageRole(message: MessageBundle): string {
  if (message.info.role === "user") return "You";
  if (message.info.role === "assistant") return "Assistant";
  if (message.info.role === "compaction") return "Compaction";
  return "Activity";
}

function textPartValue(part: Record<string, unknown>): string | undefined {
  const keys = ["text", "content", "message", "summary", "description"];
  const value = keys
    .map((key) => part[key])
    .find((item) => typeof item === "string" && item.trim());
  return typeof value === "string" ? value : undefined;
}

export function projectDisplayName(
  project: ProjectResource | undefined,
  directory?: string,
): string {
  return (
    project?.title?.trim() ||
    projectDirectoryName(project?.directory || directory || "project")
  );
}
