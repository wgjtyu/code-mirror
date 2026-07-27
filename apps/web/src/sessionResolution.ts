import { MutableRefObject } from "react";
import { ProjectResource, SessionResource, logFrontend } from "./api";
import { PendingPermission } from "./store";
import { Session } from "./api";
import { formatJSON, redactMessagePart, shortSessionID, truncateText } from "./messageUtils";
import { projectName } from "./appHelpers";
import { useWebStore } from "./store";

type SessionResolutionDeps = {
  sessionsRef: MutableRefObject<Session[]>;
  pendingTaskSessionsRef: MutableRefObject<Record<string, { title?: string; projectPath?: string; createdAt?: number }>>;
  sessionResourcesRef: MutableRefObject<SessionResource[]>;
  projectResourcesRef: MutableRefObject<ProjectResource[]>;
  loggedPermissionIdsRef: MutableRefObject<Set<string>>;
};

export function createSessionResolution(deps: SessionResolutionDeps) {
  const { sessionsRef, pendingTaskSessionsRef, sessionResourcesRef, projectResourcesRef, loggedPermissionIdsRef } = deps;

  function logPermissionRequested(permission: PendingPermission) {
    const identity = `${encodeURIComponent(permission.deviceId || "_")}:${encodeURIComponent(permission.id || "_")}`;
    if (loggedPermissionIdsRef.current.has(identity)) return;
    loggedPermissionIdsRef.current.add(identity);
    const metadataKeys = permission.metadata ? Object.keys(permission.metadata) : [];
    void logFrontend("warn", "permission requested", {
      permissionID: permission.id,
      sessionID: permission.sessionID,
      messageID: permission.messageID,
      callID: permission.callID,
      type: permission.type,
      title: permission.title,
      pattern: permission.pattern,
      metadataKeys,
      hasMetadata: metadataKeys.length > 0,
      detailReason: metadataKeys.length > 0 ? "metadata_present" : "metadata_missing_permission_details_unavailable",
      preview: permission.metadata ? truncateText(formatJSON(redactMessagePart(permission.metadata)), 3000) : undefined,
    });
  }

  function resolveSessionTitle(sessionID: string) {
    if (!sessionID) return "Session";
    const pendingTaskSessions = pendingTaskSessionsRef.current;
    const sessionResources = sessionResourcesRef.current;
    const pendingTitle = pendingTaskSessions[sessionID]?.title?.trim();
    if (pendingTitle) return pendingTitle;
    const currentTitle = sessionsRef.current.find((session) => session.id === sessionID)?.title?.trim();
    if (currentTitle) return currentTitle;
    const cachedTitle = Object.values(useWebStore.getState().sessionsByProjectKey)
      .flat()
      .find((session) => session.id === sessionID)?.title?.trim();
    if (cachedTitle) return cachedTitle;
    const resourceTitle = sessionResources.find((session) => session.id === sessionID)?.title?.trim();
    if (resourceTitle) return resourceTitle;
    const indexedTitle = useWebStore.getState().sessionProjectIndex[sessionID]?.title?.trim();
    if (indexedTitle) return indexedTitle;
    return `Session ${shortSessionID(sessionID)}`;
  }

  function resolveNotificationContext(sessionID: string, explicitProjectPath?: string) {
    const sessionTitle = resolveSessionTitle(sessionID);
    const pendingTaskSessions = pendingTaskSessionsRef.current;
    const sessionResources = sessionResourcesRef.current;
    const projectResources = projectResourcesRef.current;
    const store = useWebStore.getState();
    const indexed = store.sessionProjectIndex[sessionID];
    const sessionRef = sessionsRef.current.find((session) => session.id === sessionID);
    const cachedSession = Object.values(store.sessionsByProjectKey)
      .flat()
      .find((session) => session.id === sessionID);
    const resourceSession = sessionResources.find((session) => session.id === sessionID);
    const projectPath = explicitProjectPath?.trim()
      || pendingTaskSessions[sessionID]?.projectPath?.trim()
      || indexed?.projectPath?.trim()
      || sessionRef?.directory?.trim()
      || cachedSession?.directory?.trim()
      || resourceSession?.directory?.trim()
      || "";
    const resourceTitle = projectPath ? projectResources.find((project) => project.directory === projectPath)?.title?.trim() : "";
    return {
      projectName: resourceTitle || (projectPath ? projectName(projectPath) : ""),
      sessionName: sessionTitle,
    };
  }

  return { logPermissionRequested, resolveSessionTitle, resolveNotificationContext };
}
