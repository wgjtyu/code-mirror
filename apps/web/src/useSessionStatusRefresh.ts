import { MutableRefObject } from "react";
import { errorMessage, isObject, pendingTaskDebugInfo } from "./appHelpers";
import { logFrontend, opencode, Session } from "./api";
import { normalizeSessionStatusDetail } from "./sessionStatus";
import { SessionStatusDetail } from "./useOpencodeEvents";

type UseSessionStatusRefreshOptions = {
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  activeDirectoryRef: MutableRefObject<string>;
  selectedSession: Session | undefined;
  projectPathInput: string;
  pendingTaskSessionIds: string[];
  pendingTaskSessions: Record<string, { title?: string; projectPath?: string; createdAt?: number }>;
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

  async function refreshSessionStatuses(sessionIDs: string[], reason: string, requestProjectPath = statusRequestDirectory()) {
    const deviceID = selectedDeviceIdRef.current;
    if (!deviceID) return;
    void logFrontend("info", "session status refresh request", {
      activeProjectPath: activeDirectoryRef.current,
      deviceID,
      reason,
      requestProjectPath,
      selectedSessionID: selectedSessionIdRef.current,
      sessionIDs,
    });
    try {
      const statuses = await opencode<Record<string, unknown>>(deviceID, {
        method: "GET",
        path: "/session/status",
        query: statusQuery(sessionIDs),
        projectPath: requestProjectPath,
      });
      const returnedSessionIDs = isObject(statuses) ? Object.keys(statuses) : [];
      const missingSessionIDs = sessionIDs.filter((sessionID) => !returnedSessionIDs.includes(sessionID));
      void logFrontend("info", "session status refresh response", {
        missingSessionIDs,
        reason,
        requestProjectPath,
        requestedSessionIDs: sessionIDs,
        returnedSessionIDs,
        statusCount: returnedSessionIDs.length,
      });
      for (const sessionID of sessionIDs) {
        const statusEntry = statuses?.[sessionID];
        const pendingTask = pendingTaskSessions[sessionID];
        const isPendingTaskSession = Boolean(pendingTask || pendingTaskSessionIds.includes(sessionID));
        const pendingTaskProjectPath = pendingTask?.projectPath || "";
        const projectPathMismatch = Boolean(pendingTaskProjectPath && requestProjectPath && pendingTaskProjectPath !== requestProjectPath);
        if (!statusEntry) {
          void logFrontend("info", "session missing from status refresh; keeping pending", {
            activeProjectPath: activeDirectoryRef.current,
            pendingTaskProjectPath,
            pendingTaskTitle: pendingTask?.title || "",
            projectPathMismatch,
            reason,
            requestProjectPath,
            returnedSessionIDs,
            selectedSessionId: selectedSessionIdRef.current,
            sessionID,
          });
          if (sessionID === selectedSessionIdRef.current) setSessionStatusDetail({ type: hasPendingInteractionForSession(sessionID) ? "attention" : isPendingTaskSession ? "unknown" : "idle" });
          continue;
        }

        const detail = normalizeSessionStatusDetail(statusEntry);
        if (sessionID === selectedSessionIdRef.current && detail.type !== "unknown") {
          setSessionStatusDetail(hasPendingInteractionForSession(sessionID) ? { type: "attention" } : detail);
        }
        if (detail.type === "idle") {
          void logFrontend("info", "task completed from status refresh", {
            pendingTaskProjectPath,
            pendingTaskTitle: pendingTask?.title || "",
            projectPathMismatch,
            reason,
            requestProjectPath,
            sessionID,
            statusDetail: detail,
          });
          notifyTaskCompleted(sessionID);
        } else if (isPendingTaskSession) {
          void logFrontend("info", "pending task status refresh not idle", {
            activeProjectPath: activeDirectoryRef.current,
            pendingTaskProjectPath,
            pendingTaskTitle: pendingTask?.title || "",
            projectPathMismatch,
            reason,
            requestProjectPath,
            selectedSessionID: selectedSessionIdRef.current,
            sessionID,
            statusDetail: detail,
            statusEntry,
          });
        }
      }
    } catch (err) {
      void logFrontend("warn", "session status refresh failed", { reason, error: errorMessage(err) });
    }
  }

  async function refreshSelectedSessionStatus(reason: string) {
    const sessionID = selectedSessionIdRef.current;
    if (!sessionID) return;
    await refreshSessionStatuses([sessionID], reason, statusRequestDirectory());
  }

  async function refreshPendingSessionStatuses(reason: string) {
    const sessionIDs = Array.from(new Set([...pendingTaskSessionIds, selectedSessionIdRef.current].filter(Boolean)));
    if (sessionIDs.length === 0) return;
    const groups = statusRefreshGroups(sessionIDs, statusRequestDirectory());
    void logFrontend("info", "pending session status refresh scheduled", {
      activeProjectPath: activeDirectoryRef.current,
      pendingTaskSessionIDs: pendingTaskSessionIds,
      pendingTaskSessions: pendingTaskDebugInfo(pendingTaskSessions),
      reason,
      requestGroups: groups,
      selectedSessionID: selectedSessionIdRef.current,
      sessionIDs,
    });
    await Promise.all(groups.map((group) => refreshSessionStatuses(group.sessionIDs, reason, group.projectPath)));
  }

  return {
    refreshPendingSessionStatuses,
    refreshSelectedSessionStatus,
    refreshSessionStatuses,
    statusRequestDirectory,
  };
}
