import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  Device,
  isPiProjectWorkspaceKey,
  logFrontend,
  MessageBundle,
  ModelLimits,
  OpencodeProject,
  PiApproval,
  PiApprovalDecision,
  PiContextUsage,
  Session,
  Todo,
} from "./api";
import { errorMessage } from "./appHelpers";
import {
  clampPrintMarginMm,
  defaultPrintMarginsMm,
  normalizePrintMarginsMm,
  type PrintMarginsMm,
} from "./printSettings";
import {
  createIndexedDbStorage,
  flushIndexedDbStateWrites,
  highResNow,
  purgeIndexedDbDeviceState,
  purgeIndexedDbSessionState,
  subscribeToIndexedDbPurgeSignals,
} from "./indexedDbStorage";
import { purgeDeviceState, purgeSessionState } from "./deviceStatePurge";
import {
  PERSISTED_SESSION_MESSAGE_LIMIT,
  SESSION_MESSAGE_CACHE_LIMIT,
  deleteCachedDeviceSessionMessages,
  deleteCachedSessionMessages,
  restoreCachedDeviceSessionMessages,
  restoreCachedSessionMessages,
  setCachedSessionMessages,
} from "./messageCacheDb";
import { canonicalMessageOrder } from "./messageReducers";
import { displaySessions } from "./sessionFilters";
import { SessionStatusType } from "./useOpencodeEvents";
import { interactionCompositeKeyForItem, parseInteractionCompositeKey, type InteractionKind } from "./interactionIdentity";
import {
  clearAllPromptAttachmentDrafts,
  deletePromptAttachmentDraftsForDevice,
  deletePromptAttachmentDraftsForProject,
  deletePromptAttachmentDraftsForSession,
  deleteUnauthorizedProjectAttachmentDrafts,
  type AttachmentDraftIdentity,
} from "./promptAttachmentDraftDb";

export type { AttachmentDraftIdentity };
export type PromptAgent = "plan" | "build";
export type SendShortcut =
  "shift-enter" | "ctrl-enter" | "meta-enter" | "enter";
export type SelectedModel = { providerID: string; modelID: string; thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" };
export type PrintFontPreset =
  "system" | "serif" | "mono" | "chinese-sans" | "chinese-serif" | "custom";
export type PrintLayout = "portrait" | "landscape-two-column";

export type PendingPermission = {
  id: string;
  deviceId: string;
  projectID?: string;
  projectPath: string;
  sessionID: string;
  messageID?: string;
  callID?: string;
  type?: string;
  title: string;
  pattern?: string | string[];
  metadata?: Record<string, unknown>;
  createdAt: number;
};

export type PendingPiApproval = PiApproval & {
  deviceId: string;
  projectID?: string;
  projectPath: string;
};

export type QuestionOption = {
  label: string;
  description: string;
};

export type PendingQuestionInfo = {
  question: string;
  header: string;
  options: QuestionOption[];
  multiple?: boolean;
  custom?: boolean;
};

export type PendingQuestion = {
  id: string;
  deviceId: string;
  projectID?: string;
  projectPath: string;
  sessionID: string;
  questions: PendingQuestionInfo[];
  tool?: {
    messageID?: string;
    callID?: string;
  };
  createdAt: number;
};

export type PiApprovalHistorySummary = {
  deviceId: string;
  sessionId: string;
  tool: PiApproval["tool"];
};

export type InboxHistoryItem =
  | {
      id: string;
      kind: "permission";
      item: PendingPermission;
      response: "once" | "always" | "reject";
      respondedAt: number;
    }
  | {
      id: string;
      kind: "question";
      item: PendingQuestion;
      answers?: string[][];
      rejected?: boolean;
      respondedAt: number;
    }
  | {
      id: string;
      kind: "pi-approval";
      item: PiApprovalHistorySummary;
      response: PiApprovalDecision;
      respondedAt: number;
    };

export type PendingTaskSession = {
  sessionID: string;
  deviceId?: string;
  title?: string;
  projectPath?: string;
  createdAt: number;
};

export type RecentIdleSession = {
  sessionID: string;
  title?: string;
  projectPath?: string;
  createdAt: number;
};

export type NotificationHistoryItem = {
  id: string;
  title: string;
  message: string;
  color?: string;
  target?: NotificationTarget;
  createdAt: number;
  sourceKey?: string;
  kind?: "info" | "success" | "warning" | "error";
  createdRevision?: number;
  readAt?: number;
};

export type NotificationTarget = {
  deviceId?: string;
  projectPath?: string;
  sessionID?: string;
  messageID?: string;
};

export type SessionProjectInfo = {
  projectPath: string;
  projectID?: string;
  title?: string;
  deviceId?: string;
};

export type PiApprovalCursorState = { epoch: string; sequence: number };

type Updater<T> = T | ((current: T) => T);

type WebState = {
  devices: Device[];
  devicesLoaded: boolean;
  selectedDeviceId: string;
  projectPath: string;
  activeProjectPath: string;
  sessions: Session[];
  sessionsByProjectKey: Record<string, Session[]>;
  // Pi 会话的直连路由表：`${deviceId}:${sessionId}` -> 原生 id、真实工作目录和
  // Cloud 项目 id。中继响应（session.list/get/create）是唯一写入源（ADR-0097）。
  piRoutingBySessionKey: Record<string, { nativeId: string; directory: string; projectId: string }>;
  selectedSessionIdByProjectKey: Record<string, string>;
  hasOlderSessionsByProjectKey: Record<string, boolean>;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  projectsByDeviceId: Record<string, OpencodeProject[]>;
  sessionRuntimeStatusByProjectKey: Record<
    string,
    Record<string, SessionStatusType>
  >;
  piFallbackRuntimeStatusByProjectKey: Record<
    string,
    Record<string, SessionStatusType>
  >;
  piAccountStatusDeviceIds: string[];
  mainSessionIDsByProjectKey: Record<string, string[]>;
  selectedSessionId: string;
  currentUserId: string;
  messages: MessageBundle[];
  messagesBySessionKey: Record<string, MessageBundle[]>;
  piContextUsageBySessionKey: Record<string, PiContextUsage>;
  messageSyncAnchorBySessionKey: Record<string, string>;
  messageNextCursorBySessionKey: Record<string, string>;
  todosBySessionKey: Record<string, Todo[]>;
  olderMessagesAvailableBySessionId: Record<string, boolean>;
  modelLimits: ModelLimits;
  selectedModelBySessionId: Record<string, SelectedModel>;
  promptDraftBySessionId: Record<string, string>;
  promptAgentBySessionId: Record<string, PromptAgent>;
  promptAgent: PromptAgent;
  sendShortcut: SendShortcut;
  toastNotificationsEnabled: boolean;
  desktopNotificationsEnabled: boolean;
  soundAlertsEnabled: boolean;
  soundAlertVolume: number;
  printMarginsMm: PrintMarginsMm;
  printDebugEnabled: boolean;
  printFontPreset: PrintFontPreset;
  printCustomFontFamily: string;
  printFontSizePt: number;
  printLayout: PrintLayout;
  pendingTaskSessionIds: string[];
  pendingTaskSessions: Record<string, PendingTaskSession>;
  recentIdleSessions: Record<string, RecentIdleSession>;
  notificationHistory: NotificationHistoryItem[];
  notificationUnreadCount: number;
  pendingPermissions: PendingPermission[];
  pendingPiApprovals: PendingPiApproval[];
  piApprovalCursors: Record<string, PiApprovalCursorState>;
  piApprovalRetiredEpochs: Record<string, string[]>;
  pendingQuestions: PendingQuestion[];
  inboxHistory: InboxHistoryItem[];
  deferredInboxKeys: string[];
  observedSessionActivityByKey: Record<string, number>;
  // Sessions this tab created locally and is still waiting for the
  // authoritative resource list to acknowledge. Only an explicit entry here
  // may defer a definitive 403/404 purge during the propagation window; a
  // persisted selected session is never treated as in-flight.
  createdSessionIds: Record<string, { deviceId: string; createdAt: number }>;
  setDevices: (value: Updater<Device[]>) => void;
  setDevicesLoaded: (value: boolean) => void;
  setSelectedDeviceId: (value: string) => void;
  setProjectPath: (value: string) => void;
  setActiveProjectPath: (value: string) => void;
  setSessions: (value: Updater<Session[]>) => void;
  rememberPiRouting: (deviceId: string, sessions: Array<{ id: string; nativeId?: string; directory?: string; projectId?: string }>) => void;
  setProjectSessionCache: (
    projectKey: string,
    sessions: Session[],
    selectedSessionId?: string,
    hasOlder?: boolean,
  ) => void;
  rememberSessionProjects: (
    sessions: Session[],
    fallbackProjectPath?: string,
    deviceId?: string,
  ) => void;
  setDeviceProjects: (deviceId: string, projects: OpencodeProject[]) => void;
  reorderDeviceProjects: (
    deviceId: string,
    orderedProjectKeys: string[],
  ) => void;
  setSessionRuntimeStatus: (
    deviceId: string,
    projectPath: string,
    sessionId: string,
    status: SessionStatusType,
  ) => void;
  setPiSessionRuntimeStatus: (
    deviceId: string,
    projectPath: string,
    sessionId: string,
    status: "busy" | "idle",
  ) => void;
  clearDeviceRuntimeStatus: (deviceId: string, preservePi?: boolean) => void;
  setSelectedSessionId: (value: string) => void;
  setCurrentUserId: (value: string) => void;
  bindSelectedSession: (deviceId: string, sessionId: string) => void;
  bindProjectContext: (deviceId: string, projectPath: string) => void;
  setMessages: (value: Updater<MessageBundle[]>) => void;
  ensureSessionMessageRuntimeCache: (sessionKey: string) => void;
  setSessionMessageCache: (
    sessionKey: string,
    messages: MessageBundle[],
    contextUsage?: PiContextUsage | null,
  ) => void;
  setMessageSyncAnchor: (sessionKey: string, anchor: string) => void;
  setSessionMessageNextCursor: (sessionKey: string, cursor: string) => void;
  setSessionTodos: (sessionKey: string, todos: Todo[]) => void;
  setOlderMessagesAvailable: (sessionId: string, value: boolean) => void;
  setModelLimits: (value: ModelLimits) => void;
  setSelectedSessionModel: (
    sessionId: string,
    model: SelectedModel | undefined,
  ) => void;
  setPromptDraft: (sessionId: string, value: string) => void;
  clearPromptDraft: (sessionId: string) => void;
  setSessionPromptAgent: (sessionId: string, value: PromptAgent) => void;
  setPromptAgent: (value: PromptAgent) => void;
  setSendShortcut: (value: SendShortcut) => void;
  setToastNotificationsEnabled: (value: boolean) => void;
  setDesktopNotificationsEnabled: (value: boolean) => void;
  setSoundAlertsEnabled: (value: boolean) => void;
  setSoundAlertVolume: (value: number) => void;
  setPrintMarginsMm: (margins: Partial<PrintMarginsMm>) => void;
  setPrintDebugEnabled: (enabled: boolean) => void;
  setPrintFontPreset: (preset: PrintFontPreset) => void;
  setPrintCustomFontFamily: (fontFamily: string) => void;
  setPrintFontSizePt: (fontSizePt: number) => void;
  setPrintLayout: (layout: PrintLayout) => void;
  addPendingTaskSession: (
    sessionID: string,
    info?: { title?: string; projectPath?: string; deviceId?: string },
  ) => void;
  removePendingTaskSession: (sessionID: string) => void;
  markSessionIdleNotified: (
    sessionID: string,
    info?: { title?: string; projectPath?: string },
  ) => void;
  clearSessionIdleNotice: (sessionID: string) => void;
  addNotificationHistory: (item: {
    title: string;
    message: string;
    color?: string;
    target?: NotificationTarget;
  }) => void;
  setNotificationSnapshot: (items: NotificationHistoryItem[], unreadCount: number) => void;
  upsertNotificationHistory: (item: NotificationHistoryItem) => void;
  markNotificationHistoryReadThrough: (revision: number) => void;
  removeNotificationHistory: (notificationID: string) => void;
  clearNotificationHistory: () => void;
  markNotificationsRead: () => void;
  upsertPendingPermission: (permission: PendingPermission) => void;
  removePendingPermission: (permissionID: string, deviceId: string, projectPath?: string, sessionId?: string) => void;
  upsertPendingPiApproval: (approval: PendingPiApproval) => void;
  removePendingPiApproval: (approvalID: string, deviceId: string, projectPath?: string, sessionId?: string) => void;
  replacePendingPiApprovals: (deviceId: string, sessionId: string, approvals: PendingPiApproval[], cursor?: PiApprovalCursorState, expectedCursor?: PiApprovalCursorState | null) => boolean;
  upsertPendingQuestion: (question: PendingQuestion) => void;
  removePendingQuestion: (questionID: string, deviceId: string, projectPath?: string, sessionId?: string) => void;
  recordInboxPermissionResponse: (
    permission: PendingPermission,
    response: "once" | "always" | "reject",
  ) => void;
  recordInboxPiApprovalResponse: (
    approval: PendingPiApproval,
    response: PiApprovalDecision,
  ) => void;
  recordInboxQuestionResponse: (
    question: PendingQuestion,
    answers: string[][],
    rejected?: boolean,
  ) => void;
  markInboxInteractionDeferred: (key: string) => void;
  reconcileDeferredInboxKeys: (activeKeys: string[]) => void;
  clearDeferredInboxKeys: () => void;
  markObservedSessionActivity: (deviceId: string, sessionId: string, observedAt: number) => void;
  markCreatedSession: (deviceId: string, sessionId: string) => void;
  unmarkCreatedSession: (deviceId: string, sessionId: string) => void;
  isCreatedSessionPropagating: (deviceId: string, sessionId: string) => boolean;
  purgeDeviceData: (deviceId: string) => Promise<void>;
  purgeSessionData: (deviceId: string, sessionId: string) => Promise<void>;
  purgeProjectSessions: (deviceId: string, sessionIds: string[], projectPath?: string, currentUserId?: string) => Promise<void>;
  clearDeviceData: (deviceId: string) => Promise<void>;
  restoreDeviceData: (
    deviceId: string,
    authoritativeListStartedAt: number,
  ) => Promise<boolean>;
  restoreSessionData: (
    deviceId: string,
    sessionId: string,
    authoritativeListStartedAt: number,
  ) => Promise<boolean>;
  resetWorkspaceState: () => void;
};

const MESSAGE_CACHE_LIMIT = 1000;
const PERSISTED_MESSAGE_LIMIT = PERSISTED_SESSION_MESSAGE_LIMIT;
const SESSION_CACHE_LIMIT = 30;
const PROJECT_CACHE_LIMIT = 50;
const NOTIFICATION_HISTORY_LIMIT = 200;
const INBOX_HISTORY_KEEP_LIMIT = 200;
const INBOX_HISTORY_PRUNE_LIMIT = 300;
const DEFERRED_INBOX_KEY_LIMIT = 200;
const PROMPT_DRAFT_LIMIT = 100;
const OBSERVED_ACTIVITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OBSERVED_ACTIVITY_LIMIT = 2000;
// A locally-created session is "propagating" only briefly: long enough for the
// authoritative resource list to acknowledge it, short enough that a genuinely
// revoked session is never shielded from a definitive 403/404 purge forever.
export const CREATED_SESSION_PROPAGATION_TTL_MS = 30_000;

type StoreSetter = (
  partial:
    | Partial<WebState>
    | ((state: WebState) => Partial<WebState>),
  replace?: false,
) => void;
type StoreGetter = () => WebState;

// Strip every session ID in `sessionIds` from Zustand state synchronously and
// also clean `createdSessionIds` so a later hydration cannot resurrect a
// revoked or no-longer-known session while the durable cleanup is in flight.
function applyProjectSessionStrip(
  get: () => WebState,
  set: StoreSetter,
  deviceId: string,
  sessionIds: string[],
): void {
  if (sessionIds.length === 0) return;
  const current = get();
  let stripped = current as unknown as Record<string, unknown>;
  for (const sessionId of sessionIds) {
    stripped = purgeSessionState(stripped, deviceId, sessionId);
  }
  const createdSessionIds = {
    ...(stripped.createdSessionIds as
      | Record<string, { deviceId: string; createdAt: number }>
      | undefined),
  } as Record<string, { deviceId: string; createdAt: number }>;
  for (const sessionId of sessionIds) {
    const created = createdSessionIds[sessionId];
    if (created && created.deviceId === deviceId)
      delete createdSessionIds[sessionId];
  }
  set({
    ...(stripped as unknown as Partial<WebState>),
    createdSessionIds,
  });
}

export const useWebStore = create<WebState>()(
  persist(
    (set, get) => ({
      devices: [],
      devicesLoaded: false,
      selectedDeviceId: "",
      projectPath: "",
      activeProjectPath: "",
      sessions: [],
      sessionsByProjectKey: {},
      piRoutingBySessionKey: {},
      selectedSessionIdByProjectKey: {},
      hasOlderSessionsByProjectKey: {},
      sessionProjectIndex: {},
      projectsByDeviceId: {},
      sessionRuntimeStatusByProjectKey: {},
      piFallbackRuntimeStatusByProjectKey: {},
      piAccountStatusDeviceIds: [],
      mainSessionIDsByProjectKey: {},
      selectedSessionId: "",
      currentUserId: "",
      messages: [],
      messagesBySessionKey: {},
      piContextUsageBySessionKey: {},
      messageSyncAnchorBySessionKey: {},
      messageNextCursorBySessionKey: {},
      todosBySessionKey: {},
      olderMessagesAvailableBySessionId: {},
      modelLimits: {},
      selectedModelBySessionId: {},
      promptDraftBySessionId: {},
      promptAgentBySessionId: {},
      promptAgent: "build",
      sendShortcut: "shift-enter",
      toastNotificationsEnabled: true,
      desktopNotificationsEnabled: true,
      soundAlertsEnabled: true,
      soundAlertVolume: 0.6,
      printMarginsMm: defaultPrintMarginsMm(),
      printDebugEnabled: false,
      printFontPreset: "system",
      printCustomFontFamily: "",
      printFontSizePt: 11,
      printLayout: "portrait",
      pendingTaskSessionIds: [],
      pendingTaskSessions: {},
      recentIdleSessions: {},
      notificationHistory: [],
      notificationUnreadCount: 0,
      pendingPermissions: [],
      pendingPiApprovals: [],
      piApprovalCursors: {},
      piApprovalRetiredEpochs: {},
      pendingQuestions: [],
      inboxHistory: [],
  deferredInboxKeys: [],
  observedSessionActivityByKey: {},
  createdSessionIds: {},
  setDevices: (value) =>
        set((state) => ({
          devices: safeArray(applyUpdater(value, state.devices)),
        })),
      setDevicesLoaded: (devicesLoaded) => set({ devicesLoaded }),
      setSelectedDeviceId: (selectedDeviceId) => set({ selectedDeviceId }),
      setProjectPath: (projectPath) => set({ projectPath }),
      setActiveProjectPath: (activeProjectPath) => set({ activeProjectPath }),
      setSessions: (value) =>
        set((state) => ({
          sessions: displaySessions(
            safeArray(applyUpdater(value, state.sessions)),
          ),
        })),
      rememberPiRouting: (deviceId, sessions) =>
        set((state) => {
          const next = { ...state.piRoutingBySessionKey };
          for (const session of sessions) {
            if (session.nativeId && session.directory && session.projectId) {
              next[`${deviceId}:${session.id}`] = { nativeId: session.nativeId, directory: session.directory, projectId: session.projectId };
            }
          }
          return { piRoutingBySessionKey: next };
        }),
      setProjectSessionCache: (
        projectKey,
        sessions,
        selectedSessionId = "",
        hasOlder = false,
      ) =>
        set((state) => {
          if (!projectKey) return {};
          const displayableSessions = displaySessions(safeArray(sessions));
          const nextSessions = displayableSessions.slice(
            0,
            SESSION_CACHE_LIMIT,
          );
          const nextSelectedSessionId = nextSessions.some(
            (session) => session.id === selectedSessionId,
          )
            ? selectedSessionId
            : nextSessions[0]?.id || "";
          const updates: Partial<WebState> = {
            sessionsByProjectKey: pruneRecord(
              { ...state.sessionsByProjectKey, [projectKey]: nextSessions },
              PROJECT_CACHE_LIMIT,
            ),
            selectedSessionIdByProjectKey: pruneRecord(
              {
                ...state.selectedSessionIdByProjectKey,
                [projectKey]: nextSelectedSessionId,
              },
              PROJECT_CACHE_LIMIT,
            ),
            hasOlderSessionsByProjectKey: pruneRecord(
              { ...state.hasOlderSessionsByProjectKey, [projectKey]: hasOlder },
              PROJECT_CACHE_LIMIT,
            ),
          };
          const hasMainSessionSnapshot = Boolean(
            state.mainSessionIDsByProjectKey[projectKey],
          );
          const cacheIsPartial = hasOlder || displayableSessions.length > SESSION_CACHE_LIMIT;
          const projectPath = projectKey.slice(projectKey.indexOf(":") + 1);
          if (!hasMainSessionSnapshot && !cacheIsPartial && !isPiProjectWorkspaceKey(projectPath)) {
            const currentStatuses =
              state.sessionRuntimeStatusByProjectKey[projectKey];
            if (currentStatuses) {
              const validSessionIds = new Set(
                nextSessions.map((session) => session.id),
              );
              const pruned: Record<string, SessionStatusType> = {};
              for (const [sessionId, status] of Object.entries(
                currentStatuses,
              )) {
                if (validSessionIds.has(sessionId)) {
                  pruned[sessionId] = status;
                }
              }
              const sessionRuntimeStatusByProjectKey = {
                ...state.sessionRuntimeStatusByProjectKey,
              };
              if (Object.keys(pruned).length > 0) {
                sessionRuntimeStatusByProjectKey[projectKey] = pruned;
              } else {
                delete sessionRuntimeStatusByProjectKey[projectKey];
              }
              updates.sessionRuntimeStatusByProjectKey =
                sessionRuntimeStatusByProjectKey;
            }
          }
          return updates;
        }),
      rememberSessionProjects: (sessions, fallbackProjectPath = "", deviceId) =>
        set((state) => {
          const sessionProjectIndex = { ...state.sessionProjectIndex };
          for (const session of displaySessions(safeArray(sessions))) {
            const projectPath = session.directory || fallbackProjectPath;
            if (!session.id || !projectPath) continue;
            const targetDeviceId = deviceId || state.selectedDeviceId || undefined;
            const info = {
              projectPath,
              projectID: session.projectID,
              title: session.title,
              deviceId: targetDeviceId,
            };
            sessionProjectIndex[session.id] = info;
            if (targetDeviceId) sessionProjectIndex[`${encodeURIComponent(targetDeviceId)}:${encodeURIComponent(session.id)}`] = info;
          }
          return { sessionProjectIndex };
        }),
      setDeviceProjects: (deviceId, projects) =>
        set((state) => {
          const nextProjects = safeArray(projects);
          const sessionRuntimeStatusByProjectKey = {
            ...state.sessionRuntimeStatusByProjectKey,
          };
          const piFallbackRuntimeStatusByProjectKey = {
            ...state.piFallbackRuntimeStatusByProjectKey,
          };
          const mainSessionIDsByProjectKey = {
            ...state.mainSessionIDsByProjectKey,
          };
          const snapshotProjectKeys = new Set(
            [...(state.projectsByDeviceId[deviceId] || []), ...nextProjects]
              .map((project) => project.worktree)
              .filter(Boolean)
              .map((worktree) => `${deviceId}:${worktree}`),
          );
          const retainedPiProjectKeys = new Set(
            nextProjects
              .map((project) => project.worktree)
              .filter(isPiProjectWorkspaceKey)
              .map((worktree) => `${deviceId}:${worktree}`),
          );
          for (const key of snapshotProjectKeys) {
            if (!retainedPiProjectKeys.has(key)) {
              delete sessionRuntimeStatusByProjectKey[key];
              delete piFallbackRuntimeStatusByProjectKey[key];
              delete mainSessionIDsByProjectKey[key];
            }
          }
          const storedProjects: OpencodeProject[] = [];
          for (const project of nextProjects) {
            const { sessionStatuses, mainSessionIDs, ...projectRest } = project;
            const projectKey = `${deviceId}:${project.worktree}`;
            const normalized =
              normalizeIncomingSessionStatuses(sessionStatuses);
            if (Object.keys(normalized).length > 0) {
              sessionRuntimeStatusByProjectKey[projectKey] = normalized;
            }
            if (Array.isArray(mainSessionIDs) && mainSessionIDs.length > 0) {
              mainSessionIDsByProjectKey[projectKey] = mainSessionIDs.filter(
                (id) => typeof id === "string" && Boolean(id),
              );
            }
            storedProjects.push(projectRest as OpencodeProject);
          }
          return {
            projectsByDeviceId: {
              ...state.projectsByDeviceId,
              [deviceId]: storedProjects,
            },
            sessionRuntimeStatusByProjectKey,
            piFallbackRuntimeStatusByProjectKey,
            mainSessionIDsByProjectKey,
          };
        }),
      reorderDeviceProjects: (deviceId, orderedProjectKeys) =>
        set((state) => {
          const currentProjects = state.projectsByDeviceId[deviceId];
          if (!currentProjects) return state;
          const remainingProjects = [...currentProjects];
          const orderedProjects: OpencodeProject[] = [];
          for (const key of safeArray(orderedProjectKeys)) {
            const index = remainingProjects.findIndex(
              (project) => (project.id || project.worktree) === key,
            );
            if (index < 0) continue;
            const [project] = remainingProjects.splice(index, 1);
            orderedProjects.push(project);
          }
          const nextProjects = [...orderedProjects, ...remainingProjects];
          if (
            nextProjects.every(
              (project, index) => project === currentProjects[index],
            )
          )
            return state;
          return {
            projectsByDeviceId: {
              ...state.projectsByDeviceId,
              [deviceId]: nextProjects,
            },
          };
        }),
      setSessionRuntimeStatus: (deviceId, projectPath, sessionId, status) =>
        set((state) => {
          if (!deviceId || !projectPath || !sessionId) return {};
          const projectKey = `${deviceId}:${projectPath}`;
          const current =
            state.sessionRuntimeStatusByProjectKey[projectKey] || {};
          const next = { ...current };
          if (
            status === "busy" ||
            status === "retry" ||
            status === "attention" ||
            status === "idle"
          ) {
            next[sessionId] = status;
          } else {
            delete next[sessionId];
          }
          const sessionRuntimeStatusByProjectKey = {
            ...state.sessionRuntimeStatusByProjectKey,
          };
          if (Object.keys(next).length > 0) {
            sessionRuntimeStatusByProjectKey[projectKey] = next;
          } else {
            delete sessionRuntimeStatusByProjectKey[projectKey];
          }
          return { sessionRuntimeStatusByProjectKey };
        }),
      setPiSessionRuntimeStatus: (deviceId, projectPath, sessionId, status) =>
        set((state) => {
          if (!deviceId || !isPiProjectWorkspaceKey(projectPath) || !sessionId) return {};
          const projectKey = `${deviceId}:${projectPath}`;
          const fallbackStatuses = {
            ...(state.piFallbackRuntimeStatusByProjectKey[projectKey] || {}),
            [sessionId]: status,
          };
          const piFallbackRuntimeStatusByProjectKey = {
            ...state.piFallbackRuntimeStatusByProjectKey,
            [projectKey]: fallbackStatuses,
          };
          if (state.piAccountStatusDeviceIds.includes(deviceId)) {
            return { piFallbackRuntimeStatusByProjectKey };
          }
          return {
            piFallbackRuntimeStatusByProjectKey,
            sessionRuntimeStatusByProjectKey: {
              ...state.sessionRuntimeStatusByProjectKey,
              [projectKey]: {
                ...(state.sessionRuntimeStatusByProjectKey[projectKey] || {}),
                [sessionId]: status,
              },
            },
          };
        }),
      clearDeviceRuntimeStatus: (deviceId, preservePi = false) =>
        set((state) => {
          if (!deviceId) return {};
          const prefix = `${deviceId}:`;
          const piPrefix = `${deviceId}:pi-project:`;
          const next: Record<string, Record<string, SessionStatusType>> = {};
          for (const [key, value] of Object.entries(state.sessionRuntimeStatusByProjectKey)) {
            if (!key.startsWith(prefix) || (preservePi && key.startsWith(piPrefix))) next[key] = value;
          }
          if (preservePi) return { sessionRuntimeStatusByProjectKey: next };
          const piFallbackRuntimeStatusByProjectKey = Object.fromEntries(
            Object.entries(state.piFallbackRuntimeStatusByProjectKey).filter(([key]) => !key.startsWith(prefix)),
          );
          return {
            sessionRuntimeStatusByProjectKey: next,
            piFallbackRuntimeStatusByProjectKey,
            piAccountStatusDeviceIds: state.piAccountStatusDeviceIds.filter((id) => id !== deviceId),
          };
        }),
      setSelectedSessionId: (selectedSessionId) => set({ selectedSessionId }),
      setCurrentUserId: (currentUserId) => set({ currentUserId }),
      bindSelectedSession: (deviceId, selectedSessionId) =>
        set((state) => {
          const deviceChanged = state.selectedDeviceId !== deviceId;
          const sameIdentity =
            state.selectedDeviceId === deviceId &&
            state.selectedSessionId === selectedSessionId;
          const key = `${deviceId}:${selectedSessionId}`;
          return {
            selectedDeviceId: deviceId,
            selectedSessionId,
            ...(deviceChanged ? { sessions: [] } : {}),
            ...(sameIdentity
              ? {}
              : {
                  messages: Object.prototype.hasOwnProperty.call(
                    state.messagesBySessionKey,
                    key,
                  )
                    ? canonicalMessageOrder(
                        safeArray(state.messagesBySessionKey[key]),
                      )
                    : [],
                }),
          };
        }),
      bindProjectContext: (selectedDeviceId, activeProjectPath) =>
        set({
          selectedDeviceId,
          activeProjectPath,
          sessions: [],
          selectedSessionId: "",
          messages: [],
        }),
      setMessages: (value) =>
        set((state) => ({
          messages: canonicalMessageOrder(
            safeArray(applyUpdater(value, state.messages)),
          ).slice(-MESSAGE_CACHE_LIMIT),
        })),
      ensureSessionMessageRuntimeCache: (sessionKey) =>
        set((state) => {
          if (
            !sessionKey ||
            Object.prototype.hasOwnProperty.call(
              state.messagesBySessionKey,
              sessionKey,
            )
          )
            return {};
          return {
            messagesBySessionKey: pruneRecord(
              { ...state.messagesBySessionKey, [sessionKey]: [] },
              SESSION_MESSAGE_CACHE_LIMIT,
            ),
          };
        }),
      setSessionMessageCache: (sessionKey, messages, contextUsage) =>
        set((state) => {
          if (!sessionKey) return {};
          const nextMessages = canonicalMessageOrder(safeArray(messages)).slice(
            -PERSISTED_MESSAGE_LIMIT,
          );
          void setCachedSessionMessages(sessionKey, nextMessages);
          const messagesBySessionKey = pruneRecord(
            { ...state.messagesBySessionKey, [sessionKey]: nextMessages },
            SESSION_MESSAGE_CACHE_LIMIT,
          );
          // contextUsage 未传时不触碰用量；传 null 表示当前未知，删除缓存。
          if (contextUsage === undefined) {
            return { messagesBySessionKey };
          }
          const piContextUsageBySessionKey = {
            ...state.piContextUsageBySessionKey,
          };
          if (contextUsage) piContextUsageBySessionKey[sessionKey] = contextUsage;
          else delete piContextUsageBySessionKey[sessionKey];
          return {
            messagesBySessionKey,
            piContextUsageBySessionKey: pruneRecord(
              piContextUsageBySessionKey,
              SESSION_MESSAGE_CACHE_LIMIT,
            ),
          };
        }),
      setMessageSyncAnchor: (sessionKey, anchor) =>
        set((state) => {
          if (!sessionKey) return {};
          const messageSyncAnchorBySessionKey = {
            ...state.messageSyncAnchorBySessionKey,
          };
          if (anchor) messageSyncAnchorBySessionKey[sessionKey] = anchor;
          else delete messageSyncAnchorBySessionKey[sessionKey];
          return {
            messageSyncAnchorBySessionKey: pruneRecord(
              messageSyncAnchorBySessionKey,
              SESSION_MESSAGE_CACHE_LIMIT,
            ),
          };
        }),
      setSessionMessageNextCursor: (sessionKey, cursor) =>
        set((state) => {
          if (!sessionKey) return {};
          const messageNextCursorBySessionKey = {
            ...state.messageNextCursorBySessionKey,
          };
          if (cursor) messageNextCursorBySessionKey[sessionKey] = cursor;
          else delete messageNextCursorBySessionKey[sessionKey];
          return {
            messageNextCursorBySessionKey: pruneRecord(
              messageNextCursorBySessionKey,
              SESSION_MESSAGE_CACHE_LIMIT,
            ),
          };
        }),
      setSessionTodos: (sessionKey, todos) =>
        set((state) => {
          if (!sessionKey) return {};
          return {
            todosBySessionKey: pruneRecord(
              {
                ...state.todosBySessionKey,
                [sessionKey]: normalizeTodos(todos),
              },
              SESSION_MESSAGE_CACHE_LIMIT,
            ),
          };
        }),
      setOlderMessagesAvailable: (sessionId, value) =>
        set((state) =>
          sessionId
            ? {
                olderMessagesAvailableBySessionId: {
                  ...state.olderMessagesAvailableBySessionId,
                  [sessionId]: value,
                },
              }
            : {},
        ),
      setModelLimits: (modelLimits) => set({ modelLimits }),
      setSelectedSessionModel: (sessionId, model) =>
        set((state) => {
          if (!sessionId) return {};
          const selectedModelBySessionId = {
            ...state.selectedModelBySessionId,
          };
          if (model) selectedModelBySessionId[sessionId] = model;
          else delete selectedModelBySessionId[sessionId];
          return { selectedModelBySessionId };
        }),
      setPromptDraft: (sessionId, value) =>
        set((state) => {
          if (!sessionId) return {};
          const promptDraftBySessionId = { ...state.promptDraftBySessionId };
          if (value) promptDraftBySessionId[sessionId] = value;
          else delete promptDraftBySessionId[sessionId];
          return {
            promptDraftBySessionId: pruneRecord(
              promptDraftBySessionId,
              PROMPT_DRAFT_LIMIT,
            ),
          };
        }),
      clearPromptDraft: (sessionId) =>
        set((state) => {
          if (!sessionId || !(sessionId in state.promptDraftBySessionId))
            return {};
          const promptDraftBySessionId = { ...state.promptDraftBySessionId };
          delete promptDraftBySessionId[sessionId];
          return { promptDraftBySessionId };
        }),
      setSessionPromptAgent: (sessionId, promptAgent) =>
        set((state) => {
          if (!sessionId) return {};
          return {
            promptAgentBySessionId: pruneRecord(
              { ...state.promptAgentBySessionId, [sessionId]: promptAgent },
              PROMPT_DRAFT_LIMIT,
            ),
          };
        }),
      setPromptAgent: (promptAgent) => set({ promptAgent }),
      setSendShortcut: (sendShortcut) => set({ sendShortcut }),
      setToastNotificationsEnabled: (toastNotificationsEnabled) =>
        set({ toastNotificationsEnabled }),
      setDesktopNotificationsEnabled: (desktopNotificationsEnabled) =>
        set({ desktopNotificationsEnabled }),
      setSoundAlertsEnabled: (soundAlertsEnabled) =>
        set({ soundAlertsEnabled }),
      setSoundAlertVolume: (soundAlertVolume) =>
        set({ soundAlertVolume: clampVolume(soundAlertVolume) }),
      setPrintMarginsMm: (margins) =>
        set((state) => ({
          printMarginsMm: normalizePrintMarginsMm(
            margins,
            state.printMarginsMm,
          ),
        })),
      setPrintDebugEnabled: (printDebugEnabled) => set({ printDebugEnabled }),
      setPrintFontPreset: (printFontPreset) =>
        set({ printFontPreset: normalizePrintFontPreset(printFontPreset) }),
      setPrintCustomFontFamily: (printCustomFontFamily) =>
        set({
          printCustomFontFamily: sanitizePrintFontFamily(printCustomFontFamily),
        }),
      setPrintFontSizePt: (printFontSizePt) =>
        set({ printFontSizePt: clampPrintFontSize(printFontSizePt) }),
      setPrintLayout: (printLayout) =>
        set({ printLayout: normalizePrintLayout(printLayout) }),
      addPendingTaskSession: (sessionID, info = {}) =>
        set((state) => {
          if (!sessionID) return {};
          const pendingTaskSessionIds = state.pendingTaskSessionIds.includes(
            sessionID,
          )
            ? state.pendingTaskSessionIds
            : [...state.pendingTaskSessionIds, sessionID];
          return {
            pendingTaskSessionIds,
            pendingTaskSessions: {
              ...state.pendingTaskSessions,
              [sessionID]: {
                ...(state.pendingTaskSessions[sessionID] || {}),
                sessionID,
                deviceId:
                  info.deviceId ||
                  state.pendingTaskSessions[sessionID]?.deviceId,
                title:
                  info.title || state.pendingTaskSessions[sessionID]?.title,
                projectPath:
                  info.projectPath ||
                  state.pendingTaskSessions[sessionID]?.projectPath,
                createdAt:
                  state.pendingTaskSessions[sessionID]?.createdAt || Date.now(),
              },
            },
          };
        }),
      removePendingTaskSession: (sessionID) =>
        set((state) => ({
          pendingTaskSessionIds: state.pendingTaskSessionIds.filter(
            (id) => id !== sessionID,
          ),
          pendingTaskSessions: Object.fromEntries(
            Object.entries(state.pendingTaskSessions).filter(
              ([id]) => id !== sessionID,
            ),
          ),
        })),
      markSessionIdleNotified: (sessionID, info = {}) =>
        set((state) => {
          if (!sessionID) return {};
          return {
            recentIdleSessions: pruneRecord(
              {
                ...state.recentIdleSessions,
                [sessionID]: {
                  sessionID,
                  title:
                    info.title || state.recentIdleSessions[sessionID]?.title,
                  projectPath:
                    info.projectPath ||
                    state.recentIdleSessions[sessionID]?.projectPath,
                  createdAt: Date.now(),
                },
              },
              SESSION_CACHE_LIMIT,
            ),
          };
        }),
      clearSessionIdleNotice: (sessionID) =>
        set((state) => ({
          recentIdleSessions: Object.fromEntries(
            Object.entries(state.recentIdleSessions).filter(
              ([id]) => id !== sessionID,
            ),
          ),
        })),
      addNotificationHistory: (item) =>
        set((state) => ({
          notificationHistory: [
            {
              id: `notification_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              title: item.title,
              message: item.message,
              color: item.color,
              target: normalizeNotificationTarget(item.target),
              createdAt: Date.now(),
            },
          ...state.notificationHistory,
        ].slice(0, NOTIFICATION_HISTORY_LIMIT),
        notificationUnreadCount: Math.min(
          NOTIFICATION_HISTORY_LIMIT,
          state.notificationUnreadCount + 1,
        ),
      })),
      setNotificationSnapshot: (notificationHistory, notificationUnreadCount) =>
        set({
          notificationHistory: notificationHistory.slice(
            0,
            NOTIFICATION_HISTORY_LIMIT,
          ),
          notificationUnreadCount,
        }),
      upsertNotificationHistory: (item) =>
        set((state) => {
          const existing = state.notificationHistory.filter(
            (current) =>
              current.id !== item.id && current.sourceKey !== item.sourceKey,
          );
          const notificationHistory = [item, ...existing]
            .sort(
              (a, b) =>
                (b.createdRevision || b.createdAt) -
                (a.createdRevision || a.createdAt),
            )
            .slice(0, NOTIFICATION_HISTORY_LIMIT);
          return {
            notificationHistory,
            notificationUnreadCount: notificationHistory.filter(
              (current) => !current.readAt,
            ).length,
          };
        }),
      markNotificationHistoryReadThrough: (revision) =>
        set((state) => ({
          notificationHistory: state.notificationHistory.map((item) =>
            item.createdRevision && item.createdRevision <= revision
              ? { ...item, readAt: item.readAt || Date.now() }
              : item,
          ),
          notificationUnreadCount: state.notificationHistory.filter(
            (item) => !item.createdRevision || item.createdRevision > revision,
          ).length,
        })),
      removeNotificationHistory: (notificationID) =>
        set((state) => {
          const index = state.notificationHistory.findIndex(
            (item) => item.id === notificationID,
          );
        if (index === -1) return {};
        const removed = state.notificationHistory[index];
        const notificationHistory = [
          ...state.notificationHistory.slice(0, index),
          ...state.notificationHistory.slice(index + 1),
        ];
        return {
          notificationHistory,
          notificationUnreadCount: Math.max(
            0,
            state.notificationUnreadCount - (removed.readAt ? 0 : 1),
          ),
        };
      }),
      clearNotificationHistory: () =>
        set({ notificationHistory: [], notificationUnreadCount: 0 }),
      markNotificationsRead: () => set({ notificationUnreadCount: 0 }),
      upsertPendingPermission: (permission) =>
        set((state) => ({
          pendingPermissions: upsertPendingInteraction("permission", state.pendingPermissions, permission),
        })),
      removePendingPermission: (permissionID, deviceId, projectPath, sessionId) =>
        set((state) => {
          const removed = state.pendingPermissions.find(
            (permission) =>
              permission.id === permissionID &&
              permission.deviceId === deviceId &&
              (!projectPath || permission.projectPath === projectPath) &&
              (!sessionId || permission.sessionID === sessionId),
          );
          const pendingPermissions = state.pendingPermissions.filter(
            (permission) =>
              !(
                permission.id === permissionID &&
                permission.deviceId === deviceId &&
                (!projectPath || permission.projectPath === projectPath) &&
                (!sessionId || permission.sessionID === sessionId)
              ),
          );
          if (!removed) return { pendingPermissions };
          const staleKey = pendingKey("permission", removed);
          const legacyKey = legacyPendingKey("permission", removed.deviceId, removed.id);
          if (!state.deferredInboxKeys.includes(staleKey) && !state.deferredInboxKeys.includes(legacyKey))
            return { pendingPermissions };
          return {
            pendingPermissions,
            deferredInboxKeys: state.deferredInboxKeys.filter(
              (key) => key !== staleKey && key !== legacyKey,
            ),
          };
        }),
      upsertPendingPiApproval: (approval) =>
        set((state) => ({
          pendingPiApprovals: upsertPendingInteraction("pi-approval", state.pendingPiApprovals, approval),
        })),
      removePendingPiApproval: (approvalID, deviceId, projectPath, sessionId) =>
        set((state) => {
          const pendingPiApprovals = state.pendingPiApprovals.filter(
            (approval) => !(approval.id === approvalID
              && approval.deviceId === deviceId
              && (!projectPath || approval.projectPath === projectPath)
              && (!sessionId || approval.sessionId === sessionId)),
          );
          const removed = state.pendingPiApprovals.find((approval) => approval.id === approvalID
            && approval.deviceId === deviceId
            && (!projectPath || approval.projectPath === projectPath)
            && (!sessionId || approval.sessionId === sessionId));
          const staleKey = removed ? pendingKey("pi-approval", removed) : "";
          const legacyKey = legacyPendingKey("pi-approval", deviceId, approvalID);
          return {
            pendingPiApprovals,
            deferredInboxKeys: state.deferredInboxKeys.filter((key) => key !== staleKey && key !== legacyKey),
          };
        }),
      replacePendingPiApprovals: (deviceId, sessionId, approvals, cursor, expectedCursor) => {
        const cursorKey = `${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionId)}`;
        let replaced = false;
        set((state) => {
          const currentCursor = state.piApprovalCursors[cursorKey];
          const retiredEpochs = state.piApprovalRetiredEpochs[cursorKey] || [];
          if (cursor) {
            if (retiredEpochs.includes(cursor.epoch)) return {};
            if (currentCursor?.epoch === cursor.epoch && currentCursor.sequence >= cursor.sequence) return {};
            if (expectedCursor !== undefined
              && !samePiApprovalCursor(currentCursor, expectedCursor)
              && currentCursor?.epoch !== cursor.epoch) return {};
          }
          const retained = state.pendingPiApprovals.filter(
            (approval) => approval.deviceId !== deviceId || approval.sessionId !== sessionId,
          );
          const pendingPiApprovals = [...approvals, ...retained];
          const activeKeys = new Set(pendingPiApprovals.map((approval) => pendingKey("pi-approval", approval)));
          let piApprovalRetiredEpochs = state.piApprovalRetiredEpochs;
          if (cursor && currentCursor && currentCursor.epoch !== cursor.epoch) {
            piApprovalRetiredEpochs = {
              ...state.piApprovalRetiredEpochs,
              [cursorKey]: [...retiredEpochs.filter((epoch) => epoch !== currentCursor.epoch), currentCursor.epoch].slice(-4),
            };
          }
          replaced = true;
          return {
            pendingPiApprovals,
            piApprovalCursors: cursor ? { ...state.piApprovalCursors, [cursorKey]: cursor } : state.piApprovalCursors,
            piApprovalRetiredEpochs,
            deferredInboxKeys: state.deferredInboxKeys.filter((key) => {
              const identity = parseInteractionCompositeKey(key);
              return identity?.kind !== "pi-approval"
                || identity.deviceId !== deviceId
                || identity.sessionId !== sessionId
                || activeKeys.has(key);
            }),
          };
        });
        return replaced;
      },
      upsertPendingQuestion: (question) =>
        set((state) => ({
          pendingQuestions: upsertPendingInteraction("question", state.pendingQuestions, question),
        })),
      removePendingQuestion: (questionID, deviceId, projectPath, sessionId) =>
        set((state) => {
          const removed = state.pendingQuestions.find(
            (question) =>
              question.id === questionID && question.deviceId === deviceId &&
              (!projectPath || question.projectPath === projectPath) &&
              (!sessionId || question.sessionID === sessionId),
          );
          const pendingQuestions = state.pendingQuestions.filter(
            (question) =>
              !(question.id === questionID && question.deviceId === deviceId &&
                (!projectPath || question.projectPath === projectPath) &&
                (!sessionId || question.sessionID === sessionId)),
          );
          if (!removed) return { pendingQuestions };
          const staleKey = pendingKey("question", removed);
          const legacyKey = legacyPendingKey("question", removed.deviceId, removed.id);
          if (!state.deferredInboxKeys.includes(staleKey) && !state.deferredInboxKeys.includes(legacyKey))
            return { pendingQuestions };
          return {
            pendingQuestions,
            deferredInboxKeys: state.deferredInboxKeys.filter(
              (key) => key !== staleKey && key !== legacyKey,
            ),
          };
        }),
      recordInboxPermissionResponse: (permission, response) =>
        set((state) => ({
          inboxHistory: pruneInboxHistory([
            {
              id: pendingKey("permission", permission),
              kind: "permission",
              item: permission,
              response,
              respondedAt: Date.now(),
            },
            ...state.inboxHistory.filter(
              (item) =>
                item.id !==
                pendingKey("permission", permission),
            ),
          ]),
        })),
      recordInboxPiApprovalResponse: (approval, response) =>
        set((state) => {
          const respondedAt = Date.now();
          const id = `pi-history:${encodeURIComponent(approval.deviceId)}:${encodeURIComponent(approval.sessionId)}:${respondedAt}:${state.inboxHistory.length}`;
          return {
            // Persist only the non-sensitive decision summary. Approval IDs,
            // paths, commands and expiry data never enter browser storage.
            inboxHistory: pruneInboxHistory([
              {
                id,
                kind: "pi-approval",
                item: {
                  deviceId: approval.deviceId,
                  sessionId: approval.sessionId,
                  tool: approval.tool,
                },
                response,
                respondedAt,
              },
              ...state.inboxHistory,
            ]),
          };
        }),
      recordInboxQuestionResponse: (question, answers, rejected = false) =>
        set((state) => ({
          inboxHistory: pruneInboxHistory([
            {
              id: pendingKey("question", question),
              kind: "question",
              item: question,
              answers,
              rejected,
              respondedAt: Date.now(),
            },
            ...state.inboxHistory.filter(
              (item) =>
                item.id !==
                pendingKey("question", question),
            ),
          ]),
        })),
      markInboxInteractionDeferred: (key) =>
        set((state) => {
          if (!key || state.deferredInboxKeys.includes(key)) return {};
          const next = [...state.deferredInboxKeys, key];
          return {
            deferredInboxKeys:
              next.length > DEFERRED_INBOX_KEY_LIMIT
                ? next.slice(next.length - DEFERRED_INBOX_KEY_LIMIT)
                : next,
          };
        }),
      reconcileDeferredInboxKeys: (activeKeys) =>
        set((state) => {
          if (state.deferredInboxKeys.length === 0) return {};
          const active = new Set(activeKeys);
          const next = state.deferredInboxKeys.filter((key) => active.has(key));
          if (next.length === state.deferredInboxKeys.length) return {};
          return { deferredInboxKeys: next };
        }),
      clearDeferredInboxKeys: () => set({ deferredInboxKeys: [] }),
      markObservedSessionActivity: (deviceId, sessionId, observedAt) =>
        set((state) => {
          if (!deviceId || !sessionId || !Number.isFinite(observedAt)) return {};
          const now = Date.now();
          const next = Object.fromEntries(
            Object.entries(state.observedSessionActivityByKey).filter(
              ([, time]) => now - time <= OBSERVED_ACTIVITY_TTL_MS,
            ),
          );
          const key = `${deviceId}:${sessionId}`;
          next[key] = Math.max(next[key] || 0, observedAt);
          return {
            observedSessionActivityByKey: Object.fromEntries(
              Object.entries(next)
                .sort(([, left], [, right]) => left - right)
                .slice(-OBSERVED_ACTIVITY_LIMIT),
            ),
          };
        }),
      markCreatedSession: (deviceId, sessionId) =>
        set((state) => {
          if (!deviceId || !sessionId) return {};
          const now = Date.now();
          const createdSessionIds = { ...state.createdSessionIds };
          for (const [id, info] of Object.entries(createdSessionIds)) {
            if (now - info.createdAt > CREATED_SESSION_PROPAGATION_TTL_MS)
              delete createdSessionIds[id];
          }
          createdSessionIds[sessionId] = { deviceId, createdAt: now };
          return { createdSessionIds };
        }),
      unmarkCreatedSession: (deviceId, sessionId) =>
        set((state) => {
          if (!sessionId) return {};
          const current = state.createdSessionIds[sessionId];
          if (!current || (deviceId && current.deviceId !== deviceId)) return {};
          const createdSessionIds = { ...state.createdSessionIds };
          delete createdSessionIds[sessionId];
          return { createdSessionIds };
        }),
      isCreatedSessionPropagating: (deviceId, sessionId) => {
        const info = get().createdSessionIds[sessionId];
        if (!deviceId || !info || info.deviceId !== deviceId) return false;
        return Date.now() - info.createdAt <= CREATED_SESSION_PROPAGATION_TTL_MS;
      },
      purgeDeviceData: async (deviceId) => {
        if (!deviceId) return;
        const tombstoneCreatedAt = highResNow();
        const state = get();
        const currentUserId = state.currentUserId || undefined;
        const createdSessionIds = Object.fromEntries(
          Object.entries(state.createdSessionIds).filter(
            ([, info]) => info.deviceId !== deviceId,
          ),
        );
        set(
          purgeDeviceState(
            state as unknown as Record<string, unknown>,
            deviceId,
          ) as unknown as Partial<WebState>,
        );
        if (Object.keys(createdSessionIds).length !== Object.keys(state.createdSessionIds).length) {
          set({ createdSessionIds });
        }
        const durableSessionIds =
          (await deleteCachedDeviceSessionMessages(
            deviceId,
            true,
            tombstoneCreatedAt,
          )) || [];
        if (durableSessionIds.length > 0) {
          set(
            (state) =>
              purgeDeviceState(
                state as unknown as Record<string, unknown>,
                deviceId,
                durableSessionIds,
              ) as unknown as Partial<WebState>,
          );
        }
        await flushIndexedDbStateWrites();
        await purgeIndexedDbDeviceState(deviceId, tombstoneCreatedAt);
        try {
          await deletePromptAttachmentDraftsForDevice(deviceId, currentUserId);
        } catch (err) {
          void logFrontend("error", "device attachment draft purge failed", {
            deviceId,
            message: errorMessage(err),
          });
        }
      },
      purgeSessionData: async (deviceId, sessionId) => {
        if (!deviceId || !sessionId) return;
        const key = `${deviceId}:${sessionId}`;
        const tombstoneCreatedAt = highResNow();
        const state = get();
        const currentUserId = state.currentUserId || undefined;
        set(
          purgeSessionState(
            state as unknown as Record<string, unknown>,
            deviceId,
            sessionId,
          ) as unknown as Partial<WebState>,
        );
        get().unmarkCreatedSession(deviceId, sessionId);
        // Broadcasts (deviceId, sessionId) and writes the durable session
        // tombstone so other tabs invalidate this session and no stale write or
        // whole-store persist can resurrect it.
        await deleteCachedSessionMessages(key, tombstoneCreatedAt);
        await flushIndexedDbStateWrites();
        await purgeIndexedDbSessionState(deviceId, sessionId, tombstoneCreatedAt);
        // Attachment drafts for the lost session are deleted durably so a
        // later hydration cannot resurrect an orphaned attachment. Failure
        // is logged but does not block message/Zustand/whole-store cleanup.
        try {
          await deletePromptAttachmentDraftsForSession(deviceId, sessionId, currentUserId);
        } catch (err) {
          void logFrontend("error", "session attachment draft purge failed", {
            deviceId,
            sessionId,
            message: errorMessage(err),
          });
        }
      },
      // A project lost authorization: strip every known session of that project
      // on this device and write per-session tombstones/broadcasts so their
      // local data can never resurface, while preserving every other project
      // and device untouched. Attachment drafts are cleaned via their own
      // durable barrier mechanism in the attachment draft store.
      purgeProjectSessions: async (deviceId, sessionIds, projectPath, currentUserId) => {
        if (!deviceId) return;
        const knownIds = Array.from(
          new Set(
            (Array.isArray(sessionIds) ? sessionIds : []).filter(
              (sessionId): sessionId is string =>
                typeof sessionId === "string" && Boolean(sessionId),
            ),
          ),
        );

        // Strip known session IDs from Zustand state synchronously so they are
        // inaccessible even if the fallible attachment project scan rejects.
        const tombstoneCreatedAt = highResNow();
        if (knownIds.length > 0) {
          applyProjectSessionStrip(get, set, deviceId, knownIds);
        }

        // Delete message-cache records and write durable tombstones for known
        // sessions BEFORE the attachment project scan. This ensures the session
        // purge signals and tombstones are effective independent of the
        // attachment scan, which may fail or be slow. The Zustand strip above
        // already removed the sessions from state; this makes the durability
        // guarantees match.
        if (knownIds.length > 0) {
          await Promise.all(
            knownIds.map((sessionId) =>
              deleteCachedSessionMessages(
                `${deviceId}:${sessionId}`,
                tombstoneCreatedAt,
              ),
            ),
          ).catch((err) => {
            void logFrontend("error", "project session message cache purge failed", {
              deviceId,
              message: errorMessage(err),
            });
          });
          await flushIndexedDbStateWrites().catch(() => undefined);
          await Promise.all(
            knownIds.map((sessionId) =>
              purgeIndexedDbSessionState(
                deviceId,
                sessionId,
                tombstoneCreatedAt,
              ),
            ),
          ).catch((err) => {
            void logFrontend("error", "project session state purge failed", {
              deviceId,
              message: errorMessage(err),
            });
          });
        }

        let draftSessionIds: string[] = [];
        if (projectPath) {
          try {
            draftSessionIds = await deletePromptAttachmentDraftsForProject(deviceId, projectPath, currentUserId);
          } catch (err) {
            void logFrontend("error", "project attachment draft purge failed", {
              deviceId,
              projectPath,
              message: errorMessage(err),
            });
          }
        }
        // Strip any draft-only session IDs surfaced by the scan (project
        // directory had drafts but no in-memory session existed yet).
        if (draftSessionIds.length > 0) {
          applyProjectSessionStrip(get, set, deviceId, draftSessionIds);
        }
        // Purge message-cache and durable state for sessions discovered only by
        // the attachment scan (draft-only sessions not in the original set).
        const extraSessionIds = draftSessionIds.filter((id) => !knownIds.includes(id));
        if (extraSessionIds.length > 0) {
          await Promise.all(
            extraSessionIds.map((sessionId) =>
              deleteCachedSessionMessages(
                `${deviceId}:${sessionId}`,
                tombstoneCreatedAt,
              ),
            ),
          ).catch((err) => {
            void logFrontend("error", "project session message cache purge failed", {
              deviceId,
              message: errorMessage(err),
            });
          });
          await flushIndexedDbStateWrites().catch(() => undefined);
          await Promise.all(
            extraSessionIds.map((sessionId) =>
              purgeIndexedDbSessionState(
                deviceId,
                sessionId,
                tombstoneCreatedAt,
              ),
            ),
          ).catch((err) => {
            void logFrontend("error", "project session state purge failed", {
              deviceId,
              message: errorMessage(err),
            });
          });
        }
      },
      clearDeviceData: async (deviceId) => {
        if (!deviceId) return;
        set(
          purgeDeviceState(
            get() as unknown as Record<string, unknown>,
            deviceId,
          ) as unknown as Partial<WebState>,
        );
        await deleteCachedDeviceSessionMessages(deviceId, false);
      },
      restoreDeviceData: async (deviceId, authoritativeListStartedAt) => {
        return restoreCachedDeviceSessionMessages(
          deviceId,
          authoritativeListStartedAt,
        );
      },
      restoreSessionData: async (deviceId, sessionId, authoritativeListStartedAt) => {
        return restoreCachedSessionMessages(
          deviceId,
          sessionId,
          authoritativeListStartedAt,
        );
      },
      resetWorkspaceState: () => {
        set({
          devices: [],
          devicesLoaded: false,
          selectedDeviceId: "",
          projectPath: "",
          activeProjectPath: "",
          sessions: [],
          sessionsByProjectKey: {},
          selectedSessionIdByProjectKey: {},
          hasOlderSessionsByProjectKey: {},
          sessionProjectIndex: {},
          projectsByDeviceId: {},
          sessionRuntimeStatusByProjectKey: {},
          piFallbackRuntimeStatusByProjectKey: {},
          piRoutingBySessionKey: {},
          piAccountStatusDeviceIds: [],
          mainSessionIDsByProjectKey: {},
          selectedSessionId: "",
          currentUserId: "",
          messages: [],
          messagesBySessionKey: {},
          piContextUsageBySessionKey: {},
          messageSyncAnchorBySessionKey: {},
          messageNextCursorBySessionKey: {},
          todosBySessionKey: {},
          olderMessagesAvailableBySessionId: {},
          modelLimits: {},
          selectedModelBySessionId: {},
          promptDraftBySessionId: {},
          promptAgentBySessionId: {},
          pendingTaskSessionIds: [],
          pendingTaskSessions: {},
          recentIdleSessions: {},
          notificationHistory: [],
          notificationUnreadCount: 0,
          pendingPermissions: [],
          pendingPiApprovals: [],
          piApprovalCursors: {},
          piApprovalRetiredEpochs: {},
          pendingQuestions: [],
          inboxHistory: [],
          deferredInboxKeys: [],
          observedSessionActivityByKey: {},
          createdSessionIds: {},
        });
        void clearAllPromptAttachmentDrafts().catch(() => undefined);
      },
    }),
    {
      name: "code-mirror-web-state-v1",
      storage: createJSONStorage(() => createIndexedDbStorage()),
      version: 9,
      migrate: async (persistedState, version) =>
        await migratePersistedState(persistedState, version) as WebState,
      partialize: (state) => ({
        // Pi approvals may contain external paths or commands and are restored
        // only from the authoritative coding-agent snapshot, never IndexedDB.
        devices: safeArray(state.devices),
        selectedDeviceId: state.selectedDeviceId,
        projectPath: state.projectPath,
        activeProjectPath: state.activeProjectPath,
        sessions: displaySessions(safeArray(state.sessions)),
        sessionsByProjectKey: normalizeSessionArrayRecord(
          state.sessionsByProjectKey,
        ),
        selectedSessionIdByProjectKey: normalizeStringRecord(
          state.selectedSessionIdByProjectKey,
        ),
        hasOlderSessionsByProjectKey: normalizeBooleanRecord(
          state.hasOlderSessionsByProjectKey,
        ),
        sessionProjectIndex: state.sessionProjectIndex,
        projectsByDeviceId: state.projectsByDeviceId,
        selectedSessionId: state.selectedSessionId,
        messagesBySessionKey: {},
        messageNextCursorBySessionKey: normalizeStringRecord(
          state.messageNextCursorBySessionKey,
        ),
        todosBySessionKey: normalizeTodoArrayRecord(state.todosBySessionKey),
        olderMessagesAvailableBySessionId: normalizeBooleanRecord(
          state.olderMessagesAvailableBySessionId,
        ),
        modelLimits: state.modelLimits,
        selectedModelBySessionId: normalizeSelectedModelRecord(
          state.selectedModelBySessionId,
        ),
        promptDraftBySessionId: normalizeStringRecord(
          state.promptDraftBySessionId,
        ),
        promptAgentBySessionId: normalizePromptAgentRecord(
          state.promptAgentBySessionId,
        ),
        promptAgent: state.promptAgent,
        sendShortcut: state.sendShortcut,
        toastNotificationsEnabled: state.toastNotificationsEnabled,
        desktopNotificationsEnabled: state.desktopNotificationsEnabled,
        soundAlertsEnabled: state.soundAlertsEnabled,
        soundAlertVolume: state.soundAlertVolume,
        printMarginsMm: normalizePrintMarginsMm(state.printMarginsMm),
        printDebugEnabled: state.printDebugEnabled,
        printFontPreset: normalizePrintFontPreset(state.printFontPreset),
        printCustomFontFamily: sanitizePrintFontFamily(
          state.printCustomFontFamily,
        ),
        printFontSizePt: clampPrintFontSize(state.printFontSizePt),
        printLayout: normalizePrintLayout(state.printLayout),
        pendingTaskSessionIds: safeArray(state.pendingTaskSessionIds),
        pendingTaskSessions: normalizePendingTaskSessions(
          state.pendingTaskSessions,
          state.pendingTaskSessionIds,
        ),
        recentIdleSessions: normalizeRecentIdleSessions(
          state.recentIdleSessions,
        ),
        inboxHistory: normalizeInboxHistory(state.inboxHistory),
        deferredInboxKeys: normalizeDeferredInboxKeys(state.deferredInboxKeys),
      }),
    },
  ),
);

// Cross-tab purges must invalidate mounted views as well as IndexedDB caches.
// The subscriber only mutates local state, so a session purge signal cannot
// loop back into another purge in this tab.
subscribeToIndexedDbPurgeSignals((signal) => {
  useWebStore.setState((state) => {
    if (signal.scope === "device") {
      // Owner-scoped attachment device signals carry `ownerUserId` and target
      // only the attachment store. A foreign-owner same-device purge must NOT
      // strip this tab's device state or created-session marks.
      const isAttachmentOwnerScoped =
        typeof (signal as { ownerUserId?: string }).ownerUserId === "string" &&
        (signal as { ownerUserId?: string }).ownerUserId !== "";
      if (isAttachmentOwnerScoped) {
        return {};
      }
      const createdSessionIds = Object.fromEntries(
        Object.entries(state.createdSessionIds).filter(
          ([, info]) => info.deviceId !== signal.deviceId,
        ),
      );
      return {
        ...(purgeDeviceState(
          state as unknown as Record<string, unknown>,
          signal.deviceId,
        ) as unknown as Partial<WebState>),
        createdSessionIds,
      };
    }
    if (signal.scope === "session") {
      // Owner-scoped attachment purge signals carry `ownerUserId`. These
      // originate from owner-scoped `deletePromptAttachmentDraftsForProject`
      // (the only path that emits session signals with ownerUserId) and
      // target only the attachment store. Store/resource/Zustand revocation
      // semantics remain current-account scoped: a foreign-owner same
      // device/session purge signal must NOT clear this tab's session
      // state, draft, or created-session mark.
      const isAttachmentOwnerScoped =
        typeof (signal as { ownerUserId?: string }).ownerUserId === "string" &&
        (signal as { ownerUserId?: string }).ownerUserId !== "";
      if (isAttachmentOwnerScoped) {
        return {};
      }
      const createdSessionIds = { ...state.createdSessionIds };
      const created = createdSessionIds[signal.sessionId];
      if (created && created.deviceId === signal.deviceId)
        delete createdSessionIds[signal.sessionId];
      return {
        ...(purgeSessionState(
          state as unknown as Record<string, unknown>,
          signal.deviceId,
          signal.sessionId,
        ) as unknown as Partial<WebState>),
        createdSessionIds,
      };
    }
    if (signal.scope === "global") {
      return {
        messages: [],
        messagesBySessionKey: {},
        piContextUsageBySessionKey: {},
        messageSyncAnchorBySessionKey: {},
        messageNextCursorBySessionKey: {},
        todosBySessionKey: {},
        olderMessagesAvailableBySessionId: {},
        selectedModelBySessionId: {},
        promptDraftBySessionId: {},
        promptAgentBySessionId: {},
        pendingTaskSessionIds: [],
        pendingTaskSessions: {},
        recentIdleSessions: {},
        pendingPermissions: [],
        pendingPiApprovals: [],
        pendingQuestions: [],
        inboxHistory: [],
        deferredInboxKeys: [],
        observedSessionActivityByKey: {},
      };
    }
    return {};
  });
});

function applyUpdater<T>(value: Updater<T>, current: T) {
  return typeof value === "function"
    ? (value as (current: T) => T)(current)
    : value;
}

function safeArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function upsertById<T extends { id: string }>(items: T[], item: T) {
  const index = items.findIndex((current) => current.id === item.id);
  if (index < 0) return [item, ...items];
  return items.map((current, currentIndex) =>
    currentIndex === index ? { ...current, ...item } : current,
  );
}

function upsertPendingInteraction<T extends { id: string; deviceId: string; projectPath: string; sessionID?: string; sessionId?: string }>(
  kind: InteractionKind,
  items: T[],
  item: T,
) {
  const key = interactionCompositeKeyForItem(kind, item);
  let index = items.findIndex((current) => interactionCompositeKeyForItem(kind, current) === key);
  if (index < 0) {
    index = items.findIndex((current) => current.id === item.id
      && current.deviceId === item.deviceId
      && (current.sessionId || current.sessionID || "") === (item.sessionId || item.sessionID || "")
      && (!current.projectPath || !item.projectPath));
  }
  if (index < 0) return [item, ...items];
  return items.map((current, currentIndex) =>
    currentIndex === index ? { ...current, ...item } : current,
  );
}

function pendingKey(kind: InteractionKind, item: PendingPermission | PendingPiApproval | PendingQuestion) {
  return interactionCompositeKeyForItem(kind, item);
}

function legacyPendingKey(kind: InteractionKind, deviceId: string, id: string) {
  return `${kind}:${encodeURIComponent(deviceId || "_")}:${encodeURIComponent(id || "_")}`;
}

async function migratePersistedState(
  persistedState: unknown,
  version: number,
): Promise<Partial<WebState>> {
  if (!persistedState || typeof persistedState !== "object") return {};
  const state = persistedState as Partial<WebState>;
  const clearLegacyMessageState = version < 4;
  // v9 把单一的打印边距迁移为四边独立边距。
  const legacyPrintMarginMm = clampPrintMarginMm(
    (state as { printMarginMm?: unknown }).printMarginMm,
  );
  const migrated = {
    ...state,
    devices: safeArray(state.devices),
    sessionProjectIndex: state.sessionProjectIndex || {},
    projectsByDeviceId: state.projectsByDeviceId || {},
    sessions: displaySessions(safeArray(state.sessions)),
    sessionsByProjectKey: normalizeSessionArrayRecord(
      state.sessionsByProjectKey,
    ),
    selectedSessionIdByProjectKey: normalizeStringRecord(
      state.selectedSessionIdByProjectKey,
    ),
    hasOlderSessionsByProjectKey: normalizeBooleanRecord(
      state.hasOlderSessionsByProjectKey,
    ),
    messages: [],
    messagesBySessionKey: {},
    piContextUsageBySessionKey: {},
    messageSyncAnchorBySessionKey: {},
    messageNextCursorBySessionKey: clearLegacyMessageState
      ? {}
      : normalizeStringRecord(state.messageNextCursorBySessionKey),
    todosBySessionKey: normalizeTodoArrayRecord(state.todosBySessionKey),
    olderMessagesAvailableBySessionId: clearLegacyMessageState
      ? {}
      : normalizeBooleanRecord(state.olderMessagesAvailableBySessionId),
    modelLimits: state.modelLimits || {},
    selectedModelBySessionId: normalizeSelectedModelRecord(
      state.selectedModelBySessionId,
    ),
    promptDraftBySessionId: normalizeStringRecord(state.promptDraftBySessionId),
    promptAgentBySessionId: normalizePromptAgentRecord(
      state.promptAgentBySessionId,
    ),
    soundAlertVolume: clampVolume(state.soundAlertVolume ?? 0.6),
    printMarginsMm: normalizePrintMarginsMm(state.printMarginsMm, {
      top: legacyPrintMarginMm,
      right: legacyPrintMarginMm,
      bottom: legacyPrintMarginMm,
      left: legacyPrintMarginMm,
    }),
    printDebugEnabled: Boolean(state.printDebugEnabled),
    printFontPreset: normalizePrintFontPreset(state.printFontPreset),
    printCustomFontFamily: sanitizePrintFontFamily(state.printCustomFontFamily),
    printFontSizePt: clampPrintFontSize(state.printFontSizePt ?? 11),
    printLayout: normalizePrintLayout(state.printLayout),
    pendingTaskSessionIds: safeArray(state.pendingTaskSessionIds),
    pendingTaskSessions: normalizePendingTaskSessions(
      state.pendingTaskSessions,
      state.pendingTaskSessionIds,
    ),
    recentIdleSessions: normalizeRecentIdleSessions(state.recentIdleSessions),
    notificationHistory: normalizeNotificationHistory(
      state.notificationHistory,
    ),
    notificationUnreadCount: normalizeNotificationUnreadCount(
      state.notificationUnreadCount,
      state.notificationHistory,
    ),
    pendingPermissions: [],
    pendingPiApprovals: [],
    piApprovalCursors: {},
    piApprovalRetiredEpochs: {},
    pendingQuestions: [],
    inboxHistory: normalizeInboxHistory(state.inboxHistory),
    deferredInboxKeys: normalizeDeferredInboxKeys(state.deferredInboxKeys),
  };
  const withDeviceAssociations =
    version < 5 ? migrateV4DeviceAssociations(migrated) : migrated;
  // Version 6 moves notification history to Cloud; discard the old local copy once.
  const withCloudNotifications = version < 6
    ? {
        ...withDeviceAssociations,
        notificationHistory: [],
        notificationUnreadCount: 0,
      }
    : withDeviceAssociations;
  const hasPiCapableDevice = safeArray(state.devices).some(
    (device) => device.backendKind === "pi" || device.backendKind === "hybrid",
  );
  if (version >= 7 || !hasPiCapableDevice) return withCloudNotifications;

  // Earlier Pi catalogs persisted raw workspace paths. Drop workspace-bound
  // caches once so those paths cannot survive the public DTO redaction.
  await clearAllPromptAttachmentDrafts();
  return {
    ...withCloudNotifications,
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionsByProjectKey: {},
    selectedSessionIdByProjectKey: {},
    hasOlderSessionsByProjectKey: {},
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    selectedSessionId: "",
    messageNextCursorBySessionKey: {},
    todosBySessionKey: {},
    olderMessagesAvailableBySessionId: {},
    modelLimits: {},
    selectedModelBySessionId: {},
    promptDraftBySessionId: {},
    promptAgentBySessionId: {},
    pendingTaskSessionIds: [],
    pendingTaskSessions: {},
    recentIdleSessions: {},
    pendingPermissions: [],
    pendingQuestions: [],
    inboxHistory: [],
    deferredInboxKeys: [],
  };
}

function migrateV4DeviceAssociations(
  state: Partial<WebState>,
): Partial<WebState> {
  const inferred = new Map<
    string,
    {
      deviceId: string;
      projectPath: string;
      projectID?: string;
      title?: string;
    }
  >();
  const infer = (
    sessionID: string,
    info: {
      deviceId?: string;
      projectPath?: string;
      projectID?: string;
      title?: string;
    },
  ) => {
    if (!sessionID || !info.deviceId) return;
    const existing = inferred.get(sessionID);
    inferred.set(sessionID, {
      deviceId: info.deviceId,
      projectPath: info.projectPath || existing?.projectPath || "",
      projectID: info.projectID || existing?.projectID,
      title: info.title || existing?.title,
    });
  };
  for (const [key, sessions] of Object.entries(
    state.sessionsByProjectKey || {},
  )) {
    const separator = key.indexOf(":");
    if (separator < 1) continue;
    const deviceId = key.slice(0, separator);
    const projectPath = key.slice(separator + 1);
    for (const session of sessions)
      infer(session.id, { deviceId, projectPath, title: session.title });
  }
  for (const [sessionID, task] of Object.entries(
    state.pendingTaskSessions || {},
  )) {
    infer(sessionID, task);
  }
  const selectedDeviceId =
    typeof state.selectedDeviceId === "string" ? state.selectedDeviceId : "";
  for (const session of state.sessions || []) {
    infer(session.id, {
      deviceId: session.id === state.selectedSessionId ? selectedDeviceId : "",
      projectPath: state.activeProjectPath || state.projectPath,
      title: session.title,
    });
  }
  if (state.selectedSessionId)
    infer(state.selectedSessionId, {
      deviceId: selectedDeviceId,
      projectPath: state.activeProjectPath || state.projectPath,
    });
  const sessionProjectIndex = Object.fromEntries([
    ...Object.entries(state.sessionProjectIndex || {}).flatMap(
      ([sessionID, info]) => {
        const guessed = inferred.get(sessionID);
        const deviceId =
          info.deviceId ||
          guessed?.deviceId ||
          (sessionID === state.selectedSessionId ? selectedDeviceId : "");
        return deviceId ? [[sessionID, { ...guessed, ...info, deviceId }]] : [];
      },
    ),
    ...Array.from(inferred.entries())
      .filter(
        ([sessionID]) => !(sessionID in (state.sessionProjectIndex || {})),
      )
      .map(([sessionID, info]) => [sessionID, info]),
  ]);
  const known = new Set(Object.keys(sessionProjectIndex));
  const retain = <T>(record: Record<string, T> | undefined) =>
    Object.fromEntries(
      Object.entries(record || {}).filter(([sessionID]) =>
        known.has(sessionID),
      ),
    );
  return {
    ...state,
    sessionProjectIndex,
    olderMessagesAvailableBySessionId: retain(
      state.olderMessagesAvailableBySessionId,
    ),
    selectedModelBySessionId: retain(state.selectedModelBySessionId),
    promptDraftBySessionId: retain(state.promptDraftBySessionId),
    promptAgentBySessionId: retain(state.promptAgentBySessionId),
    recentIdleSessions: retain(state.recentIdleSessions),
    pendingTaskSessionIds: (state.pendingTaskSessionIds || []).filter(
      (sessionID) => known.has(sessionID),
    ),
    pendingTaskSessions: retain(state.pendingTaskSessions),
  };
}

function normalizeBooleanRecord(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  );
}

function normalizeStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function normalizeSessionArrayRecord(
  value: unknown,
): Record<string, Session[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, sessions]) =>
      Array.isArray(sessions)
        ? [
            [
              key,
              displaySessions(sessions as Session[]).slice(
                0,
                SESSION_CACHE_LIMIT,
              ),
            ],
          ]
        : [],
    ),
  );
}

function normalizeTodoArrayRecord(value: unknown): Record<string, Todo[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, todos]) =>
      Array.isArray(todos) ? [[key, normalizeTodos(todos)]] : [],
    ),
  );
}

function normalizeTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const todo = item as Partial<Todo>;
    return [
      {
        id: typeof todo.id === "string" && todo.id ? todo.id : `todo_${index}`,
        content: typeof todo.content === "string" ? todo.content : "",
        status: typeof todo.status === "string" ? todo.status : "pending",
        priority: typeof todo.priority === "string" ? todo.priority : "medium",
      },
    ];
  });
}

function pruneRecord<T>(record: Record<string, T>, limit: number) {
  const entries = Object.entries(record);
  if (entries.length <= limit) return record;
  return Object.fromEntries(entries.slice(entries.length - limit));
}

function normalizeSelectedModelRecord(
  value: unknown,
): Record<string, SelectedModel> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([sessionId, model]) => {
      if (!model || typeof model !== "object" || Array.isArray(model))
        return [];
      const candidate = model as Partial<SelectedModel>;
      const thinkingLevel = candidate.thinkingLevel;
      const validThinkingLevel = thinkingLevel === undefined || thinkingLevel === "off" || thinkingLevel === "minimal" || thinkingLevel === "low" || thinkingLevel === "medium" || thinkingLevel === "high" || thinkingLevel === "xhigh" || thinkingLevel === "max";
      return typeof candidate.providerID === "string" &&
        typeof candidate.modelID === "string" && validThinkingLevel
        ? [
            [
              sessionId,
              { providerID: candidate.providerID, modelID: candidate.modelID, ...(thinkingLevel ? { thinkingLevel } : {}) },
            ],
          ]
        : [];
    }),
  );
}

function normalizePromptAgentRecord(
  value: unknown,
): Record<string, PromptAgent> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, PromptAgent] =>
        entry[1] === "plan" || entry[1] === "build",
    ),
  );
}

function clampVolume(value: unknown) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : 0.6;
}

function clampPrintFontSize(value: unknown) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(18, Math.max(8, Math.round(value)))
    : 11;
}

function normalizePrintFontPreset(value: unknown): PrintFontPreset {
  return value === "serif" ||
    value === "mono" ||
    value === "chinese-sans" ||
    value === "chinese-serif" ||
    value === "custom"
    ? value
    : "system";
}

function normalizePrintLayout(value: unknown): PrintLayout {
  return value === "landscape-two-column" ? value : "portrait";
}

function sanitizePrintFontFamily(value: unknown) {
  return typeof value === "string"
    ? value
        .replace(/[;\n\r{}<>]/g, "")
        .trim()
        .slice(0, 160)
    : "";
}

function normalizePendingTaskSessions(
  value: unknown,
  legacyIds: unknown,
): Record<string, PendingTaskSession> {
  const tasks: Record<string, PendingTaskSession> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [sessionID, task] of Object.entries(value)) {
      if (
        !sessionID ||
        !task ||
        typeof task !== "object" ||
        Array.isArray(task)
      )
        continue;
      const candidate = task as Partial<PendingTaskSession>;
      tasks[sessionID] = {
        sessionID,
        title:
          typeof candidate.title === "string" ? candidate.title : undefined,
        projectPath:
          typeof candidate.projectPath === "string"
            ? candidate.projectPath
            : undefined,
        deviceId:
          typeof candidate.deviceId === "string"
            ? candidate.deviceId
            : undefined,
        createdAt:
          typeof candidate.createdAt === "number" &&
          Number.isFinite(candidate.createdAt)
            ? candidate.createdAt
            : Date.now(),
      };
    }
  }
  const legacySessionIds = Array.isArray(legacyIds) ? legacyIds : [];
  for (const sessionID of legacySessionIds.filter(
    (id): id is string => typeof id === "string" && Boolean(id),
  )) {
    if (!tasks[sessionID])
      tasks[sessionID] = { sessionID, createdAt: Date.now() };
  }
  return tasks;
}

function normalizeRecentIdleSessions(
  value: unknown,
): Record<string, RecentIdleSession> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([sessionID, notice]) => {
      if (
        !sessionID ||
        !notice ||
        typeof notice !== "object" ||
        Array.isArray(notice)
      )
        return [];
      const candidate = notice as Partial<RecentIdleSession>;
      return [
        [
          sessionID,
          {
            sessionID,
            title:
              typeof candidate.title === "string" ? candidate.title : undefined,
            projectPath:
              typeof candidate.projectPath === "string"
                ? candidate.projectPath
                : undefined,
            createdAt:
              typeof candidate.createdAt === "number" &&
              Number.isFinite(candidate.createdAt)
                ? candidate.createdAt
                : Date.now(),
          },
        ],
      ];
    }),
  );
}

function normalizeNotificationHistory(
  value: unknown,
): NotificationHistoryItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const candidate = item as Partial<NotificationHistoryItem>;
      const title =
        typeof candidate.title === "string" ? candidate.title.trim() : "";
      const message =
        typeof candidate.message === "string" ? candidate.message.trim() : "";
      if (!title && !message) return [];
      return [
        {
          id:
            typeof candidate.id === "string" && candidate.id
              ? candidate.id
              : `notification_${index}`,
          title: title || "Notification",
          message,
          color:
            typeof candidate.color === "string" ? candidate.color : undefined,
          target: normalizeNotificationTarget(candidate.target),
          createdAt:
            typeof candidate.createdAt === "number" &&
            Number.isFinite(candidate.createdAt)
              ? candidate.createdAt
              : Date.now(),
        },
      ];
    })
    .slice(0, NOTIFICATION_HISTORY_LIMIT);
}

function normalizeNotificationTarget(
  value: unknown,
): NotificationTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const target = value as Partial<NotificationTarget>;
  const normalized: NotificationTarget = {};
  if (typeof target.deviceId === "string" && target.deviceId)
    normalized.deviceId = target.deviceId;
  if (typeof target.projectPath === "string" && target.projectPath)
    normalized.projectPath = target.projectPath;
  if (typeof target.sessionID === "string" && target.sessionID)
    normalized.sessionID = target.sessionID;
  if (typeof target.messageID === "string" && target.messageID)
    normalized.messageID = target.messageID;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeNotificationUnreadCount(value: unknown, history: unknown) {
  const historyCount = Array.isArray(history)
    ? Math.min(history.length, NOTIFICATION_HISTORY_LIMIT)
    : 0;
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(historyCount, Math.max(0, Math.round(value)));
}

function normalizePendingItems<
  T extends { id: string; sessionID: string; deviceId: string },
>(items: T[] | undefined) {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item) => item && item.id && item.sessionID && item.deviceId,
  );
}

function normalizeDeferredInboxKeys(
  value: unknown,
) {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !raw || seen.has(raw)) continue;
    seen.add(raw);
    result.push(raw);
    if (result.length >= DEFERRED_INBOX_KEY_LIMIT) break;
  }
  return result.filter(isDeferredInboxKey);
}

function isDeferredInboxKey(key: string) {
  return deferredInboxKeyKind(key) !== "";
}

function deferredInboxKeyKind(key: string): InteractionKind | "" {
  return parseInteractionCompositeKey(key)?.kind || "";
}

function samePiApprovalCursor(left: PiApprovalCursorState | undefined, right: PiApprovalCursorState | null) {
  if (!left || !right) return !left && !right;
  return left.epoch === right.epoch && left.sequence === right.sequence;
}

function pruneInboxHistory(items: InboxHistoryItem[]) {
  return items.length > INBOX_HISTORY_PRUNE_LIMIT
    ? items.slice(0, INBOX_HISTORY_KEEP_LIMIT)
    : items;
}

function normalizeInboxHistory(value: unknown): InboxHistoryItem[] {
  if (!Array.isArray(value)) return [];
  return pruneInboxHistory(
    value.flatMap((item): InboxHistoryItem[] => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const candidate = item as Partial<InboxHistoryItem>;
      if (candidate.kind === "permission") {
        const permission = normalizePendingItems([
          candidate.item as PendingPermission,
        ])[0];
        if (
          !permission ||
          (candidate.response !== "once" &&
            candidate.response !== "always" &&
            candidate.response !== "reject")
        )
          return [];
        return [
          {
            id: pendingKey("permission", permission),
            kind: "permission",
            item: permission,
            response: candidate.response,
            respondedAt:
              typeof candidate.respondedAt === "number" &&
              Number.isFinite(candidate.respondedAt)
                ? candidate.respondedAt
                : Date.now(),
          },
        ];
      }
      if (candidate.kind === "pi-approval") {
        const summary = candidate.item as Partial<PiApprovalHistorySummary>;
        if (
          !summary ||
          typeof summary.deviceId !== "string" ||
          !summary.deviceId ||
          typeof summary.sessionId !== "string" ||
          !summary.sessionId ||
          (summary.tool !== "read" && summary.tool !== "write" && summary.tool !== "edit" && summary.tool !== "bash") ||
          (candidate.response !== "once" && candidate.response !== "session" && candidate.response !== "reject") ||
          typeof candidate.id !== "string" ||
          !candidate.id.startsWith("pi-history:") ||
          candidate.id.length > 1024
        ) return [];
        return [{
          id: candidate.id,
          kind: "pi-approval",
          item: {
            deviceId: summary.deviceId,
            sessionId: summary.sessionId,
            tool: summary.tool,
          },
          response: candidate.response,
          respondedAt:
            typeof candidate.respondedAt === "number" && Number.isFinite(candidate.respondedAt)
              ? candidate.respondedAt
              : Date.now(),
        }];
      }
      if (candidate.kind === "question") {
        const question = normalizePendingItems([
          candidate.item as PendingQuestion,
        ])[0];
        if (!question) return [];
        const answers = Array.isArray(candidate.answers)
          ? candidate.answers
              .map((answer) =>
                Array.isArray(answer)
                  ? answer.filter(
                      (value): value is string => typeof value === "string",
                    )
                  : [],
              )
              .filter((answer) => answer.length > 0)
          : undefined;
        return [
          {
            id: pendingKey("question", question),
            kind: "question",
            item: question,
            answers,
            rejected: candidate.rejected === true,
            respondedAt:
              typeof candidate.respondedAt === "number" &&
              Number.isFinite(candidate.respondedAt)
                ? candidate.respondedAt
                : Date.now(),
          },
        ];
      }
      return [];
    }),
  );
}

function normalizeIncomingSessionStatuses(
  value: unknown,
): Record<string, SessionStatusType> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, SessionStatusType> = {};
  for (const [sessionId, rawStatus] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (!sessionId) continue;
    if (
      rawStatus === "busy" ||
      rawStatus === "retry" ||
      rawStatus === "attention" ||
      rawStatus === "idle"
    ) {
      result[sessionId] = rawStatus;
    }
  }
  return result;
}
