import { PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";

export function pendingCountForSession(sessionID: string, permissions: PendingPermission[], questions: PendingQuestion[]) {
  return permissions.filter((permission) => permission.sessionID === sessionID).length
    + questions.filter((question) => question.sessionID === sessionID).length;
}

export function pendingCountsByProject(permissions: PendingPermission[], questions: PendingQuestion[], sessionProjectIndex: Record<string, SessionProjectInfo>) {
  const counts: Record<string, number> = {};
  for (const item of [...permissions, ...questions]) {
    const projectPath = item.projectPath || sessionProjectIndex[item.sessionID]?.projectPath;
    if (!projectPath) continue;
    counts[projectPath] = (counts[projectPath] || 0) + 1;
  }
  return counts;
}

export function pendingProjectPath(sessionID: string, explicitProjectPath: string | undefined, sessionProjectIndex: Record<string, SessionProjectInfo>) {
  if (explicitProjectPath) return explicitProjectPath;
  return sessionProjectIndex[sessionID]?.projectPath || "";
}

export function questionDirectoryQuery(projectPath: string) {
  return projectPath ? new URLSearchParams({ directory: projectPath }).toString() : undefined;
}
