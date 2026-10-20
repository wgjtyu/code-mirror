import { MutableRefObject } from "react";
import { errorMessage, isObject, pendingTaskDebugInfo } from "./appHelpers";
import { isValidPiSessionId, logFrontend, Session } from "./api";
import { normalizeSessionStatusDetail } from "./sessionStatus";
import { SessionStatusDetail } from "./sessionStatus";

type UseSessionStatusRefreshOptions = {
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  activeDirectoryRef: MutableRefObject<string>;
  selectedSession: Session | undefined;
  projectPathInput: string;
  pendingTaskSessionIds: string[];
  pendingTaskSessions: Record<string, { title?: string; projectPath?: string; createdAt?: number; deviceId?: string }>;
  sessionActivityVersionRef: MutableRefObject<Map<string, number>>;
  setSessionStatusDetail: (detail: SessionStatusDetail) => void;
  hasPendingInteractionForSession: (sessionID: string) => boolean;
  notifyTaskCompleted: (sessionID: string) => void;
};

export function useSessionStatusRefresh({
  selectedDeviceIdRef,
  selectedSessionIdRef,
  activeDirectoryRef,
  selectedSession,
  projectPathInput,
  pendingTaskSessionIds,
  pendingTaskSessions,
  sessionActivityVersionRef,
  setSessionStatusDetail,
  hasPendingInteractionForSession,
  notifyTaskCompleted,
}: UseSessionStatusRefreshOptions) {
  function statusRequestDirectory() {
    return selectedSession?.directory || activeDirectoryRef.current || projectPathInput.trim();
  }

  function statusRefreshGroups(sessionIDs: string[], fallbackProjectPath: string) {
    const groups = new Map<string, string[]>();
    for (const sessionID of sessionIDs) {
      const deviceId = pendingTaskSessions[sessionID]?.deviceId;
      if (deviceId && deviceId !== selectedDeviceIdRef.current) continue;
      const projectPath = pendingTaskSessions[sessionID]?.projectPath || fallbackProjectPath;
      const key = projectPath || fallbackProjectPath;
      groups.set(key, [...(groups.get(key) || []), sessionID]);
    }
    return Array.from(groups.entries()).map(([projectPath, groupedSessionIDs]) => ({ projectPath, sessionIDs: groupedSessionIDs }));
  }

  function statusQuery(sessionIDs: string[]) {
    const ids = Array.from(new Set(sessionIDs.filter(Boolean)));
    if (ids.length === 0) return "";
    return new URLSearchParams({ cmSessionIds: ids.join(",") }).toString();
  }

  async function refreshPendingSessionStatuses() {}

  async function refreshSelectedSessionStatus() {}

  async function refreshSessionStatuses(sessionIDs: string[], reason: string) {
    void logFrontend("info", "session status refresh skipped: Pi sessions use realtime status", {
      reason,
      sessionIDs: sessionIDs.filter(isValidPiSessionId),
    });
  }

  return {
    refreshPendingSessionStatuses,
    refreshSelectedSessionStatus,
    refreshSessionStatuses,
    statusRequestDirectory,
  };
}
