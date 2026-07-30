import { OpencodeProject, ProjectResource, ResourceAccessRole, Session, SessionResource } from "./api";
import { normalizeTimestamp, sessionActivityTime } from "./sessionActivity";

export function mergeProjectResources(projects: OpencodeProject[], resources: ProjectResource[], selectedDeviceId: string) {
  const merged = new Map<string, OpencodeProject>();
  for (const project of projects) {
    if (!project.worktree) continue;
    merged.set(project.worktree, project);
  }
  const resourceOnlyProjects: OpencodeProject[] = [];
  for (const resource of resources) {
    if (resource.deviceId !== selectedDeviceId || !resource.directory || merged.has(resource.directory)) continue;
    const lastSessionTime = Date.parse(resource.lastSessionAt || "") || 0;
    resourceOnlyProjects.push({
      id: resource.opencodeProjectId || resource.id,
      worktree: resource.directory,
      vcs: resource.vcs,
      lastActivityAt: resource.lastSessionAt,
      lastActivityTime: lastSessionTime || undefined,
      time: {
        initialized: Date.parse(resource.updatedAt) || Date.parse(resource.createdAt) || undefined,
      },
    });
  }
  resourceOnlyProjects.sort((left, right) => projectActivityTime(right) - projectActivityTime(left) || left.worktree.localeCompare(right.worktree));
  return [...merged.values(), ...resourceOnlyProjects];
}

export function projectActivityTime(project: OpencodeProject) {
  return Date.parse(project.lastActivityAt || "")
    || project.lastActivityTime
    || opencodeProjectTime(project)
    || 0;
}

export function sortProjectsByActivity(projects: OpencodeProject[]) {
  return [...projects].sort((left, right) => (
    projectActivityTime(right) - projectActivityTime(left)
      || left.worktree.localeCompare(right.worktree)
  ));
}

export function activeProjectOpencodeID(projects: OpencodeProject[], activeDirectory: string) {
  if (!activeDirectory) return "";
  return projects.find((project) => project.worktree === activeDirectory)?.id || "";
}

export function compactIDs(ids: string[]) {
  return ids.filter(Boolean);
}

export function resourceOnlySessions(visibleSessions: Session[], rawSessions: Session[], resources: SessionResource[]) {
  const rawIDs = new Set(rawSessions.map((session) => session.id));
  const resourcesByID = new Map(resources.map((resource) => [resource.id, resource]));
  return visibleSessions
    .filter((session) => session.id && !rawIDs.has(session.id))
    .map((session) => resourcesByID.get(session.id))
    .filter((resource): resource is SessionResource => Boolean(resource));
}

export function accessRoleCounts(resources: SessionResource[]) {
  return resources.reduce<Record<string, number>>((counts, resource) => {
    const role = resource.accessRole || "none";
    counts[role] = (counts[role] || 0) + 1;
    return counts;
  }, {});
}

export function mergeSessionResources(sessions: Session[], resources: SessionResource[], selectedDeviceId: string, activeOpencodeProjectId: string) {
  const resourcesBySessionId = new Map<string, SessionResource>();
  for (const resource of resources) {
    if (resource.deviceId !== selectedDeviceId || !resource.id) continue;
    if (!activeOpencodeProjectId || resource.opencodeProjectId !== activeOpencodeProjectId) continue;
    resourcesBySessionId.set(resource.id, resource);
  }
  const merged = sessions
    .filter((session) => session.id)
    .map((session) => {
      const resource = resourcesBySessionId.get(session.id);
      if (!resource) return session;
      const mergedSession = {
        ...session,
        title: session.title || resource.title,
        directory: session.directory || resource.directory,
        projectID: session.projectID || resource.projectId,
        updatedAt: session.updatedAt || resource.updatedAt,
      };
      const lastActivityTime = normalizeTimestamp(session.lastActivityTime)
        ?? sessionActivityTime(session)
        ?? resourceActivityTime(resource);
      return { ...mergedSession, ...(lastActivityTime !== undefined ? { lastActivityTime } : {}) };
    });
  const sharedResourceOnlySessions: Session[] = [];
  for (const resource of resourcesBySessionId.values()) {
    if (merged.some((session) => session.id === resource.id) || !isSharedAccessRole(resource.accessRole)) continue;
    const session = {
      id: resource.id,
      title: resource.title,
      directory: resource.directory,
      projectID: resource.projectId,
      updatedAt: resource.updatedAt,
      seenAt: resource.seenAt,
    };
    const lastActivityTime = resourceActivityTime(resource);
    sharedResourceOnlySessions.push({ ...session, ...(lastActivityTime !== undefined ? { lastActivityTime } : {}) });
  }
  sharedResourceOnlySessions.sort((left, right) => (right.lastActivityTime || 0) - (left.lastActivityTime || 0));
  return [...merged, ...sharedResourceOnlySessions];
}

export function isSharedAccessRole(role: ResourceAccessRole | undefined) {
  return role === "viewer" || role === "operator";
}

function opencodeProjectTime(project: OpencodeProject) {
  return project.time?.initialized || project.time?.created || 0;
}

function resourceActivityTime(resource: SessionResource) {
  return normalizeTimestamp(resource.lastActivityTime)
    ?? normalizeTimestamp(resource.updatedAt)
    ?? normalizeTimestamp(resource.seenAt);
}
