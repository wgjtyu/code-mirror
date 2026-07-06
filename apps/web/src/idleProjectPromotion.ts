import { OpencodeProject, Session } from "./api";
import { RecentIdleSession, SessionProjectInfo } from "./store";
import type { ProjectListMetrics } from "./ProjectList";

export function idleProjectPaths(recentIdleSessions: Record<string, RecentIdleSession>, sessionProjectIndex: Record<string, SessionProjectInfo>, sessions: Session[]) {
  const paths = new Set<string>();
  const visibleSessionDirectories = new Map(sessions.map((session) => [session.id, session.directory || ""]));
  for (const [sessionID, notice] of Object.entries(recentIdleSessions)) {
    const projectPath = notice.projectPath || sessionProjectIndex[sessionID]?.projectPath || visibleSessionDirectories.get(sessionID) || "";
    if (projectPath) paths.add(projectPath);
  }
  return paths;
}

export function idleProjectActivityTimes(recentIdleSessions: Record<string, RecentIdleSession>, sessionProjectIndex: Record<string, SessionProjectInfo>) {
  const times = new Map<string, number>();
  for (const [sessionID, notice] of Object.entries(recentIdleSessions)) {
    const projectPath = notice.projectPath || sessionProjectIndex[sessionID]?.projectPath || "";
    if (!projectPath) continue;
    const current = times.get(projectPath) || 0;
    if (notice.createdAt > current) times.set(projectPath, notice.createdAt);
  }
  return times;
}

type IdleProjectPromotion = {
  projectPath: string;
  projectKey: string;
  fromIndex: number;
  toIndex: number;
  visibleCount: number;
  viewportHeight: number;
  cardHeight: number;
  beforeFirstProjects: string[];
  afterFirstProjects: string[];
  reason: string;
};

export function promoteIdleProjects(projects: OpencodeProject[], idleProjectTimes: Map<string, number>, metrics: ProjectListMetrics) {
  if (idleProjectTimes.size === 0) return { projects, moves: [] as IdleProjectPromotion[] };
  const moved = new Set<string>();
  const nextProjects = [...projects];
  const beforeFirstProjects = projects.slice(0, 8).map((project) => project.worktree);
  const idleProjects = projects
    .filter((project) => project.worktree && idleProjectTimes.has(project.worktree))
    .sort((left, right) => (idleProjectTimes.get(right.worktree) || 0) - (idleProjectTimes.get(left.worktree) || 0));
  if (idleProjects.length === 0) return { projects, moves: [] as IdleProjectPromotion[] };
  const moves: IdleProjectPromotion[] = [];
  const visibleCount = Math.max(1, metrics.visibleCount || 1);
  let insertIndex = 0;
  for (const project of idleProjects) {
    const key = projectStableKey(project);
    if (!key || moved.has(key)) continue;
    const currentIndex = nextProjects.findIndex((item) => projectStableKey(item) === key);
    if (currentIndex < 0 || currentIndex < visibleCount) continue;
    const [item] = nextProjects.splice(currentIndex, 1);
    nextProjects.splice(insertIndex, 0, item);
    moves.push({
      projectPath: project.worktree,
      projectKey: key,
      fromIndex: currentIndex,
      toIndex: insertIndex,
      visibleCount,
      viewportHeight: metrics.viewportHeight,
      cardHeight: metrics.cardHeight,
      beforeFirstProjects,
      afterFirstProjects: nextProjects.slice(0, 8).map((nextProject) => nextProject.worktree),
      reason: "recent_idle_invisible",
    });
    insertIndex += 1;
    moved.add(key);
  }
  return { projects: nextProjects, moves };
}

function projectStableKey(project: OpencodeProject) {
  return project.id || project.worktree;
}
