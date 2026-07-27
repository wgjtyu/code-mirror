import { RefObject } from "react";
import { MessageBundle, Session, Todo, logFrontend } from "./api";
import { PendingPermission, PendingQuestion, useWebStore } from "./store";
import { isSubAgentSession } from "./sessionFilters";

export type SessionStatusType = "unknown" | "idle" | "busy" | "retry" | "attention";

export type SessionStatusDetail = {
  type: SessionStatusType;
  attempt?: number;
  message?: string;
  next?: number;
};

export type OpencodeEvent = {
	type: string;
	deviceId?: string;
	projectID?: string;
	projectPath?: string;
  sessionID?: string;
  permissionID?: string;
  questionID?: string;
  messageID?: string;
  partID?: string;
  status?: SessionStatusType;
  statusDetail?: SessionStatusDetail;
  completed?: boolean;
  messageInfo?: Record<string, unknown>;
  part?: Record<string, unknown>;
  delta?: string;
  session?: Session;
  todos?: Todo[];
  permission?: PendingPermission;
  question?: PendingQuestion;
};

type UseOpencodeEventsOptions = {
  activeOpencodeProjectIdRef: RefObject<string>;
  activeProjectPathRef: RefObject<string>;
  notifiedPermissionIdsRef: RefObject<Set<string>>;
  notifiedQuestionIdsRef: RefObject<Set<string>>;
  selectedDeviceIdRef: RefObject<string>;
  selectedSessionIdRef: RefObject<string>;
  visibleSessionKeysRef: RefObject<Set<string>>;
  hasPendingInteractionForSession: (sessionID: string) => boolean;
  logPermissionRequested: (permission: PendingPermission) => void;
  notifyPermissionRequested: (permission: PendingPermission) => void;
  notifyQuestionRequested: (question: PendingQuestion) => void;
  onInboxInteractionDiscovered?: (kind: "permission" | "question", item: PendingPermission | PendingQuestion) => void;
  removePendingPermission: (permissionID: string, deviceId: string) => void;
  removePendingQuestion: (questionID: string, deviceId: string) => void;
  rememberSessionProjects: (sessions: Session[], fallbackProjectPath?: string) => void;
  resolvePendingProjectPath: (sessionID: string, explicitProjectPath?: string) => string;
  resolvePendingSessionProject: (sessionID: string) => void;
  setMessages: (value: MessageBundle[] | ((current: MessageBundle[]) => MessageBundle[])) => void;
  setSessionStatus: (status: SessionStatusType) => void;
  setSessionStatusDetail: (status: SessionStatusDetail) => void;
  setSessions: (value: Session[] | ((current: Session[]) => Session[])) => void;
  scrollMessagesToEnd: () => void;
  scrollMessagesToEndIfNearBottom: () => void;
  stringPartValue: (value: unknown) => string;
  upsertMessageInfo: (messages: MessageBundle[], info: Record<string, unknown>) => MessageBundle[];
  upsertMessagePart: (messages: MessageBundle[], part: Record<string, unknown>, delta?: string) => MessageBundle[];
  upsertPendingPermission: (permission: PendingPermission) => void;
  upsertPendingQuestion: (question: PendingQuestion) => void;
  upsertSession: (sessions: Session[], session: Session) => Session[];
  removeMessagePart: (messages: MessageBundle[], messageID: string, partID: string) => MessageBundle[];
};

export function useOpencodeEvents(options: UseOpencodeEventsOptions) {
  function applyOpencodeEvent(event: OpencodeEvent) {
    const storeIdentity = useWebStore.getState();
    const currentDeviceId = event.deviceId || storeIdentity.selectedDeviceId;
    const currentProjectId = options.activeOpencodeProjectIdRef.current;
    const currentProjectPath = options.activeProjectPathRef.current;
    const currentSessionId = storeIdentity.selectedSessionId;
    if (event.deviceId && event.deviceId !== storeIdentity.selectedDeviceId) return;
    if ((event.type === "permission.asked" || event.type === "permission.updated") && event.permission) {
      const projectPath = options.resolvePendingProjectPath(event.permission.sessionID, event.permission.projectPath || event.projectPath);
      const permission = {
        ...event.permission,
        deviceId: event.permission.deviceId || currentDeviceId,
        projectPath,
      };
      if (!projectPath) void options.resolvePendingSessionProject(event.permission.sessionID);
      const alreadyPending = useWebStore.getState().pendingPermissions.some((current) => current.id === permission.id && current.deviceId === permission.deviceId);
      options.upsertPendingPermission(permission);
      options.logPermissionRequested(permission);
      if (permission.sessionID === currentSessionId) options.setSessionStatus("attention");
      if (!alreadyPending) options.notifyPermissionRequested(permission);
      if (!alreadyPending && event.type === "permission.asked") {
        options.onInboxInteractionDiscovered?.("permission", permission);
      }
      return;
    }
    if (event.type === "permission.replied" && event.permissionID) {
      const deviceId = event.permission?.deviceId || options.selectedDeviceIdRef.current;
      options.removePendingPermission(event.permissionID, deviceId);
      options.notifiedPermissionIdsRef.current.delete(`${encodeURIComponent(deviceId || "_")}:${encodeURIComponent(event.permissionID)}`);
      return;
    }
    if (event.type === "question.asked" && event.question) {
      const projectPath = options.resolvePendingProjectPath(event.question.sessionID, event.question.projectPath || event.projectPath);
      const question = {
        ...event.question,
        deviceId: event.question.deviceId || currentDeviceId,
        projectPath,
      };
      if (!projectPath) void options.resolvePendingSessionProject(event.question.sessionID);
      const alreadyPending = useWebStore.getState().pendingQuestions.some((current) => current.id === question.id && current.deviceId === question.deviceId);
      options.upsertPendingQuestion(question);
      if (question.sessionID === currentSessionId) options.setSessionStatus("attention");
      if (!alreadyPending) options.notifyQuestionRequested(question);
      if (!alreadyPending) options.onInboxInteractionDiscovered?.("question", question);
      return;
    }
    if ((event.type === "question.replied" || event.type === "question.rejected") && event.questionID) {
      const deviceId = event.question?.deviceId || options.selectedDeviceIdRef.current;
      options.removePendingQuestion(event.questionID, deviceId);
      options.notifiedQuestionIdsRef.current.delete(`${encodeURIComponent(deviceId || "_")}:${encodeURIComponent(event.questionID)}`);
      return;
    }
    if (event.type === "session.status") {
      const projectPath = resolveEventProjectPath(event, currentDeviceId);
      if (event.sessionID && projectPath && isKnownMainSession(currentDeviceId, projectPath, event.sessionID)) {
        const nextStatus = event.status && event.status !== "unknown" ? event.status : "idle";
        useWebStore.getState().setSessionRuntimeStatus(currentDeviceId, projectPath, event.sessionID, nextStatus);
      }
      if (event.sessionID === currentSessionId) {
        const status = options.hasPendingInteractionForSession(event.sessionID) ? "attention" : event.status || "unknown";
        options.setSessionStatus(status);
        options.setSessionStatusDetail({ ...(event.statusDetail || { type: status }), type: status });
        return;
      }
      return;
    }
    if (event.type === "session.idle") {
      const projectPath = resolveEventProjectPath(event, currentDeviceId);
      if (event.sessionID && projectPath && isKnownMainSession(currentDeviceId, projectPath, event.sessionID)) {
        useWebStore.getState().setSessionRuntimeStatus(currentDeviceId, projectPath, event.sessionID, "idle");
      }
      if (event.sessionID === currentSessionId) {
        options.setSessionStatus("idle");
        options.setSessionStatusDetail({ type: "idle" });
        return;
      }
      return;
    }
    if (event.type === "session.updated" && event.session) {
      const session = event.session;
      const eventProjectId = sessionEventProjectID(event);
      logSessionEvent("received", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId);
      if (isSubAgentSession(session)) {
        logSessionEvent("dropped", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "sub_agent");
        return;
      }
      const project = projectForEvent(currentDeviceId, eventProjectId);
      const projectPath = project?.worktree || "";
      const sameProject = Boolean(eventProjectId && currentProjectId && eventProjectId === currentProjectId);
      if (!eventProjectId) {
        logSessionEvent("dropped", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "project_id_missing", projectPath);
        return;
      }
      if (!sameProject && !projectPath) {
        logSessionEvent("cache_skipped", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "project_not_found", projectPath);
        return;
      }
      logSessionEvent("applying", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", projectPath);
      options.rememberSessionProjects([session], projectPath);
      if (!sameProject) {
        const nextSessions = cacheProjectSession(currentDeviceId, projectPath, session, new Set());
        logSessionEvent("cache_updated", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", projectPath, [], nextSessions);
        return;
      }
      options.setSessions((current) => {
        const nextSessions = visibleAwareUpsertSession(current, session, options.visibleSessionKeysRef.current, options.upsertSession);
        logSessionEvent("applied", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", projectPath, current, nextSessions);
        queueMicrotask(() => {
          cacheProjectSessions(currentDeviceId, currentProjectPath, currentSessionId, nextSessions);
          logSessionEvent("cache_updated", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", currentProjectPath, nextSessions, nextSessions);
        });
        return nextSessions;
      });
      return;
    }
    if (event.type === "todo.updated") {
      const sessionID = event.sessionID || "";
      if (!sessionID) {
        void logFrontend("warn", "frontend todo event dropped", { reason: "session_id_missing", activeProjectPath: currentProjectPath, selectedSessionID: currentSessionId });
        return;
      }
      useWebStore.getState().setSessionTodos(`${currentDeviceId}:${sessionID}`, event.todos || []);
      void logFrontend("info", sessionID === currentSessionId ? "frontend todo event applied" : "frontend todo event cached", {
        activeProjectPath: currentProjectPath,
        selectedSessionID: currentSessionId,
        eventSessionID: sessionID,
        todoCount: event.todos?.length || 0,
      });
      return;
    }
    if (event.type === "message.updated") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      const sessionID = messageInfoSessionID(event, options.stringPartValue);
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return;
      }
      const messageInfo = event.messageInfo;
      if (!messageInfo) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_info_missing");
        return;
      }
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => options.upsertMessageInfo(messages, messageInfo));
        logMessageEvent("cached", event, currentSessionId, currentProjectPath, options.stringPartValue);
        return;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => options.upsertMessageInfo(current, messageInfo));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
      options.scrollMessagesToEndIfNearBottom();
      return;
    }
    if (event.type === "message.removed") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      const sessionID = event.sessionID || "";
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return;
      }
      if (!event.messageID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_id_missing");
        return;
      }
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => messages.filter((message) => message.info.id !== event.messageID));
        logMessageEvent("cached", event, currentSessionId, currentProjectPath, options.stringPartValue);
        return;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => current.filter((message) => message.info.id !== event.messageID));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
      return;
    }
    if (event.type === "message.part.updated") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      if (!event.part) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "part_missing");
        return;
      }
      const part = normalizedMessagePart(event, options.stringPartValue);
      const sessionID = options.stringPartValue(part.sessionID) || event.sessionID || "";
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return;
      }
      if (!options.stringPartValue(part.messageID)) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_id_missing");
        return;
      }
      if (!options.stringPartValue(part.id)) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "part_id_missing");
        return;
      }
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => options.upsertMessagePart(messages, part, event.delta));
        logMessageEvent("cached", { ...event, part }, currentSessionId, currentProjectPath, options.stringPartValue);
        return;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => options.upsertMessagePart(current, part, event.delta));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
      options.scrollMessagesToEndIfNearBottom();
      return;
    }
    if (event.type === "message.part.removed") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      const sessionID = event.sessionID || "";
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return;
      }
      if (!event.messageID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_id_missing");
        return;
      }
      if (!event.partID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "part_id_missing");
        return;
      }
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => options.removeMessagePart(messages, event.messageID!, event.partID!));
        logMessageEvent("cached", event, currentSessionId, currentProjectPath, options.stringPartValue);
        return;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => options.removeMessagePart(current, event.messageID!, event.partID!));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
    }
  }

  return { applyOpencodeEvent };
}

type EventSummaryKind = "message" | "session";
type EventSummaryAction = "received" | "applied" | "cached" | "dropped" | "applying" | "cache_updated" | "cache_skipped";

const eventSummary: Record<EventSummaryKind, Record<string, number>> = { message: {}, session: {} };
let eventSummaryTimer: ReturnType<typeof setTimeout> | undefined;

function logMessageEvent(action: "received" | "applied" | "cached" | "dropped", event: OpencodeEvent, selectedSessionId: string, activeProjectPath: string, stringPartValue: (value: unknown) => string, reason = "") {
  const partSessionID = stringPartValue(event.part?.sessionID) || stringPartValue(event.part?.sessionId);
  const partMessageID = stringPartValue(event.part?.messageID) || stringPartValue(event.part?.messageId);
  const partID = stringPartValue(event.part?.id) || event.partID || "";
  if (action !== "dropped" && import.meta.env.MODE !== "test") {
    summarizeEvent("message", action, event.type, event.sessionID || partSessionID || "", selectedSessionId);
    return;
  }
  void logFrontend(action === "dropped" ? "warn" : "info", `frontend message event ${action}`, {
    activeProjectPath,
    eventProjectPath: event.projectPath,
    eventSessionID: event.sessionID,
    eventType: event.type,
    messageID: event.messageID || partMessageID || stringPartValue(event.messageInfo?.id),
    partID,
    partMessageID,
    partSessionID,
    reason,
    selectedSessionID: selectedSessionId,
  });
}

function logSessionEvent(action: "received" | "applying" | "applied" | "cache_updated" | "cache_skipped" | "dropped", event: OpencodeEvent, selectedSessionId: string, activeProjectPath: string, selectedDeviceId: string, activeProjectID: string, eventProjectID: string, reason = "", resolvedProjectPath = "", beforeSessions: Session[] = [], afterSessions: Session[] = []) {
  const session = event.session;
  const projectPath = resolvedProjectPath || event.projectPath || "";
  const beforeSessionIDs = beforeSessions.map((item) => item.id).filter(Boolean);
  const afterSessionIDs = afterSessions.map((item) => item.id).filter(Boolean);
  const eventSessionID = event.sessionID || session?.id || "";
  if (action !== "dropped" && action !== "cache_skipped" && import.meta.env.MODE !== "test") {
    summarizeEvent("session", action, event.type, eventSessionID, selectedSessionId);
    return;
  }
  void logFrontend(action === "dropped" || action === "cache_skipped" ? "warn" : "info", `frontend session event ${action}`, {
    activeProjectID,
    activeProjectPath,
    addedToCurrentList: Boolean(eventSessionID && !beforeSessionIDs.includes(eventSessionID) && afterSessionIDs.includes(eventSessionID)),
    afterSessionIDs,
    beforeSessionIDs,
    crossProject: Boolean(activeProjectID && eventProjectID && activeProjectID !== eventProjectID),
    currentSessionCount: beforeSessions.length,
    eventProjectID,
    eventProjectPath: event.projectPath,
    eventSessionID,
    eventType: event.type,
    nextSessionCount: afterSessions.length,
    projectPath,
    reason,
    selectedDeviceID: selectedDeviceId,
    selectedSessionID: selectedSessionId,
    sessionDirectory: session?.directory,
    sessionProjectID: session?.projectID,
  });
}

function summarizeEvent(kind: EventSummaryKind, action: EventSummaryAction, eventType: string, sessionID: string, selectedSessionID: string) {
  const key = `${eventType || "unknown"}:${action}:${sessionID === selectedSessionID ? "selected" : "other"}`;
  eventSummary[kind][key] = (eventSummary[kind][key] || 0) + 1;
  if (eventSummaryTimer) return;
  eventSummaryTimer = setTimeout(() => {
    eventSummaryTimer = undefined;
    flushEventSummary();
  }, 10_000);
}

function flushEventSummary() {
  const message = eventSummary.message;
  const session = eventSummary.session;
  eventSummary.message = {};
  eventSummary.session = {};
  if (Object.keys(message).length === 0 && Object.keys(session).length === 0) return;
  void logFrontend("info", "frontend event summary", { message, session });
}

function sessionEventProjectID(event: OpencodeEvent) {
  return event.projectID || event.session?.projectID || "";
}

function projectForEvent(deviceId: string, projectId: string) {
  if (!deviceId || !projectId) return undefined;
  return (useWebStore.getState().projectsByDeviceId[deviceId] || []).find((project) => project.id === projectId);
}

function cacheProjectSession(deviceId: string, projectPath: string, session: Session, visibleSessionKeys: Set<string>) {
  if (!deviceId || !projectPath || !session.id) return [];
  const store = useWebStore.getState();
  const key = `${deviceId}:${projectPath}`;
  const current = store.sessionsByProjectKey[key] || [];
  const nextSessions = visibleAwareUpsertSession(current, session, visibleSessionKeys, upsertCachedSession);
  const selectedSessionId = store.selectedSessionIdByProjectKey[key] || nextSessions[0]?.id || "";
  const hasOlder = store.hasOlderSessionsByProjectKey[key] ?? nextSessions.length >= 30;
  store.setProjectSessionCache(key, nextSessions, selectedSessionId, hasOlder);
  return nextSessions;
}

function upsertCachedSession(sessions: Session[], session: Session) {
  const index = sessions.findIndex((item) => item.id === session.id);
  if (index < 0) return [session, ...sessions];
  return sessions.map((item, itemIndex) => itemIndex === index ? { ...item, ...session } : item);
}

function visibleAwareUpsertSession(sessions: Session[], session: Session, visibleSessionKeys: Set<string>, upsert: (sessions: Session[], session: Session) => Session[]) {
  const nextSessions = upsert(sessions, session);
  if (!session.id || visibleSessionKeys.has(session.id)) return nextSessions;
  return moveSessionAfterVisibleRange(nextSessions, session.id, visibleSessionKeys);
}

function moveSessionAfterVisibleRange(sessions: Session[], sessionID: string, visibleSessionKeys: Set<string>) {
  const currentIndex = sessions.findIndex((session) => session.id === sessionID);
  if (currentIndex < 0) return sessions;
  const nextSessions = [...sessions];
  const [session] = nextSessions.splice(currentIndex, 1);
  let insertIndex = -1;
  for (let index = 0; index < nextSessions.length; index += 1) {
    if (visibleSessionKeys.has(nextSessions[index].id)) insertIndex = index;
  }
  nextSessions.splice(insertIndex + 1, 0, session);
  return nextSessions;
}

function cacheProjectSessions(deviceId: string, projectPath: string, selectedSessionId: string, sessions: Session[]) {
  if (!deviceId || !projectPath || sessions.length === 0) return;
  const store = useWebStore.getState();
  const key = `${deviceId}:${projectPath}`;
  const hasOlder = store.hasOlderSessionsByProjectKey[key] ?? sessions.length >= 30;
  store.setProjectSessionCache(key, sessions, selectedSessionId, hasOlder);
}

function cacheSessionMessages(deviceId: string, sessionId: string, updater: (messages: MessageBundle[]) => MessageBundle[]) {
  if (!deviceId || !sessionId) return;
  const store = useWebStore.getState();
  const key = `${deviceId}:${sessionId}`;
  const current = deviceId === store.selectedDeviceId && sessionId === store.selectedSessionId
    ? store.messages
    : store.messagesBySessionKey[key] || [];
  store.setSessionMessageCache(key, updater(current));
}

function cacheCurrentSessionMessages(deviceId: string, sessionId: string) {
  if (!deviceId || !sessionId) return;
  const store = useWebStore.getState();
  store.setSessionMessageCache(`${deviceId}:${sessionId}`, store.messages);
}

function messageInfoSessionID(event: OpencodeEvent, stringPartValue: (value: unknown) => string) {
  return stringPartValue(event.messageInfo?.sessionID)
    || stringPartValue(event.messageInfo?.sessionId)
    || event.sessionID
    || "";
}

function normalizedMessagePart(event: OpencodeEvent, stringPartValue: (value: unknown) => string) {
  const part = { ...(event.part || {}) };
  if (!stringPartValue(part.sessionID) && event.sessionID) part.sessionID = event.sessionID;
  if (!stringPartValue(part.messageID) && event.messageID) part.messageID = event.messageID;
  if (!stringPartValue(part.id) && event.partID) part.id = event.partID;
  return part;
}

function resolveEventProjectPath(event: OpencodeEvent, deviceId: string): string {
  if (event.projectPath) return event.projectPath;
  if (event.sessionID) {
    const mapped = useWebStore.getState().sessionProjectIndex[event.sessionID]?.projectPath;
    if (mapped) return mapped;
    const project = (useWebStore.getState().projectsByDeviceId[deviceId] || []).find((item) =>
      (useWebStore.getState().sessionsByProjectKey[`${deviceId}:${item.worktree}`] || []).some((session) => session.id === event.sessionID)
    );
    if (project) return project.worktree;
  }
  return "";
}

function isKnownMainSession(deviceId: string, projectPath: string, sessionId: string): boolean {
  if (!deviceId || !projectPath || !sessionId) return false;
  const projectKey = `${deviceId}:${projectPath}`;
  const mainSessionIDs = useWebStore.getState().mainSessionIDsByProjectKey[projectKey];
  if (!Array.isArray(mainSessionIDs)) return false;
  return mainSessionIDs.includes(sessionId);
}
