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
  const visibleCount = Math.floor(metrics.visibleCount);
  if (idleProjectTimes.size === 0 || visibleCount <= 0) return { projects, moves: [] as IdleProjectPromotion[] };
  const keyedProjects = projects.map((project, index) => ({ index, key: projectStableKey(project), project }));
  const promotionCandidates = keyedProjects
    .filter(({ project }) => project.worktree && idleProjectTimes.has(project.worktree))
    .sort((left, right) => (
      (idleProjectTimes.get(right.project.worktree) || 0) - (idleProjectTimes.get(left.project.worktree) || 0)
      || left.index - right.index
    ))
    .slice(0, visibleCount);
  if (promotionCandidates.length === 0) return { projects, moves: [] as IdleProjectPromotion[] };
  if (promotionCandidates.every(({ key }) => {
    const index = keyedProjects.findIndex((project) => project.key === key);
    return index >= 0 && index < visibleCount;
  })) {
    return { projects, moves: [] as IdleProjectPromotion[] };
  }

  const nextProjects = [...keyedProjects];
  const beforeFirstProjects = projects.slice(0, 8).map((project) => project.worktree);
  const moves: IdleProjectPromotion[] = [];
  for (let targetIndex = 0; targetIndex < promotionCandidates.length; targetIndex += 1) {
    const { key, project } = promotionCandidates[targetIndex];
    const currentIndex = nextProjects.findIndex((item) => item.key === key);
    if (!key || currentIndex < 0 || currentIndex === targetIndex) continue;
    const [item] = nextProjects.splice(currentIndex, 1);
    nextProjects.splice(targetIndex, 0, item);
    moves.push({
      projectPath: project.worktree,
      projectKey: key,
      fromIndex: currentIndex,
      toIndex: targetIndex,
      visibleCount,
      viewportHeight: metrics.viewportHeight,
      cardHeight: metrics.cardHeight,
      beforeFirstProjects,
      afterFirstProjects: nextProjects.slice(0, 8).map((nextProject) => nextProject.project.worktree),
      reason: "recent_idle_invisible",
    });
  }
  return { projects: nextProjects.map((item) => item.project), moves };
}

function projectStableKey(project: OpencodeProject) {
  return project.id || project.worktree;
}
