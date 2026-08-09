import { PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";

export function pendingCountForSession(sessionID: string, permissions: PendingPermission[], questions: PendingQuestion[]) {
  return permissions.filter((permission) => permission.sessionID === sessionID).length
    + questions.filter((question) => question.sessionID === sessionID).length;
}

export function getDeviceSessionInfo(sessionInfo: SessionProjectInfo | undefined, deviceId: string): SessionProjectInfo | undefined {
  if (!sessionInfo) return undefined;
  if (!sessionInfo.deviceId) return undefined;
  if (sessionInfo.deviceId !== deviceId) return undefined;
  return sessionInfo;
}

export function pendingCountForDeviceSession(
  deviceId: string,
  sessionID: string,
  projectPath: string,
  permissions: PendingPermission[],
  questions: PendingQuestion[],
): number {
  if (!projectPath) return 0;
  return permissions.filter((permission) => permission.deviceId === deviceId && permission.sessionID === sessionID && permission.projectPath === projectPath).length
    + questions.filter((question) => question.deviceId === deviceId && question.sessionID === sessionID && question.projectPath === projectPath).length;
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

export function pendingProjectPath(sessionID: string, explicitProjectPath: string | undefined, sessionProjectIndex: Record<string, SessionProjectInfo>, deviceId: string) {
  if (explicitProjectPath) return explicitProjectPath;
  return getDeviceSessionInfo(sessionProjectIndex[sessionID], deviceId)?.projectPath || "";
}

export function questionDirectoryQuery(projectPath: string) {
  return projectPath ? new URLSearchParams({ directory: projectPath }).toString() : undefined;
}
