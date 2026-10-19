import { RefObject, useEffect, useRef } from "react";
import { MessageBundle, Session, Todo, logFrontend, opencode } from "./api";
import { compareCanonicalMessages, mergeMessageBundles } from "./messageReducers";
import { normalizeMessageBundle } from "./messageNormalization";
import { createdTimeValue } from "./messageUtils";
import { getExactSessionProjectInfo } from "./pending";
import { PendingPermission, PendingQuestion, useWebStore } from "./store";
import { isSubAgentSession } from "./sessionFilters";
import { interactionCompositeKeyForItem } from "./interactionIdentity";

export type SessionStatusType = "unknown" | "idle" | "busy" | "retry" | "attention";

export type SessionStatusDetail = {
  type: SessionStatusType;
  attempt?: number;
  message?: string;
  next?: number;
};

export type OpencodeEvent = {
	type: string;
	cloudOrigin?: boolean;
	deviceId?: string;
	action?: string;
	resourceType?: string;
	projectID?: string;
  projectPath?: string;
  preferenceRevision?: string;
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
  deletedSessionIDs?: string[];
};

type PendingMessageLookup = {
  deviceId: string;
  sessionID: string;
  messageID: string;
  projectPath: string;
  generation: number;
  failures: number;
  staleResponses: number;
  windowWaits: number;
  cancelled: boolean;
  running: boolean;
  resolvedMessage?: MessageBundle;
  controller?: AbortController;
  restartTimer?: ReturnType<typeof setTimeout>;
};

const MAX_PENDING_MESSAGE_LOOKUPS = 16;
const MAX_MESSAGE_LOOKUP_FAILURES = 3;
const MAX_STALE_MESSAGE_RESPONSES = 12;
const MAX_BATCH_STALE_MESSAGE_RESPONSES = 3;
const MESSAGE_LOOKUP_RESTART_DELAY_MS = 25;
const MESSAGE_WINDOW_WAIT_DELAY_MS = 100;
const MAX_MESSAGE_WINDOW_WAITS = 50;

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
  removePendingPermission: (permissionID: string, deviceId: string, projectPath?: string, sessionId?: string) => void;
  removePendingQuestion: (questionID: string, deviceId: string, projectPath?: string, sessionId?: string) => void;
  rememberSessionProjects: (sessions: Session[], fallbackProjectPath?: string) => void;
  resolvePendingProjectPath: (sessionID: string, explicitProjectPath?: string, deviceId?: string) => string;
  resolvePendingSessionProject: (
    sessionID: string,
    target: { kind: "permission" | "question"; id: string },
    deviceId?: string,
    projectPath?: string,
  ) => Promise<void>;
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
  fetchExactMessage?: (deviceId: string, sessionID: string, messageID: string, projectPath: string, signal: AbortSignal) => Promise<unknown>;
  preferenceAwareProjectRef?: RefObject<boolean>;
  preferenceAwareProjectPathsRef?: RefObject<Set<string>>;
};

export function useOpencodeEvents(options: UseOpencodeEventsOptions) {
  const pendingMessageLookupsRef = useRef<Map<string, PendingMessageLookup>>(new Map());
  const disposedRef = useRef(false);
  const pendingMessageLookups = pendingMessageLookupsRef.current;

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      for (const lookup of pendingMessageLookups.values()) cancelLookup(lookup);
      pendingMessageLookups.clear();
    };
  }, []);

  function applyOpencodeEvent(event: OpencodeEvent): boolean {
    if (disposedRef.current) return false;
    const storeIdentity = useWebStore.getState();
    const currentDeviceId = event.deviceId || storeIdentity.selectedDeviceId;
    const currentProjectId = options.activeOpencodeProjectIdRef.current;
    const currentProjectPath = options.activeProjectPathRef.current;
    const activeProjectPathForMatch = currentProjectPath;
    const currentSessionId = storeIdentity.selectedSessionId;
    if (event.deviceId && event.deviceId !== storeIdentity.selectedDeviceId) return false;
    if (isInteractionEvent(event.type)) return applyOpencodeInteractionEvent(event, true);
    const isSelectedSessionForActiveWorkspace = (sessionID: string, eventProjectPath: string) => {
      if (sessionID !== currentSessionId) return false;
      if (!activeProjectPathForMatch) return false;
      return eventProjectPath !== "" && eventProjectPath === activeProjectPathForMatch;
    };
    if (event.type === "session.status") {
      const projectPath = resolveEventProjectPath(event, currentDeviceId);
      const hasExplicitPath = Boolean(event.projectPath);
      if (event.sessionID && projectPath && isKnownMainSession(currentDeviceId, projectPath, event.sessionID, hasExplicitPath)) {
        const nextStatus = event.status && event.status !== "unknown" ? event.status : "unknown";
        useWebStore.getState().setSessionRuntimeStatus(currentDeviceId, projectPath, event.sessionID, nextStatus);
      }
      if (event.sessionID && projectPath && isSelectedSessionForActiveWorkspace(event.sessionID, projectPath)) {
        const status = options.hasPendingInteractionForSession(event.sessionID) ? "attention" : event.status || "unknown";
        options.setSessionStatus(status);
        options.setSessionStatusDetail({ ...(event.statusDetail || { type: status }), type: status });
        return true;
      }
      return false;
    }
    if (event.type === "session.idle") {
      const projectPath = resolveEventProjectPath(event, currentDeviceId);
      const hasExplicitPath = Boolean(event.projectPath);
      if (event.sessionID && projectPath && isKnownMainSession(currentDeviceId, projectPath, event.sessionID, hasExplicitPath)) {
        useWebStore.getState().setSessionRuntimeStatus(currentDeviceId, projectPath, event.sessionID, "idle");
      }
      if (event.sessionID && projectPath && isSelectedSessionForActiveWorkspace(event.sessionID, projectPath)) {
        options.setSessionStatus("idle");
        options.setSessionStatusDetail({ type: "idle" });
        return true;
      }
      return false;
    }
    if (event.type === "session.updated" && event.session) {
      const session = event.session;
      const eventProjectId = sessionEventProjectID(event);
      logSessionEvent("received", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId);
      if (isSubAgentSession(session)) {
        logSessionEvent("dropped", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "sub_agent");
        return false;
      }
      const hasExplicitPath = Boolean(event.projectPath);
      let projectPath: string;
      let sameProject: boolean;
      if (hasExplicitPath) {
        projectPath = event.projectPath!;
        sameProject = Boolean(currentProjectPath && projectPath === currentProjectPath);
      } else {
        projectPath = resolveEventProjectPath(event, currentDeviceId);
        if (!projectPath && eventProjectId) {
          const project = projectForEvent(currentDeviceId, eventProjectId);
          projectPath = project?.worktree || "";
        }
        const sameProjectByPath = Boolean(projectPath && currentProjectPath && projectPath === currentProjectPath);
        const sameProjectById = Boolean(eventProjectId && currentProjectId && eventProjectId === currentProjectId);
        sameProject = sameProjectByPath || sameProjectById;
      }
      if (!eventProjectId && !projectPath) {
        logSessionEvent("dropped", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "project_identity_missing", projectPath);
        return false;
      }
      if (!sameProject && !projectPath) {
        logSessionEvent("cache_skipped", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "project_not_found", projectPath);
        return false;
      }
      logSessionEvent("applying", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", projectPath);
      const indexedSession = hasExplicitPath ? { ...session, directory: projectPath } : session;
      options.rememberSessionProjects([indexedSession], projectPath);
      if (!sameProject) {
        if (options.preferenceAwareProjectPathsRef?.current.has(projectPath)) {
          const cached = useWebStore.getState().sessionsByProjectKey[`${currentDeviceId}:${projectPath}`] || [];
          if (!cached.some((item) => item.id === indexedSession.id)) return false;
        }
        const nextSessions = cacheProjectSession(currentDeviceId, projectPath, indexedSession, new Set());
        logSessionEvent("cache_updated", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", projectPath, [], nextSessions);
        return true;
      }
      options.setSessions((current) => {
        if (options.preferenceAwareProjectRef?.current && !current.some((item) => item.id === indexedSession.id)) {
          logSessionEvent("dropped", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "unknown_preference_aware_session", projectPath, current, current);
          return current;
        }
        const nextSessions = visibleAwareUpsertSession(current, indexedSession, options.visibleSessionKeysRef.current, options.upsertSession);
        logSessionEvent("applied", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", projectPath, current, nextSessions);
        queueMicrotask(() => {
          cacheProjectSessions(currentDeviceId, currentProjectPath, currentSessionId, nextSessions);
          logSessionEvent("cache_updated", event, currentSessionId, currentProjectPath, currentDeviceId, currentProjectId, eventProjectId, "", currentProjectPath, nextSessions, nextSessions);
        });
        return nextSessions;
      });
      return true;
    }
    if (event.type === "todo.updated") {
      const sessionID = event.sessionID || "";
      if (!sessionID) {
        void logFrontend("warn", "frontend todo event dropped", { reason: "session_id_missing", activeProjectPath: currentProjectPath, selectedSessionID: currentSessionId });
        return false;
      }
      useWebStore.getState().setSessionTodos(`${currentDeviceId}:${sessionID}`, event.todos || []);
      void logFrontend("info", sessionID === currentSessionId ? "frontend todo event applied" : "frontend todo event cached", {
        activeProjectPath: currentProjectPath,
        selectedSessionID: currentSessionId,
        eventSessionID: sessionID,
        todoCount: event.todos?.length || 0,
      });
      return true;
    }
    if (event.type === "message.updated") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      const sessionID = messageInfoSessionID(event, options.stringPartValue);
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return false;
      }
      const messageInfo = event.messageInfo;
      if (!messageInfo) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_info_missing");
        return false;
      }
      const messageID = options.stringPartValue(messageInfo.id);
      const lookup = messageID ? pendingMessageLookups.get(messageLookupKey(currentDeviceId, sessionID, messageID)) : undefined;
      const existing = messageID ? targetMessage(currentDeviceId, sessionID, messageID) : undefined;
      if (lookup && !hasTrustedCreatedTime(existing) && !hasTrustedMessageInfoTime(messageInfo)) {
        hideIncompleteMessage(currentDeviceId, sessionID, messageID);
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "orphan_metadata_incomplete");
        return false;
      }
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => options.upsertMessageInfo(messages, messageInfo));
        logMessageEvent("cached", event, currentSessionId, currentProjectPath, options.stringPartValue);
        return true;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => options.upsertMessageInfo(current, messageInfo));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
      options.scrollMessagesToEndIfNearBottom();
      return true;
    }
    if (event.type === "message.removed") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      const sessionID = event.sessionID || "";
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return false;
      }
      if (!event.messageID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_id_missing");
        return false;
      }
      cancelPendingMessageLookup(messageLookupKey(currentDeviceId, sessionID, event.messageID));
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => messages.filter((message) => message.info.id !== event.messageID));
        logMessageEvent("cached", event, currentSessionId, currentProjectPath, options.stringPartValue);
        return false;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => current.filter((message) => message.info.id !== event.messageID));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
      return true;
    }
    if (event.type === "message.part.updated") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      if (!event.part) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "part_missing");
        return false;
      }
      const part = normalizedMessagePart(event, options.stringPartValue);
      const sessionID = options.stringPartValue(part.sessionID) || event.sessionID || "";
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return false;
      }
      const messageID = options.stringPartValue(part.messageID);
      if (!messageID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_id_missing");
        return false;
      }
      if (!options.stringPartValue(part.id)) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "part_id_missing");
        return false;
      }
      const lookupKey = messageLookupKey(currentDeviceId, sessionID, messageID);
      const lookup = pendingMessageLookups.get(lookupKey);
      const parentMessage = targetMessage(currentDeviceId, sessionID, messageID);
      if (!hasTrustedCreatedTime(parentMessage)) {
        hideIncompleteMessage(currentDeviceId, sessionID, messageID);
        scheduleMessageLookup(event, currentDeviceId, sessionID, messageID, lookupKey);
        logMessageEvent("dropped", { ...event, part }, currentSessionId, currentProjectPath, options.stringPartValue, "orphan_message_part");
        return false;
      }
      if (lookup) invalidateMessageLookup(lookupKey, lookup);
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => options.upsertMessagePart(messages, part, event.delta));
        logMessageEvent("cached", { ...event, part }, currentSessionId, currentProjectPath, options.stringPartValue);
        return true;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => options.upsertMessagePart(current, part, event.delta));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
      options.scrollMessagesToEndIfNearBottom();
      return true;
    }
    if (event.type === "message.part.removed") {
      logMessageEvent("received", event, currentSessionId, currentProjectPath, options.stringPartValue);
      const sessionID = event.sessionID || "";
      if (!sessionID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "session_id_missing");
        return false;
      }
      if (!event.messageID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "message_id_missing");
        return false;
      }
      if (!event.partID) {
        logMessageEvent("dropped", event, currentSessionId, currentProjectPath, options.stringPartValue, "part_id_missing");
        return false;
      }
      const lookupKey = messageLookupKey(currentDeviceId, sessionID, event.messageID);
      const lookup = pendingMessageLookups.get(lookupKey);
      if (lookup) invalidateMessageLookup(lookupKey, lookup);
      if (sessionID !== currentSessionId) {
        cacheSessionMessages(currentDeviceId, sessionID, (messages) => options.removeMessagePart(messages, event.messageID!, event.partID!));
        logMessageEvent("cached", event, currentSessionId, currentProjectPath, options.stringPartValue);
        return true;
      }
      logMessageEvent("applied", event, currentSessionId, currentProjectPath, options.stringPartValue);
      options.setMessages((current) => options.removeMessagePart(current, event.messageID!, event.partID!));
      cacheCurrentSessionMessages(currentDeviceId, currentSessionId);
      return true;
    }
    return false;
  }

  function applyOpencodeInteractionEvent(event: OpencodeEvent, updateSelectedStatus = false, discover = true): boolean {
    if (disposedRef.current) return false;
    const store = useWebStore.getState();
    const currentDeviceId = event.deviceId || store.selectedDeviceId;
    if (!currentDeviceId) return false;

    if ((event.type === "permission.asked" || event.type === "permission.updated") && event.permission) {
      const permission = {
        ...event.permission,
        deviceId: event.deviceId || event.permission.deviceId || currentDeviceId,
        projectID: event.projectID || event.permission.projectID,
        projectPath: event.permission.projectPath || event.projectPath || "",
      };
      const key = interactionCompositeKeyForItem("permission", permission);
      const alreadyPending = store.pendingPermissions.some((current) => interactionCompositeKeyForItem("permission", current) === key);
      options.upsertPendingPermission(permission);
      const knownTitle = getExactSessionProjectInfo(
        useWebStore.getState().sessionProjectIndex[permission.sessionID],
        permission.deviceId,
        permission.projectPath,
      )?.title?.trim();
      if (!permission.projectPath || !knownTitle) {
        void options.resolvePendingSessionProject(
          permission.sessionID,
          { kind: "permission", id: permission.id },
          permission.deviceId,
          permission.projectPath || undefined,
        );
      }
      options.logPermissionRequested(permission);
      if (updateSelectedStatus
        && permission.deviceId === store.selectedDeviceId
        && permission.sessionID === store.selectedSessionId
        && (!options.activeProjectPathRef.current || permission.projectPath === options.activeProjectPathRef.current)) {
        options.setSessionStatus("attention");
      }
      if (discover && !alreadyPending) options.notifyPermissionRequested(permission);
      if (discover && !alreadyPending) options.onInboxInteractionDiscovered?.("permission", permission);
      return true;
    }

    if (event.type === "permission.replied" && event.permissionID) {
      const deviceId = event.deviceId || event.permission?.deviceId || options.selectedDeviceIdRef.current;
      const removed = store.pendingPermissions.filter((permission) => permission.id === event.permissionID
        && permission.deviceId === deviceId
        && (!event.projectPath || permission.projectPath === event.projectPath)
        && (!event.sessionID || permission.sessionID === event.sessionID));
      options.removePendingPermission(event.permissionID, deviceId, event.projectPath, event.sessionID);
      for (const permission of removed) options.notifiedPermissionIdsRef.current.delete(interactionCompositeKeyForItem("permission", permission));
      return true;
    }

    if ((event.type === "question.asked" || event.type === "question.updated") && event.question) {
      const question = {
        ...event.question,
        deviceId: event.deviceId || event.question.deviceId || currentDeviceId,
        projectID: event.projectID || event.question.projectID,
        projectPath: event.question.projectPath || event.projectPath || "",
      };
      const key = interactionCompositeKeyForItem("question", question);
      const alreadyPending = store.pendingQuestions.some((current) => interactionCompositeKeyForItem("question", current) === key);
      options.upsertPendingQuestion(question);
      const knownTitle = getExactSessionProjectInfo(
        useWebStore.getState().sessionProjectIndex[question.sessionID],
        question.deviceId,
        question.projectPath,
      )?.title?.trim();
      if (!question.projectPath || !knownTitle) {
        void options.resolvePendingSessionProject(
          question.sessionID,
          { kind: "question", id: question.id },
          question.deviceId,
          question.projectPath || undefined,
        );
      }
      if (updateSelectedStatus
        && question.deviceId === store.selectedDeviceId
        && question.sessionID === store.selectedSessionId
        && question.projectPath === options.activeProjectPathRef.current) {
        options.setSessionStatus("attention");
      }
      if (discover && !alreadyPending) options.notifyQuestionRequested(question);
      if (discover && !alreadyPending) options.onInboxInteractionDiscovered?.("question", question);
      return true;
    }

    if ((event.type === "question.replied" || event.type === "question.rejected") && event.questionID) {
      const deviceId = event.deviceId || event.question?.deviceId || options.selectedDeviceIdRef.current;
      const removed = store.pendingQuestions.filter((question) => question.id === event.questionID
        && question.deviceId === deviceId
        && (!event.projectPath || question.projectPath === event.projectPath)
        && (!event.sessionID || question.sessionID === event.sessionID));
      options.removePendingQuestion(event.questionID, deviceId, event.projectPath, event.sessionID);
      for (const question of removed) options.notifiedQuestionIdsRef.current.delete(interactionCompositeKeyForItem("question", question));
      return true;
    }

    return false;
  }

  function targetMessage(deviceId: string, sessionID: string, messageID: string) {
    const store = useWebStore.getState();
    const messages = store.selectedDeviceId === deviceId && store.selectedSessionId === sessionID
      ? store.messages
      : store.messagesBySessionKey[`${deviceId}:${sessionID}`] || [];
    return messages.find((message) => message.info.id === messageID);
  }

  function resolveMessageProjectPath(event: OpencodeEvent, deviceId: string, sessionID: string) {
    const resolved = resolveEventProjectPath({ ...event, sessionID }, deviceId);
    if (resolved) return resolved;
    const store = useWebStore.getState();
    return store.selectedDeviceId === deviceId && store.selectedSessionId === sessionID
      ? options.activeProjectPathRef.current
      : "";
  }

  function hideIncompleteMessage(deviceId: string, sessionID: string, messageID: string) {
    const key = `${deviceId}:${sessionID}`;
    const store = useWebStore.getState();
    if (store.selectedDeviceId === deviceId && store.selectedSessionId === sessionID) {
      const nextMessages = withoutIncompleteMessage(store.messages, messageID);
      if (nextMessages !== store.messages) options.setMessages(nextMessages);
    }
    const cached = useWebStore.getState().messagesBySessionKey[key];
    if (!Array.isArray(cached)) return;
    const nextCached = withoutIncompleteMessage(cached, messageID);
    if (nextCached !== cached) useWebStore.getState().setSessionMessageCache(key, nextCached);
  }

  function scheduleMessageLookup(event: OpencodeEvent, deviceId: string, sessionID: string, messageID: string, key: string) {
    const existing = pendingMessageLookups.get(key);
    if (existing) {
      invalidateMessageLookup(key, existing);
      return;
    }
    if (pendingMessageLookups.size >= MAX_PENDING_MESSAGE_LOOKUPS) {
      void logFrontend("warn", "orphan message lookup rejected", { deviceID: deviceId, sessionID, messageID, reason: "pending_limit" });
      return;
    }
    const projectPath = resolveMessageProjectPath(event, deviceId, sessionID);
    if (!projectPath) {
      void logFrontend("warn", "orphan message lookup skipped", { deviceID: deviceId, sessionID, messageID, reason: "project_path_missing" });
      return;
    }
    const lookup: PendingMessageLookup = {
      deviceId,
      sessionID,
      messageID,
      projectPath,
      generation: 1,
      failures: 0,
      staleResponses: 0,
      windowWaits: 0,
      cancelled: false,
      running: false,
    };
    pendingMessageLookups.set(key, lookup);
    void resolveOrphanMessageBatch(deviceId, sessionID, messageID, projectPath, key, lookup);
  }

  async function resolveOrphanMessageBatch(deviceId: string, sessionID: string, messageID: string, projectPath: string, key: string, lookup: PendingMessageLookup) {
    if (lookup.running || lookup.cancelled || disposedRef.current || pendingMessageLookups.get(key) !== lookup) return;
    lookup.running = true;
    let batchStaleResponses = 0;
    try {
      while (lookup.failures < MAX_MESSAGE_LOOKUP_FAILURES && lookup.staleResponses < MAX_STALE_MESSAGE_RESPONSES && batchStaleResponses < MAX_BATCH_STALE_MESSAGE_RESPONSES && !lookup.cancelled && !disposedRef.current) {
        const generation = lookup.generation;
        const messageBeforeRequest = targetMessage(deviceId, sessionID, messageID);
        const controller = new AbortController();
        lookup.controller = controller;
        try {
          const value = options.fetchExactMessage
            ? await options.fetchExactMessage(deviceId, sessionID, messageID, projectPath, controller.signal)
            : await opencode<unknown>(deviceId, {
              method: "GET",
              path: `/session/${encodeURIComponent(sessionID)}/message/${encodeURIComponent(messageID)}`,
              projectPath,
            }, { signal: controller.signal });
          if (lookup.cancelled || disposedRef.current) return;
          if (generation !== lookup.generation) {
            lookup.staleResponses += 1;
            batchStaleResponses += 1;
            continue;
          }
          if (targetMessage(deviceId, sessionID, messageID) !== messageBeforeRequest) {
            lookup.staleResponses += 1;
            batchStaleResponses += 1;
            continue;
          }
          const message = validatedExactMessage(value, sessionID, messageID);
          if (!message || !hasTrustedCreatedTime(message)) {
            lookup.failures += 1;
            void logFrontend("warn", "orphan message lookup returned invalid snapshot", { attempt: lookup.failures, deviceID: deviceId, sessionID, messageID });
            continue;
          }
          if (applyResolvedMessage(deviceId, sessionID, message) === "await-window") {
            lookup.resolvedMessage = message;
            lookup.windowWaits = 0;
          } else {
            pendingMessageLookups.delete(key);
          }
          return;
        } catch (error) {
          if (lookup.cancelled || disposedRef.current || controller.signal.aborted) return;
          lookup.failures += 1;
          void logFrontend("warn", "orphan message lookup failed", {
            attempt: lookup.failures,
            deviceID: deviceId,
            sessionID,
            messageID,
            error: error instanceof Error ? error.message : "unknown error",
          });
        } finally {
          if (lookup.controller === controller) lookup.controller = undefined;
        }
      }
      if (!lookup.cancelled && !disposedRef.current && lookup.failures >= MAX_MESSAGE_LOOKUP_FAILURES) {
        void logFrontend("warn", "orphan message lookup exhausted", { deviceID: deviceId, sessionID, messageID });
        pendingMessageLookups.delete(key);
      } else if (!lookup.cancelled && !disposedRef.current && lookup.staleResponses >= MAX_STALE_MESSAGE_RESPONSES) {
        lookup.cancelled = true;
        void logFrontend("warn", "orphan message lookup stability exhausted", { deviceID: deviceId, sessionID, messageID, staleResponses: lookup.staleResponses });
        pendingMessageLookups.delete(key);
      }
    } finally {
      lookup.running = false;
      if (!lookup.cancelled && !disposedRef.current && pendingMessageLookups.get(key) === lookup && lookup.failures < MAX_MESSAGE_LOOKUP_FAILURES) {
        if (lookup.resolvedMessage) scheduleWindowWait(key, lookup);
        else scheduleLookupRestart(key, lookup);
      }
    }
  }

  function scheduleLookupRestart(key: string, lookup: PendingMessageLookup) {
    lookup.restartTimer = setTimeout(() => {
      lookup.restartTimer = undefined;
      void resolveOrphanMessageBatch(lookup.deviceId, lookup.sessionID, lookup.messageID, lookup.projectPath, key, lookup);
    }, MESSAGE_LOOKUP_RESTART_DELAY_MS);
  }

  function scheduleWindowWait(key: string, lookup: PendingMessageLookup) {
    lookup.restartTimer = setTimeout(() => {
      lookup.restartTimer = undefined;
      if (lookup.cancelled || disposedRef.current || pendingMessageLookups.get(key) !== lookup || !lookup.resolvedMessage) return;
      lookup.windowWaits += 1;
      if (lookup.windowWaits > MAX_MESSAGE_WINDOW_WAITS) {
        lookup.cancelled = true;
        pendingMessageLookups.delete(key);
        void logFrontend("warn", "orphan message lookup window wait exhausted", {
          deviceID: lookup.deviceId,
          sessionID: lookup.sessionID,
          messageID: lookup.messageID,
        });
        return;
      }
      if (targetMessage(lookup.deviceId, lookup.sessionID, lookup.messageID)) {
        pendingMessageLookups.delete(key);
        return;
      }
      const result = applyResolvedMessage(lookup.deviceId, lookup.sessionID, lookup.resolvedMessage);
      if (result === "await-window") scheduleWindowWait(key, lookup);
      else pendingMessageLookups.delete(key);
    }, MESSAGE_WINDOW_WAIT_DELAY_MS);
  }

  function invalidateMessageLookup(key: string, lookup: PendingMessageLookup) {
    lookup.generation += 1;
    if (!lookup.resolvedMessage) return;
    lookup.resolvedMessage = undefined;
    lookup.windowWaits = 0;
    if (lookup.restartTimer) clearTimeout(lookup.restartTimer);
    lookup.restartTimer = undefined;
    void resolveOrphanMessageBatch(lookup.deviceId, lookup.sessionID, lookup.messageID, lookup.projectPath, key, lookup);
  }

  function cancelPendingMessageLookup(key: string) {
    const lookup = pendingMessageLookups.get(key);
    if (!lookup) return;
    cancelLookup(lookup);
    pendingMessageLookups.delete(key);
  }

  function applyResolvedMessage(deviceId: string, sessionID: string, message: MessageBundle): "applied" | "ignored" | "await-window" {
    const store = useWebStore.getState();
    const key = `${deviceId}:${sessionID}`;
    const isActive = store.selectedDeviceId === deviceId && store.selectedSessionId === sessionID;
    const hasCache = Object.prototype.hasOwnProperty.call(store.messagesBySessionKey, key);
    if (!isActive && !hasCache) return "ignored";
    const current = isActive ? store.messages : store.messagesBySessionKey[key] || [];
    const existing = current.some((item) => item.info.id === message.info.id);
    if (!hasTrustedCreatedTime(message)) return "ignored";

    let shouldScroll = false;
    if (!existing) {
      const confirmed = current.filter((item) => validCreatedTime(item.info.createdTime) !== undefined);
      if (confirmed.length === 0) return !isActive && hasCache ? "await-window" : "ignored";
      const oldest = confirmed.reduce((left, right) => compareCanonicalMessages(left, right) <= 0 ? left : right);
      const newest = confirmed.reduce((left, right) => compareCanonicalMessages(left, right) >= 0 ? left : right);
      if (compareCanonicalMessages(message, oldest) < 0) return "ignored";
      shouldScroll = isActive && compareCanonicalMessages(message, newest) > 0;
    }

    const next = mergeMessageBundles(current, [message]);
    if (isActive) options.setMessages(next);
    useWebStore.getState().setSessionMessageCache(key, next);
    if (shouldScroll) options.scrollMessagesToEndIfNearBottom();
    return "applied";
  }

  return { applyOpencodeEvent, applyOpencodeInteractionEvent };
}

function isInteractionEvent(type: string) {
  return type === "permission.asked"
    || type === "permission.updated"
    || type === "permission.replied"
    || type === "question.asked"
    || type === "question.updated"
    || type === "question.replied"
    || type === "question.rejected";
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

function messageLookupKey(deviceId: string, sessionID: string, messageID: string) {
  return `${deviceId}:${sessionID}:${messageID}`;
}

function cancelLookup(lookup: PendingMessageLookup) {
  lookup.cancelled = true;
  lookup.controller?.abort();
  if (lookup.restartTimer) clearTimeout(lookup.restartTimer);
  lookup.restartTimer = undefined;
}

function validatedExactMessage(value: unknown, sessionID: string, messageID: string) {
  if (!isRecord(value) || !isRecord(value.info) || !Array.isArray(value.parts)) return undefined;
  if (rawString(value.info.id) !== messageID || rawString(value.info.sessionID) !== sessionID) return undefined;
  if (!value.parts.every((part) => (
    isRecord(part)
    && rawString(part.messageID) === messageID
    && rawString(part.sessionID) === sessionID
  ))) return undefined;
  return normalizeMessageBundle(value);
}

function hasTrustedCreatedTime(message: MessageBundle | undefined) {
  return validCreatedTime(message?.info.createdTime) !== undefined;
}

function hasTrustedMessageInfoTime(info: Record<string, unknown>) {
  return validCreatedTime(info.createdTime) !== undefined || createdTimeValue(info.time) !== undefined;
}

function withoutIncompleteMessage(messages: MessageBundle[], messageID: string) {
  const message = messages.find((item) => item.info.id === messageID);
  if (!message || hasTrustedCreatedTime(message)) return messages;
  return messages.filter((item) => item.info.id !== messageID);
}

function validCreatedTime(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function rawString(value: unknown) {
  return typeof value === "string" ? value : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isKnownMainSession(deviceId: string, projectPath: string, sessionId: string, hasExplicitPath: boolean): boolean {
  if (!deviceId || !projectPath || !sessionId) return false;
  const projectKey = `${deviceId}:${projectPath}`;
  const mainSessionIDs = useWebStore.getState().mainSessionIDsByProjectKey[projectKey];
  if (Array.isArray(mainSessionIDs)) {
    return mainSessionIDs.includes(sessionId);
  }
  if (!hasExplicitPath) return false;
  const sessions = useWebStore.getState().sessionsByProjectKey[projectKey];
  if (Array.isArray(sessions)) {
    const matched = sessions.find((s) => s.id === sessionId);
    if (matched && !isSubAgentSession(matched)) return true;
  }
  return false;
}
