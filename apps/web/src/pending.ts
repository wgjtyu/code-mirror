import { PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";

export function getDeviceSessionInfo(sessionInfo: SessionProjectInfo | undefined, deviceId: string): SessionProjectInfo | undefined {
  if (!sessionInfo) return undefined;
  if (!sessionInfo.deviceId) return undefined;
  if (sessionInfo.deviceId !== deviceId) return undefined;
  return sessionInfo;
}

export function getExactSessionProjectInfo(
  sessionInfo: SessionProjectInfo | undefined,
  deviceId: string,
  explicitProjectPath: string | undefined,
): SessionProjectInfo | undefined {
  const info = getDeviceSessionInfo(sessionInfo, deviceId);
  if (!info) return undefined;
  const trimmed = explicitProjectPath?.trim();
  if (trimmed && info.projectPath?.trim() !== trimmed) return undefined;
  return info;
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

export function pendingProjectPath(sessionID: string, explicitProjectPath: string | undefined, sessionProjectIndex: Record<string, SessionProjectInfo>, deviceId: string) {
  if (explicitProjectPath) return explicitProjectPath;
  return getDeviceSessionInfo(sessionProjectIndex[sessionID], deviceId)?.projectPath || "";
}

export function questionDirectoryQuery(projectPath: string) {
  return projectPath ? new URLSearchParams({ directory: projectPath }).toString() : undefined;
}
