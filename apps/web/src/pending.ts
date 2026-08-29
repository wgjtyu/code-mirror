import { PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";

export function getDeviceSessionInfo(sessionInfo: SessionProjectInfo | undefined, deviceId: string): SessionProjectInfo | undefined {
  if (!sessionInfo) return undefined;
  if (!sessionInfo.deviceId) return undefined;
  if (sessionInfo.deviceId !== deviceId) return undefined;
  return sessionInfo;
}

export function sessionProjectIndexKey(deviceId: string, sessionID: string): string {
  return `${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionID)}`;
}

export function sessionProjectIndexSessionId(key: string, info: SessionProjectInfo): string {
  if (!info.deviceId) return key;
  const prefix = `${encodeURIComponent(info.deviceId)}:`;
  if (!key.startsWith(prefix)) return key;
  try {
    return decodeURIComponent(key.slice(prefix.length));
  } catch {
    return "";
  }
}

export function getSessionProjectInfo(sessionProjectIndex: Record<string, SessionProjectInfo>, sessionID: string, deviceId: string): SessionProjectInfo | undefined {
  return getDeviceSessionInfo(sessionProjectIndex[sessionProjectIndexKey(deviceId, sessionID)] || sessionProjectIndex[sessionID], deviceId);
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
  return getSessionProjectInfo(sessionProjectIndex, sessionID, deviceId)?.projectPath || "";
}

export function questionDirectoryQuery(projectPath: string, sessionID = "") {
  if (!projectPath && !sessionID) return undefined;
  return new URLSearchParams({ ...(projectPath ? { directory: projectPath } : {}), ...(sessionID ? { sessionId: sessionID } : {}) }).toString();
}
