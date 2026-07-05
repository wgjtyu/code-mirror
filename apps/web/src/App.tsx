import { Component, ErrorInfo, FormEvent, lazy, ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Alert,
  AppShell,
  Badge,
  Box,
  Button,
  Card,
  Code,
  Container,
  Group,
  Loader,
  Modal,
  PasswordInput,
  Progress,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMediaQuery } from "@mantine/hooks";
import { IconDeviceLaptop, IconCircleCheck, IconCircleX } from "@tabler/icons-react";
import { Device, FilePartInput, MessageBundle, ModelInfo, ModelLimits, OpencodeError, OpencodeProject, ProjectResource, ResourceAccessRole, ResourceGrant, Session, SessionResource, TokenUsage, attachmentPreviewURL, createShare, deleteShare, listDevices, listMyShares, listResourceProjects, listResourceSessions, listShares, logFrontend, me, opencode, opencodeEventsURL, opencodeEventsWSURL, registerDevice, unauthorizedEventName, updateShareRole, uploadAttachments } from "./api";
import { AuthProvider, AuthState, RequireAdmin, useAuth } from "./auth";
import { PendingPermission, PendingQuestion, PromptAgent, RecentIdleSession, SelectedModel, SendShortcut, SessionProjectInfo, useWebStore } from "./store";
import { pendingCountsByProject } from "./pending";
import { usePendingInteractions } from "./usePendingInteractions";
import { OpencodeEvent, SessionStatusDetail, SessionStatusType, useOpencodeEvents } from "./useOpencodeEvents";
import { normalizePermissionList, normalizeQuestionList, normalizeSession, parseOpencodeEvent } from "./opencodeEventParser";
import { mergeMessageBundles, removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";
import { canUseIndexedDB } from "./indexedDbStorage";
import { clearCachedSessionMessages, getCachedSessionMessages, getSessionMessageCacheStats } from "./messageCacheDb";
import { ApprovingPermissionAction, PermissionResponse } from "./NavbarInbox";
import { useProjectSessions } from "./useProjectSessions";
import { isSubAgentSession } from "./sessionFilters";
import { useNotifications } from "./useNotifications";
import { canOperate, canShare, effectiveAccessRole, isViewOnly } from "./accessRoles";
import { DevicePanel } from "./DevicePanel";
import { ProjectPanel } from "./ProjectPanel";
import { SessionList } from "./SessionList";
import { BusyAction } from "./appTypes";
import { useAuthForms } from "./useAuthForms";
import { SettingsModal, StorageStats } from "./SettingsModal";
import { DeviceRegisterModal } from "./DeviceRegisterModal";
import { ResourceShareModal, ShareTarget } from "./ResourceShareModal";
import { AuthPage } from "./AuthPage";
import { ConsoleHeader } from "./ConsoleHeader";
import { ChatPanel } from "./ChatPanel";
import { contextUsage, formatTokenCount } from "./contextUsage";
import type { ProjectListMetrics } from "./ProjectList";

type MobilePane = "devices" | "projects" | "sessions" | "messages";

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
    turnstile?: {
      render: (container: HTMLElement, options: Record<string, unknown>) => string;
      reset: (widgetID?: string) => void;
      remove: (widgetID?: string) => void;
    };
  }
}
const AdminPage = lazy(() => import("./AdminPage").then((module) => ({ default: module.AdminPage })));
const EMPTY_TODOS: [] = [];

type SubAgentMessageListener = (event: OpencodeEvent) => void;
type RegisterSubAgentMessageListener = (deviceId: string, sessionId: string, listener: SubAgentMessageListener) => () => void;

function emptyStorageStats(): StorageStats {
  return {
    indexedDbAvailable: canUseIndexedDB(),
    usageBytes: 0,
    quotaBytes: 0,
    messageCacheSessions: 0,
    messageCacheMessages: 0,
    messageCacheUpdatedAt: 0,
  };
}

function isIdleRefreshEvent(event: OpencodeEvent) {
  return event.type === "session.idle" || (event.type === "session.status" && event.status === "idle");
}

async function decodeOpencodeWSMessage(data: unknown) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return decodeGzipBuffer(data);
  if (data instanceof Blob) return decodeGzipBuffer(await data.arrayBuffer());
  return "";
}

async function decodeGzipBuffer(data: ArrayBuffer) {
  if (typeof DecompressionStream === "undefined") return new TextDecoder().decode(data);
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new TextDecoder().decode(buffer);
}

export function App() {
  const { auth, currentUser, signIn, signOut, clearLocalAuth, refreshCurrentUser } = useAuth();
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [deviceModalOpen, setDeviceModalOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [projectResources, setProjectResources] = useState<ProjectResource[]>([]);
  const [sessionResources, setSessionResources] = useState<SessionResource[]>([]);
  const [mySharedProjects, setMySharedProjects] = useState<ProjectResource[]>([]);
  const [mySharedSessions, setMySharedSessions] = useState<SessionResource[]>([]);
  const isMobileConsole = useMediaQuery("(max-width: 48em)");
  const [mobilePane, setMobilePane] = useState<MobilePane>("devices");
  const devices = useWebStore((state) => state.devices);
  const setDevices = useWebStore((state) => state.setDevices);
  const selectedDeviceId = useWebStore((state) => state.selectedDeviceId);
  const setSelectedDeviceId = useWebStore((state) => state.setSelectedDeviceId);
  const projectPathInput = useWebStore((state) => state.projectPath);
  const setProjectPath = useWebStore((state) => state.setProjectPath);
  const activeDirectory = useWebStore((state) => state.activeProjectPath);
  const setActiveProjectPath = useWebStore((state) => state.setActiveProjectPath);
  const sessions = useWebStore((state) => state.sessions);
  const setSessions = useWebStore((state) => state.setSessions);
  const setProjectSessionCache = useWebStore((state) => state.setProjectSessionCache);
  const rememberSessionProjects = useWebStore((state) => state.rememberSessionProjects);
  const selectedSessionId = useWebStore((state) => state.selectedSessionId);
  const setSelectedSessionId = useWebStore((state) => state.setSelectedSessionId);
  const messages = useWebStore((state) => state.messages);
  const setMessages = useWebStore((state) => state.setMessages);
  const setOlderMessagesAvailable = useWebStore((state) => state.setOlderMessagesAvailable);
  const modelLimits = useWebStore((state) => state.modelLimits);
  const setModelLimits = useWebStore((state) => state.setModelLimits);
  const selectedModelBySessionId = useWebStore((state) => state.selectedModelBySessionId);
  const setSelectedSessionModel = useWebStore((state) => state.setSelectedSessionModel);
  const promptDraftBySessionId = useWebStore((state) => state.promptDraftBySessionId);
  const setPromptDraft = useWebStore((state) => state.setPromptDraft);
  const clearPromptDraft = useWebStore((state) => state.clearPromptDraft);
  const [promptWithoutSession, setPromptWithoutSession] = useState("");
  const prompt = selectedSessionId ? promptDraftBySessionId[selectedSessionId] || "" : promptWithoutSession;
  const [promptAttachments, setPromptAttachments] = useState<File[]>([]);
  const promptAgentBySessionId = useWebStore((state) => state.promptAgentBySessionId);
  const promptAgent = useWebStore((state) => state.promptAgent);
  const setSessionPromptAgent = useWebStore((state) => state.setSessionPromptAgent);
  const setPromptAgent = useWebStore((state) => state.setPromptAgent);
  const currentPromptAgent = selectedSessionId ? promptAgentBySessionId[selectedSessionId] || promptAgent : promptAgent;
  const changePromptAgent = useCallback((agent: PromptAgent) => {
    if (selectedSessionId) {
      setSessionPromptAgent(selectedSessionId, agent);
      return;
    }
    setPromptAgent(agent);
  }, [selectedSessionId, setPromptAgent, setSessionPromptAgent]);
  const sendShortcut = useWebStore((state) => state.sendShortcut);
  const setSendShortcut = useWebStore((state) => state.setSendShortcut);
  const toastNotificationsEnabled = useWebStore((state) => state.toastNotificationsEnabled);
  const setToastNotificationsEnabled = useWebStore((state) => state.setToastNotificationsEnabled);
  const desktopNotificationsEnabled = useWebStore((state) => state.desktopNotificationsEnabled);
  const setDesktopNotificationsEnabled = useWebStore((state) => state.setDesktopNotificationsEnabled);
  const soundAlertsEnabled = useWebStore((state) => state.soundAlertsEnabled);
  const setSoundAlertsEnabled = useWebStore((state) => state.setSoundAlertsEnabled);
  const soundAlertVolume = useWebStore((state) => state.soundAlertVolume);
  const setSoundAlertVolume = useWebStore((state) => state.setSoundAlertVolume);
  const printMarginMm = useWebStore((state) => state.printMarginMm);
  const setPrintMarginMm = useWebStore((state) => state.setPrintMarginMm);
  const printDebugEnabled = useWebStore((state) => state.printDebugEnabled);
  const setPrintDebugEnabled = useWebStore((state) => state.setPrintDebugEnabled);
  const printFontPreset = useWebStore((state) => state.printFontPreset);
  const setPrintFontPreset = useWebStore((state) => state.setPrintFontPreset);
  const printCustomFontFamily = useWebStore((state) => state.printCustomFontFamily);
  const setPrintCustomFontFamily = useWebStore((state) => state.setPrintCustomFontFamily);
  const printFontSizePt = useWebStore((state) => state.printFontSizePt);
  const setPrintFontSizePt = useWebStore((state) => state.setPrintFontSizePt);
  const pendingTaskSessionIds = useWebStore((state) => state.pendingTaskSessionIds);
  const pendingTaskSessions = useWebStore((state) => state.pendingTaskSessions);
  const addPendingTaskSession = useWebStore((state) => state.addPendingTaskSession);
  const recentIdleSessions = useWebStore((state) => state.recentIdleSessions);
  const clearSessionIdleNotice = useWebStore((state) => state.clearSessionIdleNotice);
  const setDeviceProjects = useWebStore((state) => state.setDeviceProjects);
  const notificationHistory = useWebStore((state) => state.notificationHistory);
  const notificationUnreadCount = useWebStore((state) => state.notificationUnreadCount);
  const addNotificationHistory = useWebStore((state) => state.addNotificationHistory);
  const clearNotificationHistory = useWebStore((state) => state.clearNotificationHistory);
  const markNotificationsRead = useWebStore((state) => state.markNotificationsRead);
  const upsertPendingPermission = useWebStore((state) => state.upsertPendingPermission);
  const removePendingPermission = useWebStore((state) => state.removePendingPermission);
  const upsertPendingQuestion = useWebStore((state) => state.upsertPendingQuestion);
  const removePendingQuestion = useWebStore((state) => state.removePendingQuestion);
  const resetWorkspaceState = useWebStore((state) => state.resetWorkspaceState);
  const [deviceName, setDeviceName] = useState("");
  const [newDeviceId, setNewDeviceId] = useState("");
  const [newDeviceToken, setNewDeviceToken] = useState("");
  const [shareTarget, setShareTarget] = useState<ShareTarget | undefined>();
  const [resourceShares, setResourceShares] = useState<ResourceGrant[]>([]);
  const [shareUser, setShareUser] = useState("");
  const [shareRole, setShareRole] = useState<ResourceGrant["role"]>("viewer");
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState("");
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [devicesRefreshing, setDevicesRefreshing] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageStats, setStorageStats] = useState<StorageStats>(() => emptyStorageStats());
  const [models, setModels] = useState<ModelInfo[]>([]);
  const {
    authMode,
    changingPassword,
    confirmPassword,
    currentPassword,
    newPassword,
    password,
    passwordError,
    registerCode,
    registerConfirmPassword,
    registerEmail,
    registerInviteCode,
    registerPassword,
    registerStep,
    registerUsername,
    registrationSettings,
    resetAuthForms,
    resetPasswordForm,
    resetRegisterForm,
    setAuthMode,
    setConfirmPassword,
    setCurrentPassword,
    setNewPassword,
    setPassword,
    setRegisterCode,
    setRegisterConfirmPassword,
    setRegisterEmail,
    setRegisterInviteCode,
    setRegisterPassword,
    setRegisterUsername,
    setTurnstileToken,
    setUsername,
    submitLogin,
    submitPasswordChange,
    submitRegisterStart,
    submitRegisterVerify,
    username,
  } = useAuthForms({ auth, refreshCurrentUser, setBusyAction, setError, signIn });
  const [approvingPermissionAction, setApprovingPermissionAction] = useState<ApprovingPermissionAction>(null);
  const [answeringQuestionId, setAnsweringQuestionId] = useState("");
  const [eventState, setEventState] = useState<"offline" | "connecting" | "live" | "reconnecting">("offline");
  const [projectListMetrics, setProjectListMetrics] = useState<ProjectListMetrics>({ cardHeight: 0, viewportHeight: 0, visibleCount: 1 });
  const [sessionStatus, setSessionStatusValue] = useState<SessionStatusType>("unknown");
  const [sessionStatusDetail, setSessionStatusDetailValue] = useState<SessionStatusDetail>({ type: "unknown" });
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  const activeDirectoryRef = useRef(activeDirectory);
  const activeOpencodeProjectIdRef = useRef("");
  const selectedSessionIdRef = useRef(selectedSessionId);
  const visibleSessionKeysRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<Session[]>([]);
  const messageViewport = useRef<HTMLDivElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const messagePinnedToBottomRef = useRef(true);
  const suppressNextMessageLengthAutoScrollRef = useRef(false);
  const lastMessageAutoScrollSessionIdRef = useRef("");
  const notifiedPermissionIdsRef = useRef<Set<string>>(new Set());
  const notifiedQuestionIdsRef = useRef<Set<string>>(new Set());
  const loggedPermissionIdsRef = useRef<Set<string>>(new Set());
  const resolvingSessionProjectIdsRef = useRef<Set<string>>(new Set());
  const subAgentMessageListenersRef = useRef<Map<string, Set<SubAgentMessageListener>>>(new Map());
  const contextLimitLogKeyRef = useRef("");
  const modelLimitRefreshKeyRef = useRef("");
  const unsupportedPartLogKeysRef = useRef<Set<string>>(new Set());
  const terminalErrorLogKeyRef = useRef("");
  const sseAuthCheckInFlightRef = useRef(false);
  const idleRefreshTimersRef = useRef<Map<string, number>>(new Map());
  const idleRefreshLastScheduledAtRef = useRef<Map<string, number>>(new Map());
  const {
    notificationPermission,
    notifyPermissionRequested,
    notifyQuestionRequested,
    notifyTaskCompleted,
    playAlertSound,
    requestNotifications,
  } = useNotifications({
    notifiedPermissionIdsRef,
    notifiedQuestionIdsRef,
    resolveNotificationContext,
    resolveSessionTitle,
    scrollMessagesToEnd,
    sessionsRef,
  });

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId);
  const canShareSelectedDevice = Boolean(selectedDevice && currentUser && (currentUser.role === "admin" || !selectedDevice.ownerUserId || selectedDevice.ownerUserId === currentUser.id));
  const sharedDeviceIds = new Set(devices.filter((device) => device.accessRole === "viewer" || device.accessRole === "operator" || (currentUser && currentUser.role !== "admin" && device.ownerUserId && device.ownerUserId !== currentUser.id)).map((device) => device.id));
  const deviceNames = devices.reduce<Record<string, string>>((names, device) => {
    names[device.id] = device.name;
    return names;
  }, {});
  const sharedProjectsForNavbar = projectResources.filter((project) => isSharedAccessRole(project.accessRole));
  const sharedSessionsForNavbar = sessionResources.filter((session) => isSharedAccessRole(session.accessRole));
  const ownedProjectsForNavbar = mySharedProjects;
  const ownedSessionsForNavbar = mySharedSessions;
  const projectResourcesByDirectory = projectResources.reduce<Record<string, ProjectResource>>((resources, project) => {
    if (project.deviceId === selectedDeviceId) resources[project.directory] = project;
    return resources;
  }, {});
  const selectedProjectAccessRole = (activeDirectory && projectResourcesByDirectory[activeDirectory]?.accessRole) || undefined;
  const sessionAccessRoles = sessionResources.reduce<Record<string, ResourceAccessRole>>((roles, session) => {
    if (session.deviceId === selectedDeviceId && session.accessRole) roles[session.id] = session.accessRole;
    return roles;
  }, {});
  const {
    currentSessionPermissions,
    currentSessionQuestions,
    devicePendingPermissions,
    devicePendingQuestions,
    hasPendingInteractionForSession,
    refreshPendingPermissions,
    refreshPendingQuestions,
    rejectQuestion,
    resolvePendingProjectPath,
    resolvePendingSessionProject,
    respondToQuestion,
    sessionProjectIndex,
  } = usePendingInteractions({
    selectedDeviceId,
    activeProjectPath: activeDirectory,
    projectPath: projectPathInput,
    selectedSessionId,
    selectedDeviceIdRef,
    resolvingSessionProjectIdsRef,
    notifiedQuestionIdsRef,
    setAnsweringQuestionId,
    setError,
    setSessionAttention: () => setSessionStatus("attention"),
    normalizeSession,
    normalizePermissionList,
    normalizeQuestionList,
    logPermissionRequested,
    notifyPermissionRequested,
    errorMessage,
  });
  const pendingInteractionCount = devicePendingPermissions.length + devicePendingQuestions.length;
  const projectPendingCounts = pendingCountsByProject(devicePendingPermissions, devicePendingQuestions, sessionProjectIndex);
  const { hasOlderMessages, hasOlderSessions, loadMessages, loadMoreSessions, loadOlderMessages, loadSessions, messagesRefreshing, olderMessagesLoading, olderSessionsLoading, openProject, projectsRefreshing, recentProjects, refreshModelLimits, refreshProjects, sessionsRefreshing } = useProjectSessions({
    activeProjectPath: activeDirectory,
    projectPath: projectPathInput,
    preserveMessagesScrollPosition,
    scrollMessagesToEnd,
    selectedDeviceId,
    selectedSessionId,
    setBusyAction,
    setError,
    setMessagesLoading,
    setSessionStatus,
  });
  const loadMessagesRef = useRef(loadMessages);
  const mergedProjects = mergeProjectResources(recentProjects, projectResources, selectedDeviceId);
  const idleProjectTimes = idleProjectActivityTimes(recentIdleSessions, sessionProjectIndex);
  const visibleProjects = mergedProjects;
  const activeOpencodeProjectId = activeProjectOpencodeID(visibleProjects, activeDirectory);
  const mergedSessions = mergeSessionResources(sessions, sessionResources, selectedDeviceId, activeOpencodeProjectId);
  const visibleSessions = mergedSessions;
  const recentIdleSessionIds = new Set(Object.keys(recentIdleSessions));
  const recentIdleProjectPaths = idleProjectPaths(recentIdleSessions, sessionProjectIndex, visibleSessions);
  const selectedSession = visibleSessions.find((session) => session.id === selectedSessionId);
  const selectedSessionTodos = useWebStore((state) => state.todosBySessionKey[`${selectedDeviceId}:${selectedSessionId}`] || EMPTY_TODOS);
  const selectedSessionAccessRole = effectiveAccessRole(sessionAccessRoles[selectedSessionId], selectedProjectAccessRole, selectedDevice?.accessRole);
  const selectedSessionViewOnly = isViewOnly(selectedSessionAccessRole);
  const activeProjectOperateRole = effectiveAccessRole(undefined, selectedProjectAccessRole, selectedDevice?.accessRole);
  const canCreateSession = Boolean(selectedDeviceId && activeDirectory && canOperate(activeProjectOperateRole));
  const selectedPromptModel = selectedModelBySessionId[selectedSessionId] || sessionPromptModel(selectedSession);
  const selectedModelKey = selectedPromptModel ? modelKey(selectedPromptModel) : "";
  const selectedSessionForContext = selectedSession && selectedPromptModel
    ? { ...selectedSession, model: { ...selectedSession.model, providerID: selectedPromptModel.providerID, id: selectedPromptModel.modelID } }
    : selectedSession;
  const modelOptions = mergeModels(models, modelLimits);
  const mobileTitle = mobilePaneTitle(mobilePane, selectedDevice, activeDirectory, selectedSession);
  const mobileBackVisible = isMobileConsole && mobilePane !== initialMobilePane(devices.length);

  useEffect(() => {
    if (!selectedDeviceId || idleProjectTimes.size === 0 || recentProjects.length === 0) return;
    const result = promoteIdleProjects(recentProjects, idleProjectTimes, projectListMetrics);
    if (result.moves.length === 0) return;
    setDeviceProjects(selectedDeviceId, result.projects);
    for (const move of result.moves) {
      void logFrontend("info", "frontend idle project promoted", move);
    }
  }, [idleProjectTimes, projectListMetrics, recentProjects, selectedDeviceId, setDeviceProjects]);

  useEffect(() => {
    if (!isMobileConsole) return;
    setMobilePane((current) => {
      if (current === "devices" && devices.length === 1) return "projects";
      if (current !== "devices" && devices.length !== 1 && !selectedDeviceId) return "devices";
      return current;
    });
  }, [devices.length, isMobileConsole, selectedDeviceId]);
  const selectedContextUsage = contextUsage(selectedSessionForContext, messages, modelLimits);
  const selectedSessionTerminalError = sessionHasTerminalError(messages) && sessionStatus !== "busy" && sessionStatus !== "retry";
  useEffect(() => {
    if (!selectedSessionTerminalError || !selectedSessionId) return;
    const summary = sessionTerminalErrorSummary(messages);
    const logKey = `${selectedDeviceId}:${selectedSessionId}:${summary.messageID}:${summary.lastStepReason}`;
    if (terminalErrorLogKeyRef.current === logKey) return;
    terminalErrorLogKeyRef.current = logKey;
    void logFrontend("warn", "frontend session terminal error detected", {
      deviceID: selectedDeviceId,
      finish: summary.finish,
      lastPartType: summary.lastPartType,
      lastStepReason: summary.lastStepReason,
      messageID: summary.messageID,
      projectPath: selectedSession?.directory || activeDirectory || projectPathInput.trim(),
      sessionID: selectedSessionId,
      sessionStatus,
    });
  }, [activeDirectory, messages, projectPathInput, selectedDeviceId, selectedSession?.directory, selectedSessionId, selectedSessionTerminalError, sessionStatus]);
  const sessionMergeDebug = {
    selectedDeviceID: selectedDeviceId,
    activeDirectory,
    activeOpencodeProjectId,
    rawSessionIDs: compactIDs(sessions.map((session) => session.id)),
    rawSessionFirstIDs: compactIDs(sessions.slice(0, 5).map((session) => session.id)),
    rawSessionLastIDs: compactIDs(sessions.slice(-5).map((session) => session.id)),
    resourceOnlySessionAccessRoles: accessRoleCounts(resourceOnlySessions(visibleSessions, sessions, sessionResources)),
    resourceOnlySessionIDs: compactIDs(resourceOnlySessions(visibleSessions, sessions, sessionResources).map((session) => session.id)),
    resourceSessionIDs: compactIDs(sessionResources.filter((session) => session.deviceId === selectedDeviceId).map((session) => session.id)),
    visibleSessionIDs: compactIDs(visibleSessions.map((session) => session.id)),
    visibleSessionFirstIDs: compactIDs(visibleSessions.slice(0, 5).map((session) => session.id)),
    visibleSessionLastIDs: compactIDs(visibleSessions.slice(-5).map((session) => session.id)),
    rawSessionCount: sessions.length,
    resourceSessionCount: sessionResources.filter((session) => session.deviceId === selectedDeviceId).length,
    visibleSessionCount: visibleSessions.length,
    sessionAccessRoleIDs: Object.keys(sessionAccessRoles),
  };
  const sessionMergeDebugKey = JSON.stringify(sessionMergeDebug);
  const { applyOpencodeEvent } = useOpencodeEvents({
    activeOpencodeProjectIdRef,
    activeProjectPathRef: activeDirectoryRef,
    notifiedPermissionIdsRef,
    notifiedQuestionIdsRef,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    visibleSessionKeysRef,
    hasPendingInteractionForSession,
    logPermissionRequested,
    notifyPermissionRequested,
    notifyQuestionRequested,
    removePendingPermission,
    removePendingQuestion,
    rememberSessionProjects,
    resolvePendingProjectPath,
    resolvePendingSessionProject,
    setMessages,
    setSessionStatus,
    setSessionStatusDetail,
    setSessions,
    scrollMessagesToEnd,
    scrollMessagesToEndIfNearBottom,
    stringPartValue,
    upsertMessageInfo,
    upsertMessagePart,
    upsertPendingPermission,
    upsertPendingQuestion,
    upsertSession,
    removeMessagePart,
  });

  const registerSubAgentMessageListener = useCallback<RegisterSubAgentMessageListener>((deviceId, sessionId, listener) => {
    const key = subAgentMessageListenerKey(deviceId, sessionId);
    if (!key) return () => undefined;
    const listeners = subAgentMessageListenersRef.current.get(key) || new Set<SubAgentMessageListener>();
    listeners.add(listener);
    subAgentMessageListenersRef.current.set(key, listeners);
    return () => {
      const current = subAgentMessageListenersRef.current.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) subAgentMessageListenersRef.current.delete(key);
    };
  }, []);

  function setSessionStatus(status: SessionStatusType) {
    setSessionStatusValue(status);
    setSessionStatusDetailValue((current) => current.type === status ? current : { type: status });
  }

  function setSessionStatusDetail(status: SessionStatusDetail) {
    setSessionStatusValue(status.type);
    setSessionStatusDetailValue(status);
  }

  const handleProjectListMetricsChange = useCallback((metrics: ProjectListMetrics) => {
    setProjectListMetrics((current) => current.cardHeight === metrics.cardHeight && current.viewportHeight === metrics.viewportHeight && current.visibleCount === metrics.visibleCount ? current : metrics);
  }, []);

  const handleVisibleSessionKeysChange = useCallback((keys: string[]) => {
    visibleSessionKeysRef.current = new Set(keys);
  }, []);

  function scheduleIdleMessageRefresh(event: OpencodeEvent) {
    if (!isIdleRefreshEvent(event)) return;
    const sessionID = event.sessionID || "";
    const deviceID = selectedDeviceIdRef.current;
    if (!deviceID || !sessionID || sessionID !== selectedSessionIdRef.current) return;
    const key = `${deviceID}:${sessionID}`;
    const now = Date.now();
    const lastScheduledAt = idleRefreshLastScheduledAtRef.current.get(key) || 0;
    if (idleRefreshTimersRef.current.has(key) || (lastScheduledAt > 0 && now - lastScheduledAt < 3000)) {
      void logFrontend("info", "frontend session idle refresh messages skipped", {
        deviceID,
        reason: idleRefreshTimersRef.current.has(key) ? "pending" : "debounced",
        sessionID,
        type: event.type,
      });
      return;
    }
    idleRefreshLastScheduledAtRef.current.set(key, now);
    void logFrontend("info", "frontend session idle refresh messages scheduled", { deviceID, sessionID, type: event.type });
    const timeoutID = window.setTimeout(() => {
      idleRefreshTimersRef.current.delete(key);
      if (selectedDeviceIdRef.current !== deviceID || selectedSessionIdRef.current !== sessionID) return;
      const session = sessionsRef.current.find((item) => item.id === sessionID);
      const requestDirectory = session?.directory || activeDirectoryRef.current || useWebStore.getState().projectPath.trim();
      void logFrontend("info", "frontend session idle refresh messages requested", { deviceID, requestDirectory, sessionID, type: event.type });
      void loadMessagesRef.current(sessionID, { deviceId: deviceID, requestDirectory, silent: true, force: true, scrollToEnd: false });
    }, 500);
    idleRefreshTimersRef.current.set(key, timeoutID);
  }

  useEffect(() => {
    selectedDeviceIdRef.current = selectedDeviceId;
    activeDirectoryRef.current = activeDirectory;
    activeOpencodeProjectIdRef.current = activeOpencodeProjectId;
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedDeviceId, activeDirectory, activeOpencodeProjectId, selectedSessionId]);

  useEffect(() => {
    loadMessagesRef.current = loadMessages;
  }, [loadMessages]);

  useEffect(() => {
    visibleSessionKeysRef.current = new Set();
  }, [selectedDeviceId, activeOpencodeProjectId]);

  useEffect(() => {
    if (settingsModalOpen) void refreshStorageStats();
  }, [settingsModalOpen]);

  useEffect(() => {
    return () => {
      if (scrollFrameRef.current !== null) window.cancelAnimationFrame(scrollFrameRef.current);
      for (const timeoutID of idleRefreshTimersRef.current.values()) window.clearTimeout(timeoutID);
      idleRefreshTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const handleError = (event: ErrorEvent) => {
      void logFrontend("error", event.message || "frontend error", {
        source: event.filename,
        line: event.lineno,
        column: event.colno,
        stack: event.error instanceof Error ? event.error.stack : undefined,
      });
    };
    const handleRejection = (event: PromiseRejectionEvent) => {
      void logFrontend("error", "frontend unhandled rejection", {
        reason: errorMessage(event.reason),
      });
    };
    window.addEventListener("error", handleError);
    window.addEventListener("unhandledrejection", handleRejection);
    return () => {
      window.removeEventListener("error", handleError);
      window.removeEventListener("unhandledrejection", handleRejection);
    };
  }, []);

  useEffect(() => {
    const handleUnauthorized = () => {
      resetWorkspaceState();
      resetAuthForms();
      setDevices([]);
      setProjectResources([]);
      setSessionResources([]);
      setMySharedProjects([]);
      setMySharedSessions([]);
      setResourceShares([]);
      setPasswordModalOpen(false);
      setSettingsModalOpen(false);
      setDeviceModalOpen(false);
      setShareModalOpen(false);
      setShareTarget(undefined);
      setShareUser("");
      setShareRole("viewer");
      setShareError("");
      setNewDeviceId("");
      setNewDeviceToken("");
      setError("");
      setBusyAction(null);
      setMessagesLoading(false);
      setSessionStatus("unknown");
      setSessionStatusDetailValue({ type: "unknown" });
      setEventState("offline");
      resetPasswordForm();
    };
    window.addEventListener(unauthorizedEventName, handleUnauthorized);
    return () => window.removeEventListener(unauthorizedEventName, handleUnauthorized);
  }, [resetAuthForms, resetPasswordForm, resetWorkspaceState]);

  useEffect(() => {
    if (auth !== "authenticated") return;
    void refreshDevices().catch((err) => setError(errorMessage(err)));
  }, [auth]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    let cancelled = false;
    void (async () => {
      await refreshProjects(selectedDeviceId);
      if (!cancelled) await refreshProjectResources();
      if (!cancelled) await refreshSessionResources();
      if (!cancelled) await refreshMyShares();
    })();
    return () => {
      cancelled = true;
    };
  }, [auth, selectedDeviceId]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || sessions.length === 0) return;
    void refreshSessionResources();
  }, [auth, selectedDeviceId, sessions.length]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    void logFrontend("info", "frontend visible sessions merged", sessionMergeDebug);
  }, [auth, selectedDeviceId, sessionMergeDebugKey]);

  useEffect(() => {
    if (messages.length === 0) return;
    if (suppressNextMessageLengthAutoScrollRef.current) {
      suppressNextMessageLengthAutoScrollRef.current = false;
      return;
    }
    if (lastMessageAutoScrollSessionIdRef.current !== selectedSessionId) {
      lastMessageAutoScrollSessionIdRef.current = selectedSessionId;
      scrollMessagesToEnd();
      return;
    }
    scrollMessagesToEndIfNearBottom();
  }, [messages.length, selectedSessionId]);

  useLayoutEffect(() => {
    if (messages.length === 0 || !messagePinnedToBottomRef.current) return;
    scrollMessagesToEndNow();
  }, [messages, selectedSessionId]);

  useLayoutEffect(() => {
    const viewport = messageViewport.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (messagePinnedToBottomRef.current) scrollMessagesToEndNow();
    });
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    return () => observer.disconnect();
  }, [messages.length, selectedSessionId]);

  useEffect(() => {
    if (!selectedSessionId || messages.length === 0) return;
    for (const message of messages) {
      for (const [partIndex, part] of safeParts(message).entries()) {
        if (!shouldLogUnsupportedPart(part)) continue;
        const type = stringPartValue(part.type) || "unknown";
        const messageID = message.info.id;
        const partID = stringPartValue(part.id) || `part_${partIndex}`;
        const logKey = `${selectedSessionId}:${messageID}:${partID}:${type}`;
        if (unsupportedPartLogKeysRef.current.has(logKey)) continue;
        unsupportedPartLogKeysRef.current.add(logKey);
        void logFrontend("warn", "unsupported message part", {
          sessionID: selectedSessionId,
          messageID,
          partID,
          type,
          keys: Object.keys(part),
          preview: truncateText(formatJSON(redactMessagePart(part)), 3000),
        });
      }
    }
  }, [messages, selectedSessionId]);

  useEffect(() => {
    if (!selectedSession?.model?.providerID || !selectedSession.model.id) return;
    const modelKey = `${selectedSession.model.providerID}/${selectedSession.model.id}`;
    const hasLimit = Boolean(modelLimits[modelKey]?.context);
    const logKey = `${selectedSession.id}:${modelKey}:${hasLimit ? "hit" : "missing"}`;
    if (contextLimitLogKeyRef.current === logKey) return;
    contextLimitLogKeyRef.current = logKey;
    void logFrontend(hasLimit ? "info" : "warn", hasLimit ? "context model limit resolved" : "context model limit missing", {
      sessionID: selectedSession.id,
      modelKey,
        projectPath: activeDirectory,
      loadedModelLimitCount: Object.keys(modelLimits).length,
      contextLimit: modelLimits[modelKey]?.context,
    });
  }, [activeDirectory, modelLimits, selectedSession]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !activeDirectory) return;
    if (!selectedSession?.model?.providerID || !selectedSession.model.id) return;
    const modelKey = `${selectedSession.model.providerID}/${selectedSession.model.id}`;
    if (modelLimits[modelKey]?.context) return;

    const refreshKey = `${selectedDeviceId}:${activeDirectory}:${modelKey}`;
    if (modelLimitRefreshKeyRef.current === refreshKey) return;
    modelLimitRefreshKeyRef.current = refreshKey;
    void refreshModelLimits(activeDirectory);
  }, [activeDirectory, auth, modelLimits, selectedDeviceId, selectedSession]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !activeDirectory) {
      setModels((current) => current.length > 0 ? [] : current);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const data = await opencode<ModelInfo[]>(selectedDeviceId, {
          method: "GET",
          path: "/cm/models",
          projectPath: activeDirectory,
        });
        if (!cancelled) setModels(normalizeModels(data));
      } catch (err) {
        if (!cancelled) {
          setModels((current) => current.length > 0 ? [] : current);
          void logFrontend("warn", "models refresh failed", { deviceID: selectedDeviceId, projectPath: activeDirectory, error: errorMessage(err) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeDirectory, auth, selectedDeviceId]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key !== "j" && key !== "k") return;
      event.preventDefault();
      const nextAgent: PromptAgent = key === "j" ? "plan" : "build";
      changePromptAgent(nextAgent);
      void logFrontend("info", "prompt agent switched by shortcut", { agent: nextAgent });
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [changePromptAgent]);

  useEffect(() => {
    if (auth !== "authenticated") return;
    const handlePromptFocusKey = (event: KeyboardEvent) => {
      if (!shouldFocusPromptFromKey(event)) return;
      const input = promptInputRef.current;
      if (!input) return;
      event.preventDefault();
      input.focus();
      if (selectedSessionIdRef.current) {
        const current = useWebStore.getState().promptDraftBySessionId[selectedSessionIdRef.current] || "";
        setPromptDraft(selectedSessionIdRef.current, `${current}${event.key}`);
      } else {
        setPromptWithoutSession((current) => `${current}${event.key}`);
      }
    };
    window.addEventListener("keydown", handlePromptFocusKey);
    return () => window.removeEventListener("keydown", handlePromptFocusKey);
  }, [auth, setPromptDraft]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) {
      setEventState("offline");
      return;
    }
    setEventState("connecting");
    let cancelled = false;
    let source: EventSource | undefined;
    let socket: WebSocket | undefined;
    let fallbackStarted = false;
    let lastEventAt = Date.now();
    const touchEventStream = () => {
      lastEventAt = Date.now();
    };
    const refreshRealtimeState = (reason: string) => {
      void refreshSelectedSessionStatus(reason);
      void refreshPendingPermissions();
    };
    const handleOpencodeEventData = async (data: string) => {
      if (!data) return;
      touchEventStream();
      const opencodeEvent = await parseOpencodeEvent(data).catch((err) => {
        void logFrontend("warn", "opencode event decode failed", { message: errorMessage(err) });
        return null;
      });
      if (!opencodeEvent) return;
      if (opencodeEvent.type === "agent_offline" || opencodeEvent.type === "event_subscribe_failed") {
        setEventState("reconnecting");
        void logFrontend("warn", "opencode events agent offline", { deviceId: selectedDeviceIdRef.current, event: opencodeEvent.type });
        return;
      }
      setEventState("live");
      if (opencodeEvent.type === "resource_grants_changed") {
        void logFrontend("info", "resource grants changed from realtime", { deviceId: selectedDeviceIdRef.current });
        void refreshDevices({ silent: true });
        void refreshProjectResources();
        void refreshSessionResources();
        void refreshMyShares();
        return;
      }
      applyOpencodeEvent(opencodeEvent);
      scheduleIdleMessageRefresh(opencodeEvent);
      dispatchSubAgentMessageEvent(subAgentMessageListenersRef.current, selectedDeviceIdRef.current, opencodeEvent);
      if (opencodeEvent.completed) {
        const sessionID = opencodeEvent.sessionID || "";
        const store = useWebStore.getState();
        const pendingTask = sessionID ? store.pendingTaskSessions[sessionID] : undefined;
        const isPendingTaskSession = Boolean(sessionID && (pendingTask || store.pendingTaskSessionIds.includes(sessionID)));
        const isSelectedSession = Boolean(sessionID && sessionID === selectedSessionIdRef.current);
        void logFrontend("info", "task completion event observed", {
          activeProjectPath: activeDirectoryRef.current,
          eventProjectPath: opencodeEvent.projectPath || "",
          eventType: opencodeEvent.type,
          isPendingTaskSession,
          isSelectedSession,
          pendingTaskProjectPath: pendingTask?.projectPath || "",
          pendingTaskTitle: pendingTask?.title || "",
          selectedSessionID: selectedSessionIdRef.current,
          sessionID,
        });
        if (!sessionID) {
          void logFrontend("warn", "task realtime notification skipped", { eventType: opencodeEvent.type, reason: "missing_session_id" });
        } else if (!isSelectedSession) {
          void logFrontend("info", "task realtime notification skipped", {
            eventType: opencodeEvent.type,
            isPendingTaskSession,
            pendingTaskProjectPath: pendingTask?.projectPath || "",
            pendingTaskTitle: pendingTask?.title || "",
            reason: "not_selected_session",
            selectedSessionID: selectedSessionIdRef.current,
            sessionID,
          });
        } else if (!isPendingTaskSession) {
          void logFrontend("info", "task realtime notification skipped", {
            eventType: opencodeEvent.type,
            reason: "not_pending_task",
            selectedSessionID: selectedSessionIdRef.current,
            sessionID,
          });
        }
      }
      if (opencodeEvent.completed) {
        const sessionID = opencodeEvent.sessionID || "";
        const store = useWebStore.getState();
        const pendingTask = sessionID ? store.pendingTaskSessions[sessionID] : undefined;
        const isPendingTaskSession = Boolean(sessionID && (pendingTask || store.pendingTaskSessionIds.includes(sessionID)));
        if (!isPendingTaskSession) return;
        void logFrontend("info", "task completed from realtime", {
          activeProjectPath: activeDirectoryRef.current,
          pendingTaskProjectPath: pendingTask?.projectPath || "",
          pendingTaskTitle: pendingTask?.title || "",
          selectedSessionID: selectedSessionIdRef.current,
          sessionID,
          type: opencodeEvent.type,
        });
        notifyTaskCompleted(sessionID);
        if (sessionID === selectedSessionIdRef.current) scrollMessagesToEndIfNearBottom();
      }
    };
    const startSSE = () => {
      if (cancelled || source) return;
      source = new EventSource(opencodeEventsURL(selectedDeviceId), { withCredentials: true });
      source.onopen = () => {
        touchEventStream();
        setEventState("live");
        refreshRealtimeState("event-open");
      };
      source.onerror = () => {
        setEventState("reconnecting");
        if (sseAuthCheckInFlightRef.current) return;
        sseAuthCheckInFlightRef.current = true;
        void me()
          .catch(() => undefined)
          .finally(() => {
            if (!cancelled) sseAuthCheckInFlightRef.current = false;
          });
      };
      source.addEventListener("opencode", (event) => void handleOpencodeEventData(event.data));
      source.addEventListener("keepalive", touchEventStream);
    };
    const startSSEFallback = () => {
      if (fallbackStarted || cancelled) return;
      fallbackStarted = true;
      void logFrontend("warn", "opencode events websocket fallback to sse", { deviceId: selectedDeviceIdRef.current });
      startSSE();
    };
    if (import.meta.env.MODE !== "test" && typeof WebSocket !== "undefined" && typeof DecompressionStream !== "undefined") {
      socket = new WebSocket(opencodeEventsWSURL(selectedDeviceId));
      socket.binaryType = "arraybuffer";
      socket.onopen = () => {
        touchEventStream();
        setEventState("live");
        refreshRealtimeState("event-open");
      };
      socket.onmessage = (event) => {
        touchEventStream();
        void decodeOpencodeWSMessage(event.data)
          .then(handleOpencodeEventData)
          .catch((err) => {
            void logFrontend("warn", "opencode websocket event decode failed", { message: errorMessage(err) });
            startSSEFallback();
          });
      };
      socket.onerror = () => {
        setEventState("reconnecting");
        startSSEFallback();
      };
      socket.onclose = () => {
        if (!cancelled) {
          setEventState("reconnecting");
          startSSEFallback();
        }
      };
    } else {
      startSSE();
    }
    const staleTimer = window.setInterval(() => {
      if (cancelled || Date.now() - lastEventAt < 60_000) return;
      touchEventStream();
      setEventState("reconnecting");
      void logFrontend("warn", "opencode events heartbeat timeout", { deviceId: selectedDeviceIdRef.current });
      if (socket) {
        socket.close();
        socket = undefined;
        startSSEFallback();
        return;
      }
      if (source) {
        source.close();
        source = undefined;
      }
      startSSE();
    }, 10_000);
    return () => {
      cancelled = true;
      sseAuthCheckInFlightRef.current = false;
      window.clearInterval(staleTimer);
      socket?.close();
      source?.close();
      setEventState("offline");
    };
  }, [auth, selectedDeviceId]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !selectedSessionId) return;
    void refreshSelectedSessionStatus("selected-session");
  }, [auth, selectedDeviceId, selectedSessionId]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || pendingTaskSessionIds.length === 0) return;
    let cancelled = false;
    const checkStatus = async () => {
      if (!cancelled) await refreshPendingSessionStatuses("interval");
    };
    const interval = window.setInterval(checkStatus, 10000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [auth, selectedDeviceId, selectedSessionId, activeDirectory, pendingTaskSessionIds]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    void refreshPendingPermissions();
    void refreshPendingQuestions();
  }, [auth, selectedDeviceId]);

  async function refreshDevices(options: { silent?: boolean } = {}) {
    const cachedDevices = useWebStore.getState().devices;
    void logFrontend("info", "frontend devices cache checked", {
      cacheCount: cachedDevices.length,
      cacheHit: cachedDevices.length > 0,
      selectedDeviceID: selectedDeviceId,
    });
    if (!options.silent && cachedDevices.length === 0) setBusyAction("refreshDevices");
    setDevicesRefreshing(true);
    try {
      const data = await listDevices();
      const nextDevices = Array.isArray(data.devices) ? data.devices : [];
      const nextSelectedDeviceId = nextDevices.some((device) => device.id === selectedDeviceId) ? selectedDeviceId : nextDevices[0]?.id || "";
      setDevices(nextDevices);
      setSelectedDeviceId(nextSelectedDeviceId);
      void logFrontend("info", "frontend devices loaded", {
        count: nextDevices.length,
        deviceIDs: nextDevices.map((device) => device.id),
        selectedDeviceID: nextSelectedDeviceId,
      });
      if (selectedDeviceId && nextSelectedDeviceId !== selectedDeviceId) {
        clearDeviceWorkspaceState();
      }
    } catch (err) {
      void logFrontend("warn", "frontend devices refresh failed", {
        cacheCount: useWebStore.getState().devices.length,
        error: errorMessage(err),
        selectedDeviceID: selectedDeviceId,
      });
      throw err;
    } finally {
      setDevicesRefreshing(false);
      if (!options.silent && cachedDevices.length === 0) setBusyAction(null);
    }
  }

  async function refreshSessionResources() {
    try {
      const data = await listResourceSessions();
      setSessionResources(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
      void logFrontend("warn", "session resources refresh failed", { error: errorMessage(err) });
      setSessionResources([]);
    }
  }

  async function refreshProjectResources() {
    try {
      const data = await listResourceProjects();
      setProjectResources(Array.isArray(data.projects) ? data.projects : []);
    } catch (err) {
      void logFrontend("warn", "project resources refresh failed", { error: errorMessage(err) });
      setProjectResources([]);
    }
  }

  async function refreshMyShares() {
    try {
      const data = await listMyShares();
      setMySharedProjects(Array.isArray(data.projects) ? data.projects : []);
      setMySharedSessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
      void logFrontend("warn", "my shares refresh failed", { error: errorMessage(err) });
      setMySharedProjects([]);
      setMySharedSessions([]);
    }
  }

  async function refreshProjectsAndResources() {
    await refreshProjects();
    await refreshProjectResources();
  }

  function clearDeviceWorkspaceState() {
    setProjectPath("");
    setActiveProjectPath("");
    setSessions([]);
    setSelectedSessionId("");
    setMessages([]);
    setModelLimits({});
    setSessionStatus("unknown");
    setSessionStatusDetailValue({ type: "unknown" });
  }

  function selectDevice(deviceId: string) {
    if (deviceId !== selectedDeviceId) {
      clearDeviceWorkspaceState();
    }
    setSelectedDeviceId(deviceId);
    if (isMobileConsole) setMobilePane("projects");
  }

  function goBackMobilePane() {
    setMobilePane((current) => {
      if (current === "messages") return "sessions";
      if (current === "sessions") return "projects";
      if (current === "projects" && devices.length !== 1) return "devices";
      return current;
    });
  }

  function scrollMessagesToEnd() {
    messagePinnedToBottomRef.current = true;
    if (scrollFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }

    const startedAt = performance.now();
    const timeoutMs = 5000;
    let stableFrames = 0;
    let lastScrollHeight = -1;

    const tick = () => {
      const viewport = messageViewport.current;
      if (!viewport) {
        if (performance.now() - startedAt < timeoutMs) {
          scrollFrameRef.current = window.requestAnimationFrame(tick);
          return;
        }
        void logFrontend("warn", "message auto-scroll timed out", { reason: "missing viewport" });
        scrollFrameRef.current = null;
        return;
      }

      scrollMessagesToEndNow(viewport);

      const isHeightStable = viewport.scrollHeight === lastScrollHeight;
      const isAtBottom = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;
      stableFrames = isHeightStable && isAtBottom ? stableFrames + 1 : 0;
      lastScrollHeight = viewport.scrollHeight;

      if (stableFrames >= 2) {
        scrollFrameRef.current = null;
        return;
      }

      if (performance.now() - startedAt >= timeoutMs) {
        void logFrontend("warn", "message auto-scroll timed out", {
          reason: "unstable layout",
          scrollTop: viewport.scrollTop,
          clientHeight: viewport.clientHeight,
          scrollHeight: viewport.scrollHeight,
        });
        scrollFrameRef.current = null;
        return;
      }

      scrollFrameRef.current = window.requestAnimationFrame(tick);
    };

    scrollFrameRef.current = window.requestAnimationFrame(tick);
  }

  function scrollMessagesToEndNow(targetViewport = messageViewport.current) {
    if (!targetViewport) return;
    targetViewport.scrollTop = targetViewport.scrollHeight;
  }

  function isMessagesNearBottom(threshold = 120) {
    const viewport = messageViewport.current;
    if (!viewport) return true;
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= threshold;
  }

  function scrollMessagesToEndIfNearBottom() {
    if (isMessagesNearBottom()) {
      messagePinnedToBottomRef.current = true;
      scrollMessagesToEnd();
    }
  }

  function preserveMessagesScrollPosition() {
    const viewport = messageViewport.current;
    if (!viewport) return;
    messagePinnedToBottomRef.current = false;
    suppressNextMessageLengthAutoScrollRef.current = true;
    if (scrollFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }

    const previousScrollHeight = viewport.scrollHeight;
    const previousScrollTop = viewport.scrollTop;

    scrollFrameRef.current = window.requestAnimationFrame(() => {
      const nextViewport = messageViewport.current;
      if (!nextViewport) {
        scrollFrameRef.current = null;
        return;
      }
      nextViewport.scrollTop = nextViewport.scrollHeight - previousScrollHeight + previousScrollTop;
      scrollFrameRef.current = null;
    });
  }

  function logPermissionRequested(permission: PendingPermission) {
    if (loggedPermissionIdsRef.current.has(permission.id)) return;
    loggedPermissionIdsRef.current.add(permission.id);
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

  function statusRequestDirectory() {
    return selectedSession?.directory || activeDirectoryRef.current || projectPathInput.trim();
  }

  function statusRefreshGroups(sessionIDs: string[], fallbackProjectPath: string) {
    const groups = new Map<string, string[]>();
    for (const sessionID of sessionIDs) {
      const projectPath = pendingTaskSessions[sessionID]?.projectPath || (sessionID === selectedSessionIdRef.current ? fallbackProjectPath : fallbackProjectPath);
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

  async function abortSelectedSession() {
    if (!selectedDeviceId || !selectedSessionId || selectedSessionViewOnly || busyAction === "abortSession") return;
    setBusyAction("abortSession");
    setError("");
    try {
      await opencode(selectedDeviceId, {
        method: "POST",
        path: `/session/${selectedSessionId}/abort`,
        projectPath: statusRequestDirectory(),
      });
      await refreshSelectedSessionStatus("abort");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function restartCurrentServe() {
    const requestDirectory = activeDirectory || projectPathInput.trim();
    if (!selectedDeviceId || !requestDirectory || busyAction === "restartServe") return;
    setBusyAction("restartServe");
    setError("");
    try {
      await opencode(selectedDeviceId, {
        method: "POST",
        path: "/cm/restart",
        projectPath: requestDirectory,
      });
      addNotificationHistory({ title: "opencode serve restarted", message: projectName(requestDirectory), color: "green" });
      notifications.show({ title: "opencode serve restarted", message: projectName(requestDirectory), color: "green" });
      await Promise.all([
        refreshProjectsAndResources(),
        loadSessions(requestDirectory, { force: true }),
        refreshModelLimits(requestDirectory),
      ]);
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "opencode serve restart failed", { deviceID: selectedDeviceId, requestDirectory, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  function canPrintMessage(message: MessageBundle) {
    return Boolean(printableMessageMarkdown(message));
  }

  function printMessage(message: MessageBundle, contentHTML: string) {
    if (!printableMessageMarkdown(message) || !contentHTML.trim()) {
      setError("No markdown text found in this message.");
      return;
    }

    const printWindow = window.open("", "_blank", "width=900,height=720");
    if (!printWindow) {
      setError("Unable to open print window. Check popup blocking settings.");
      return;
    }

    const printProjectPath = selectedSession?.directory || activeDirectory || projectPathInput.trim();
    const printProjectName = (printProjectPath && projectResourcesByDirectory[printProjectPath]?.title?.trim()) || (printProjectPath ? projectName(printProjectPath) : "Project");
    const printSessionName = selectedSession?.title?.trim() || resolveSessionTitle(selectedSessionId);
    const printHeaderHTML = printDocumentHeaderHTML({
      printedAt: formatPrintDateTime(new Date()),
      projectName: printProjectName,
      sessionName: printSessionName,
    });

    printWindow.document.write(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Print message</title>
  <style>${messagePrintCSS({
    marginMm: printMarginMm,
    debugEnabled: printDebugEnabled,
    fontPreset: printFontPreset,
    customFontFamily: printCustomFontFamily,
    fontSizePt: printFontSizePt,
  })}</style>
</head>
<body>${printHeaderHTML}<main class="markdown-content print-markdown-content">${contentHTML}</main></body>
</html>`);
    printWindow.document.close();
    printWindow.focus();
    const closePrintWindow = () => {
      if (!printWindow.closed) printWindow.close();
    };
    printWindow.onafterprint = closePrintWindow;
    window.setTimeout(() => {
      printWindow.print();
      window.setTimeout(closePrintWindow, 500);
    }, 100);
  }

  async function refreshStorageStats() {
    const [estimate, messageCache] = await Promise.all([
      navigator.storage?.estimate?.().catch(() => undefined) || Promise.resolve(undefined),
      getSessionMessageCacheStats(),
    ]);
    setStorageStats({
      indexedDbAvailable: canUseIndexedDB() && messageCache.available,
      usageBytes: estimate?.usage || 0,
      quotaBytes: estimate?.quota || 0,
      messageCacheSessions: messageCache.sessionCount,
      messageCacheMessages: messageCache.messageCount,
      messageCacheUpdatedAt: messageCache.updatedAt,
    });
  }

  async function clearMessageCache() {
    setStorageBusy(true);
    try {
      await clearCachedSessionMessages();
      useWebStore.setState({ messagesBySessionKey: {}, messageNextCursorBySessionKey: {} });
      await refreshStorageStats();
      addNotificationHistory({ title: "Message cache cleared", message: "IndexedDB session message cache was cleared.", color: "blue" });
      notifications.show({ title: "Message cache cleared", message: "IndexedDB session message cache was cleared.", color: "blue" });
    } finally {
      setStorageBusy(false);
    }
  }

  async function submitLogout() {
    setError("");
    try {
      await signOut();
    } catch (err) {
      void logFrontend("warn", "logout request failed", { error: errorMessage(err) });
      clearLocalAuth();
    } finally {
      resetWorkspaceState();
      resetAuthForms();
      setDevices([]);
      setProjectResources([]);
      setSessionResources([]);
      setMySharedProjects([]);
      setMySharedSessions([]);
      setNewDeviceId("");
      setNewDeviceToken("");
      setSessionStatus("unknown");
      setSessionStatusDetailValue({ type: "unknown" });
      setEventState("offline");
      resetPasswordForm();
      addNotificationHistory({ title: "Signed out", message: "Local session state was cleared.", color: "blue" });
      notifications.show({ title: "Signed out", message: "Local session state was cleared.", color: "blue" });
    }
  }

  async function submitDevice(event: FormEvent) {
    event.preventDefault();
    setBusyAction("registerDevice");
    setError("");
    try {
      const data = await registerDevice(deviceName);
      setNewDeviceId(data.device.id);
      setNewDeviceToken(data.token);
      setDeviceName("");
      await refreshDevices({ silent: true });
      setSelectedDeviceId(data.device.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function openDeviceShare() {
    if (!selectedDevice || !canShareSelectedDevice) return;
    await openResourceShare({
      resourceType: "device",
      resourceId: selectedDevice.id,
      name: selectedDevice.name,
      description: `Device ID: ${selectedDevice.id}`,
    });
  }

  async function openSessionShare(session: Session) {
    const accessRole = sessionAccessRoles[session.id];
    if (!canShare(accessRole)) return;
    await openResourceShare({
      resourceType: "session",
      resourceId: session.id,
      name: session.title || "Untitled session",
      description: session.directory || activeDirectory || `Session ID: ${session.id}`,
    });
  }

  async function openSessionResourceShare(session: SessionResource) {
    if (!canShare(session.accessRole)) return;
    await openResourceShare({
      resourceType: "session",
      resourceId: session.id,
      name: session.title || "Untitled session",
      description: session.directory || `Session ID: ${session.id}`,
    });
  }

  async function openProjectShare(project: ProjectResource) {
    if (!canShare(project.accessRole)) return;
    await openResourceShare({
      resourceType: "project",
      resourceId: project.id,
      name: project.title || projectName(project.directory),
      description: project.directory,
    });
  }

  function loadSessionMessages(session: Session) {
    clearSessionIdleNotice(session.id);
    void logFrontend("info", "frontend session message load requested", {
      deviceID: selectedDeviceId,
      sessionID: session.id,
      requestDirectory: session.directory || activeDirectory || projectPathInput.trim(),
      knownAccessRole: sessionAccessRoles[session.id],
    });
    if (isMobileConsole) setMobilePane("messages");
    void loadMessages(session.id, { requestDirectory: session.directory || activeDirectory || projectPathInput.trim(), scrollToEnd: true });
  }

  function clearViewedSessionIdleNotice(reason: "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change") {
    const sessionID = selectedSessionIdRef.current;
    if (!sessionID || !useWebStore.getState().recentIdleSessions[sessionID]) return;
    clearSessionIdleNotice(sessionID);
    void logFrontend("info", "session idle notice cleared from view", { sessionID, reason });
  }

  function handleViewedSelectedSession(reason: "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change") {
    if (reason === "message-scroll") messagePinnedToBottomRef.current = isMessagesNearBottom();
    clearViewedSessionIdleNotice(reason);
  }

  function handleOpenProject(projectPath: string) {
    if (isMobileConsole) setMobilePane("sessions");
    openProject(projectPath);
  }

  async function createSession() {
    const requestDirectory = activeDirectory || projectPathInput.trim();
    if (!selectedDeviceId || !requestDirectory || !canCreateSession || busyAction === "createSession") return;
    setBusyAction("createSession");
    setError("");
    try {
      const data = await opencode<unknown>(selectedDeviceId, {
        method: "POST",
        path: "/session",
        projectPath: requestDirectory,
        body: { directory: requestDirectory },
      });
      const nextSession = normalizeCreatedSession(data, requestDirectory);
      if (!nextSession.id) throw new Error("created session response missing id");
      rememberSessionProjects([nextSession], requestDirectory);
      const nextSessions = [nextSession, ...sessions.filter((session) => session.id !== nextSession.id)];
      setSessions(nextSessions);
      setProjectSessionCache(`${selectedDeviceId}:${requestDirectory}`, nextSessions, nextSession.id, useWebStore.getState().hasOlderSessionsByProjectKey[`${selectedDeviceId}:${requestDirectory}`] || false);
      setSelectedSessionId(nextSession.id);
      if (isMobileConsole) setMobilePane("messages");
      setMessages([]);
      setSessionStatus("unknown");
      setOlderMessagesAvailable(nextSession.id, false);
      if (promptWithoutSession.trim()) {
        setPromptDraft(nextSession.id, promptWithoutSession);
        setPromptWithoutSession("");
      }
      void logFrontend("info", "frontend session created", { deviceID: selectedDeviceId, requestDirectory, sessionID: nextSession.id });
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "frontend session create failed", { deviceID: selectedDeviceId, requestDirectory, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  function openSharedProject(project: ProjectResource) {
    if (project.deviceId !== selectedDeviceId) {
      clearDeviceWorkspaceState();
      setSelectedDeviceId(project.deviceId);
    }
    if (isMobileConsole) setMobilePane("sessions");
    openProject(project.directory, { deviceId: project.deviceId });
  }

  function openSharedSession(session: SessionResource) {
    if (session.deviceId !== selectedDeviceId) {
      clearDeviceWorkspaceState();
      setSelectedDeviceId(session.deviceId);
    }
    if (session.directory) {
      setProjectPath(session.directory);
      setActiveProjectPath(session.directory);
    }
    clearSessionIdleNotice(session.id);
    if (isMobileConsole) setMobilePane("messages");
    void loadMessages(session.id, { deviceId: session.deviceId, requestDirectory: session.directory || activeDirectory || projectPathInput.trim(), scrollToEnd: true });
  }

  async function openResourceShare(target: ShareTarget) {
    setShareTarget(target);
    setShareModalOpen(true);
    setShareError("");
    setShareUser("");
    setShareRole("viewer");
    await refreshResourceShares(target);
  }

  async function refreshResourceShares(target = shareTarget) {
    if (!target) return;
    setShareBusy(true);
    setShareError("");
    try {
      const data = await listShares(target.resourceType, target.resourceId);
      setResourceShares(data.shares || []);
    } catch (err) {
      setShareError(errorMessage(err));
      setResourceShares([]);
    } finally {
      setShareBusy(false);
    }
  }

  async function submitResourceShare(event: FormEvent) {
    event.preventDefault();
    if (!shareTarget) return;
    setShareBusy(true);
    setShareError("");
    try {
      await createShare({ resourceType: shareTarget.resourceType, resourceId: shareTarget.resourceId, user: shareUser.trim(), role: shareRole });
      setShareUser("");
      await refreshResourceShares(shareTarget);
      await refreshProjectResources();
      await refreshSessionResources();
      await refreshMyShares();
      addNotificationHistory({ title: "Resource shared", message: `${shareTarget.name} is now shared.`, color: "green" });
      notifications.show({ title: "Resource shared", message: `${shareTarget.name} is now shared.`, color: "green" });
    } catch (err) {
      setShareError(errorMessage(err));
    } finally {
      setShareBusy(false);
    }
  }

  async function removeResourceShare(shareId: string) {
    if (!shareTarget) return;
    if (!window.confirm("Remove this user's access to the resource?")) return;
    setShareBusy(true);
    setShareError("");
    try {
      await deleteShare(shareId);
      await refreshResourceShares(shareTarget);
      await refreshProjectResources();
      await refreshSessionResources();
      await refreshMyShares();
    } catch (err) {
      setShareError(errorMessage(err));
    } finally {
      setShareBusy(false);
    }
  }

  async function updateResourceShareRole(shareId: string, role: ResourceGrant["role"]) {
    if (!shareTarget) return;
    setShareBusy(true);
    setShareError("");
    try {
      await updateShareRole(shareId, role);
      await refreshResourceShares(shareTarget);
      await refreshProjectResources();
      await refreshSessionResources();
      await refreshMyShares();
    } catch (err) {
      setShareError(errorMessage(err));
    } finally {
      setShareBusy(false);
    }
  }

  async function sendPrompt(event: FormEvent) {
    event.preventDefault();
    await submitPrompt();
  }

  async function submitPrompt() {
    if (!selectedDeviceId || !selectedSessionId || (!prompt.trim() && promptAttachments.length === 0)) return;
    if (selectedSessionViewOnly) {
      return;
    }
    if (busyAction === "sendPrompt") return;
    setBusyAction("sendPrompt");
    setError("");
    try {
      let fileParts: FilePartInput[] = [];
      if (promptAttachments.length > 0) {
        const upload = await uploadAttachments(selectedDeviceId, {
          sessionId: selectedSessionId,
          projectPath: activeDirectory || projectPathInput.trim(),
          files: promptAttachments,
        });
        fileParts = upload.attachments || [];
      }
      const parts: Array<{ type: "text"; text: string } | FilePartInput> = [
        { type: "text", text: prompt.trim() || "Please inspect the attached image." },
        ...fileParts,
      ];
      await opencode(selectedDeviceId, {
        method: "POST",
        path: `/session/${selectedSessionId}/prompt_async`,
        projectPath: activeDirectory || projectPathInput.trim(),
        body: { agent: currentPromptAgent, model: selectedPromptModel, parts },
      });
      scrollMessagesToEnd();
      const pendingTaskTitle = resolveSessionTitle(selectedSessionId);
      const pendingTaskProjectPath = selectedSession?.directory || activeDirectory || projectPathInput.trim();
      addPendingTaskSession(selectedSessionId, {
        title: pendingTaskTitle,
        projectPath: pendingTaskProjectPath,
      });
      void logFrontend("info", "task session marked pending", { projectPath: pendingTaskProjectPath, sessionID: selectedSessionId, title: pendingTaskTitle });
      setSessionStatus("busy");
      clearPromptDraft(selectedSessionId);
      setPromptAttachments([]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  function changeSessionModel(nextModelKey: string | null) {
    if (!selectedSessionId || !nextModelKey) return;
    const nextModel = parseModelKey(nextModelKey);
    if (!nextModel) return;
    setSelectedSessionModel(selectedSessionId, nextModel);
    setSessions((current) => current.map((session) => session.id === selectedSessionId
      ? { ...session, model: { ...session.model, providerID: nextModel.providerID, id: nextModel.modelID, variant: session.model?.variant || "default" } }
      : session));
    void logFrontend("info", "session model selected", { sessionID: selectedSessionId, modelKey: nextModelKey });
  }

  function handlePromptKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!isSendShortcutEvent(event, sendShortcut)) return;
    event.preventDefault();
    if (selectedSessionViewOnly) return;
    void submitPrompt();
  }

  function handlePromptChange(value: string) {
    if (!selectedSessionId) {
      setPromptWithoutSession(value);
      return;
    }
    setPromptDraft(selectedSessionId, value);
  }

  async function respondToPermission(permission: PendingPermission, response: PermissionResponse) {
    if (!selectedDeviceId) return;
    setApprovingPermissionAction({ id: permission.id, response });
    setError("");
    try {
      await opencode<boolean>(permission.deviceId || selectedDeviceId, {
        method: "POST",
        path: `/session/${permission.sessionID}/permissions/${permission.id}`,
        projectPath: permission.projectPath || activeDirectory || projectPathInput.trim(),
        body: { response },
      });
      removePendingPermission(permission.id);
      notifiedPermissionIdsRef.current.delete(permission.id);
      void logFrontend("info", "permission response sent", { permissionID: permission.id, sessionID: permission.sessionID, response });
    } catch (err) {
      if (err instanceof OpencodeError && err.status === 404) {
        removePendingPermission(permission.id);
        notifiedPermissionIdsRef.current.delete(permission.id);
        void logFrontend("warn", "stale permission request removed", { permissionID: permission.id, sessionID: permission.sessionID, response, error: errorMessage(err) });
        return;
      }
      setError(errorMessage(err));
      void logFrontend("warn", "permission response failed", { permissionID: permission.id, error: errorMessage(err) });
    } finally {
      setApprovingPermissionAction(null);
    }
  }

  if (auth === "checking") {
    return (
      <Box className="boot-screen">
        <Loader color="blue" />
        <Text c="dimmed" fw={600}>Checking control link...</Text>
      </Box>
    );
  }

  if (auth === "anonymous") {
    return (
      <AuthPage
        authMode={authMode}
        busyAction={busyAction}
        error={error}
        password={password}
        registerCode={registerCode}
        registerConfirmPassword={registerConfirmPassword}
        registerEmail={registerEmail}
        registerInviteCode={registerInviteCode}
        registerPassword={registerPassword}
        registerStep={registerStep}
        registerUsername={registerUsername}
        registrationSettings={registrationSettings}
        resetRegisterForm={resetRegisterForm}
        setAuthMode={setAuthMode}
        setError={setError}
        setPassword={setPassword}
        setRegisterCode={setRegisterCode}
        setRegisterConfirmPassword={setRegisterConfirmPassword}
        setRegisterEmail={setRegisterEmail}
        setRegisterInviteCode={setRegisterInviteCode}
        setRegisterPassword={setRegisterPassword}
        setRegisterUsername={setRegisterUsername}
        setTurnstileToken={setTurnstileToken}
        setUsername={setUsername}
        submitLogin={submitLogin}
        submitRegisterStart={submitRegisterStart}
        submitRegisterVerify={submitRegisterVerify}
        username={username}
      />
    );
  }

  return (
    <AppShell header={{ height: 72 }} className="page-shell console-shell">
      <Modal opened={passwordModalOpen} onClose={() => { setPasswordModalOpen(false); resetPasswordForm(); }} title="Change password" centered>
        <form onSubmit={(event) => submitPasswordChange(event, () => setPasswordModalOpen(false))}>
          <Stack gap="md">
            <PasswordInput label="Current password" value={currentPassword} onChange={(event) => setCurrentPassword(event.currentTarget.value)} autoComplete="current-password" />
            <PasswordInput label="New password" value={newPassword} onChange={(event) => setNewPassword(event.currentTarget.value)} autoComplete="new-password" />
            <PasswordInput label="Confirm new password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.currentTarget.value)} autoComplete="new-password" />
            {passwordError && <Alert color="red" title="Password update failed">{passwordError}</Alert>}
            <Group justify="flex-end" gap="xs">
              <Button variant="light" onClick={() => { setPasswordModalOpen(false); resetPasswordForm(); }}>Cancel</Button>
              <Button type="submit" loading={changingPassword}>Update password</Button>
            </Group>
          </Stack>
        </form>
      </Modal>
      <SettingsModal
        desktopNotificationsEnabled={desktopNotificationsEnabled}
        notificationPermission={notificationPermission}
        onClearMessageCache={() => { void clearMessageCache(); }}
        onClose={() => setSettingsModalOpen(false)}
        onDesktopNotificationsChange={setDesktopNotificationsEnabled}
        onRequestNotifications={requestNotifications}
        onRefreshStorageStats={() => { void refreshStorageStats(); }}
        onSendShortcutChange={setSendShortcut}
        onSoundAlertVolumeChange={setSoundAlertVolume}
        onSoundAlertsChange={setSoundAlertsEnabled}
        onPreviewDoneSound={() => playAlertSound("done")}
        onPreviewInputSound={() => playAlertSound("input")}
        onPrintDebugChange={setPrintDebugEnabled}
        onPrintCustomFontFamilyChange={setPrintCustomFontFamily}
        onPrintFontPresetChange={setPrintFontPreset}
        onPrintFontSizeChange={setPrintFontSizePt}
        onPrintMarginChange={setPrintMarginMm}
        onToastNotificationsChange={setToastNotificationsEnabled}
        opened={settingsModalOpen}
        printDebugEnabled={printDebugEnabled}
        printCustomFontFamily={printCustomFontFamily}
        printFontPreset={printFontPreset}
        printFontSizePt={printFontSizePt}
        printMarginMm={printMarginMm}
        sendShortcut={sendShortcut}
        soundAlertVolume={soundAlertVolume}
        soundAlertsEnabled={soundAlertsEnabled}
        storageBusy={storageBusy}
        storageStats={storageStats}
        toastNotificationsEnabled={toastNotificationsEnabled}
      />
      <DeviceRegisterModal
        busy={busyAction === "registerDevice"}
        deviceName={deviceName}
        newDeviceId={newDeviceId}
        newDeviceToken={newDeviceToken}
        onClose={() => setDeviceModalOpen(false)}
        onDeviceNameChange={setDeviceName}
        onSubmit={submitDevice}
        opened={deviceModalOpen}
      />
      <ResourceShareModal
        busy={shareBusy}
        error={shareError}
        onClose={() => setShareModalOpen(false)}
        onDeleteShare={removeResourceShare}
        onRoleChange={setShareRole}
        onSubmit={submitResourceShare}
        onUpdateShareRole={updateResourceShareRole}
        onUserChange={setShareUser}
        opened={shareModalOpen}
        role={shareRole}
        shares={resourceShares}
        target={shareTarget}
        user={shareUser}
      />
      <ConsoleHeader
        answeringQuestionId={answeringQuestionId}
        approvingPermissionAction={approvingPermissionAction}
        currentUser={currentUser}
        desktopPermission={notificationPermission}
        notificationHistory={notificationHistory}
        notificationUnreadCount={notificationUnreadCount}
        onChangePassword={() => setPasswordModalOpen(true)}
        onClearNotifications={clearNotificationHistory}
        onLogout={submitLogout}
        onOpenNotifications={markNotificationsRead}
        onManageSharedProject={openProjectShare}
        deviceNames={deviceNames}
        onManageSharedSession={openSessionResourceShare}
        onOpenSharedProject={openSharedProject}
        onOpenSharedSession={openSharedSession}
        onRejectQuestion={rejectQuestion}
        onRequestNotifications={requestNotifications}
        onRespondPermission={respondToPermission}
        onRespondQuestion={respondToQuestion}
        onSettings={() => setSettingsModalOpen(true)}
        onMobileBack={goBackMobilePane}
        mobile={Boolean(isMobileConsole)}
        mobileBackVisible={mobileBackVisible}
        mobileTitle={mobileTitle}
        pendingInteractionCount={pendingInteractionCount}
        permissions={devicePendingPermissions}
        projectResources={projectResources}
        questions={devicePendingQuestions}
        opencodeProjects={visibleProjects}
        sessionProjectIndex={sessionProjectIndex}
        ownedProjects={ownedProjectsForNavbar}
        ownedSessions={ownedSessionsForNavbar}
        sharedProjects={sharedProjectsForNavbar}
        sharedSessions={sharedSessionsForNavbar}
      />
      <AppShell.Main className="app-main">
      <Container fluid px={{ base: "md", sm: "xl" }} py={{ base: "md", sm: "xl" }}>
      {error && <Alert color="red" title="Request failed" mb="md">{error}</Alert>}

        {isMobileConsole ? (
          <Box className="mobile-console-pane">
            {mobilePane === "devices" && (
              <MobileDeviceList devices={devices} refreshing={devicesRefreshing && busyAction !== "refreshDevices"} selectedDeviceId={selectedDeviceId} sharedDeviceIds={sharedDeviceIds} onAddDevice={() => setDeviceModalOpen(true)} onRefresh={() => refreshDevices()} onSelectDevice={selectDevice} />
            )}
            {mobilePane === "projects" && (
              <ProjectPanel busy={busyAction === "loadSessions"} currentPath={projectPathInput} onOpen={() => { setMobilePane("sessions"); loadSessions(); }} onPathChange={setProjectPath} onRefreshProjects={refreshProjectsAndResources} onRestartServe={() => void restartCurrentServe()} onSelectProject={handleOpenProject} onShareProject={openProjectShare} onProjectListMetricsChange={handleProjectListMetricsChange} idleProjectPaths={recentIdleProjectPaths} pendingCounts={projectPendingCounts} projects={visibleProjects} refreshing={projectsRefreshing} projectResourcesByDirectory={projectResourcesByDirectory} selectedDeviceId={selectedDeviceId} restartBusy={busyAction === "restartServe"} />
            )}
            {mobilePane === "sessions" && (
              <SessionList activeDirectory={activeDirectory} canCreateSession={canCreateSession} createSessionBusy={busyAction === "createSession"} devicePendingPermissions={devicePendingPermissions} devicePendingQuestions={devicePendingQuestions} loading={busyAction === "loadSessions"} refreshing={sessionsRefreshing && busyAction !== "loadSessions"} hasOlderSessions={hasOlderSessions} olderSessionsLoading={olderSessionsLoading} onLoadMoreSessions={() => void loadMoreSessions()} onLoadMessages={loadSessionMessages} onCreateSession={() => void createSession()} onShareSession={openSessionShare} onVisibleSessionKeysChange={handleVisibleSessionKeysChange} idleSessionIds={recentIdleSessionIds} selectedDevice={selectedDevice} selectedSessionId={selectedSessionId} sessionAccessRoles={sessionAccessRoles} sessions={visibleSessions} />
            )}
            {mobilePane === "messages" && (
              <ChatPanel busy={busyAction === "sendPrompt"} attachmentsDisabled={!selectedSessionId || selectedSessionViewOnly} contextUsage={selectedContextUsage} currentSessionPermissionCount={currentSessionPermissions.length} currentSessionQuestionCount={currentSessionQuestions.length} disabled={!selectedSessionId || (!prompt.trim() && promptAttachments.length === 0) || selectedSessionViewOnly} eventState={eventState} handlePromptKeyDown={handlePromptKeyDown} messageBlocks={(message) => messageBlocks(message, selectedDeviceId, selectedSession?.directory || activeDirectory || projectPathInput.trim(), registerSubAgentMessageListener)} messageViewport={messageViewport} canPrintMessage={canPrintMessage} hasOlderMessages={hasOlderMessages} messagesLoading={messagesLoading} messagesRefreshing={messagesRefreshing} messages={messages} models={modelOptions} modelSelectDisabled={!selectedSessionId || selectedSessionViewOnly || busyAction === "sendPrompt"} olderMessagesLoading={olderMessagesLoading} onAgentChange={changePromptAgent} onAttachmentsChange={setPromptAttachments} onLoadOlderMessages={() => void loadOlderMessages()} onModelChange={changeSessionModel} onPrintMessage={printMessage} onPromptChange={handlePromptChange} onScrollMessagesToEnd={scrollMessagesToEnd} onViewedSelectedSession={handleViewedSelectedSession} onStopSession={() => void abortSelectedSession()} onSubmit={sendPrompt} prompt={prompt} promptAttachments={promptAttachments} promptAgent={currentPromptAgent} promptInputRef={promptInputRef} readOnlyNotice={selectedSessionViewOnly ? "You have view-only access to this session." : ""} selectedSession={selectedSession} selectedModelKey={selectedModelKey} sendShortcut={sendShortcut} sendShortcutLabel={sendShortcutLabel} sessionStatus={sessionStatus} sessionStatusDetail={sessionStatusDetail} sessionTerminalError={selectedSessionTerminalError} stopSessionBusy={busyAction === "abortSession"} stopSessionDisabled={!selectedSessionId || selectedSessionViewOnly} todos={selectedSessionTodos} />
            )}
          </Box>
        ) : (
          <Box className="console-grid">
            <Box className="left-sidebar">
              <DevicePanel busy={busyAction === "refreshDevices"} refreshing={devicesRefreshing && busyAction !== "refreshDevices"} devices={devices} onAddDevice={() => setDeviceModalOpen(true)} onRefresh={() => refreshDevices()} onShareDevice={openDeviceShare} onSelectDevice={selectDevice} shareDisabled={!canShareSelectedDevice} sharedDeviceIds={sharedDeviceIds} selectedDeviceId={selectedDeviceId} />
              <ProjectPanel busy={busyAction === "loadSessions"} currentPath={projectPathInput} onOpen={() => loadSessions()} onPathChange={setProjectPath} onRefreshProjects={refreshProjectsAndResources} onRestartServe={() => void restartCurrentServe()} onSelectProject={handleOpenProject} onShareProject={openProjectShare} onProjectListMetricsChange={handleProjectListMetricsChange} idleProjectPaths={recentIdleProjectPaths} pendingCounts={projectPendingCounts} projects={visibleProjects} refreshing={projectsRefreshing} projectResourcesByDirectory={projectResourcesByDirectory} selectedDeviceId={selectedDeviceId} restartBusy={busyAction === "restartServe"} />
            </Box>
            <SessionList activeDirectory={activeDirectory} canCreateSession={canCreateSession} createSessionBusy={busyAction === "createSession"} devicePendingPermissions={devicePendingPermissions} devicePendingQuestions={devicePendingQuestions} loading={busyAction === "loadSessions"} refreshing={sessionsRefreshing && busyAction !== "loadSessions"} hasOlderSessions={hasOlderSessions} olderSessionsLoading={olderSessionsLoading} onLoadMoreSessions={() => void loadMoreSessions()} onLoadMessages={loadSessionMessages} onCreateSession={() => void createSession()} onShareSession={openSessionShare} onVisibleSessionKeysChange={handleVisibleSessionKeysChange} idleSessionIds={recentIdleSessionIds} selectedDevice={selectedDevice} selectedSessionId={selectedSessionId} sessionAccessRoles={sessionAccessRoles} sessions={visibleSessions} />
            <ChatPanel busy={busyAction === "sendPrompt"} attachmentsDisabled={!selectedSessionId || selectedSessionViewOnly} contextUsage={selectedContextUsage} currentSessionPermissionCount={currentSessionPermissions.length} currentSessionQuestionCount={currentSessionQuestions.length} disabled={!selectedSessionId || (!prompt.trim() && promptAttachments.length === 0) || selectedSessionViewOnly} eventState={eventState} handlePromptKeyDown={handlePromptKeyDown} messageBlocks={(message) => messageBlocks(message, selectedDeviceId, selectedSession?.directory || activeDirectory || projectPathInput.trim(), registerSubAgentMessageListener)} messageViewport={messageViewport} canPrintMessage={canPrintMessage} hasOlderMessages={hasOlderMessages} messagesLoading={messagesLoading} messagesRefreshing={messagesRefreshing} messages={messages} models={modelOptions} modelSelectDisabled={!selectedSessionId || selectedSessionViewOnly || busyAction === "sendPrompt"} olderMessagesLoading={olderMessagesLoading} onAgentChange={changePromptAgent} onAttachmentsChange={setPromptAttachments} onLoadOlderMessages={() => void loadOlderMessages()} onModelChange={changeSessionModel} onPrintMessage={printMessage} onPromptChange={handlePromptChange} onScrollMessagesToEnd={scrollMessagesToEnd} onViewedSelectedSession={handleViewedSelectedSession} onStopSession={() => void abortSelectedSession()} onSubmit={sendPrompt} prompt={prompt} promptAttachments={promptAttachments} promptAgent={currentPromptAgent} promptInputRef={promptInputRef} readOnlyNotice={selectedSessionViewOnly ? "You have view-only access to this session." : ""} selectedSession={selectedSession} selectedModelKey={selectedModelKey} sendShortcut={sendShortcut} sendShortcutLabel={sendShortcutLabel} sessionStatus={sessionStatus} sessionStatusDetail={sessionStatusDetail} sessionTerminalError={selectedSessionTerminalError} stopSessionBusy={busyAction === "abortSession"} stopSessionDisabled={!selectedSessionId || selectedSessionViewOnly} todos={selectedSessionTodos} />
          </Box>
        )}
      </Container>
      </AppShell.Main>
    </AppShell>
  );
}

function MobileDeviceList({ devices, refreshing, selectedDeviceId, sharedDeviceIds, onAddDevice, onRefresh, onSelectDevice }: { devices: Device[]; refreshing: boolean; selectedDeviceId: string; sharedDeviceIds: Set<string>; onAddDevice: () => void; onRefresh: () => void; onSelectDevice: (deviceId: string) => void }) {
  return (
    <Card className="console-panel mobile-device-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" mb="md" wrap="nowrap">
        <Title order={2} size="h4">Devices</Title>
        <Group gap="xs" wrap="nowrap">
          <Button size="xs" variant="light" onClick={onRefresh}>Refresh</Button>
          <Button size="xs" onClick={onAddDevice}>Add</Button>
        </Group>
      </Group>
      {refreshing && <Progress aria-label="Refreshing devices" animated color="blue" mb="sm" radius="xl" size="xs" striped value={100} />}
      <Stack gap="sm" className="mobile-device-list">
        {devices.length === 0 && (
          <div className="empty-state device-empty-state">
            <strong>No devices yet</strong>
            <span>Register an agent device to start a tunnel.</span>
          </div>
        )}
        {devices.map((device) => {
          const active = device.id === selectedDeviceId;
          return (
            <button key={device.id} type="button" className={active ? "mobile-device-card active" : "mobile-device-card"} onClick={() => onSelectDevice(device.id)}>
              <Group justify="space-between" gap="sm" wrap="nowrap">
                <Group gap="sm" wrap="nowrap" className="mobile-device-main">
                  <span className={device.online ? "mobile-device-icon online" : device.revoked ? "mobile-device-icon revoked" : "mobile-device-icon"} aria-hidden="true">
                    <IconDeviceLaptop size={20} stroke={2.1} />
                  </span>
                  <Box className="mobile-device-copy">
                    <Text fw={850} className="mobile-device-name">{device.name}</Text>
                    <Text size="xs" c="dimmed">{device.online ? "Online" : device.revoked ? "Revoked" : "Offline"}</Text>
                  </Box>
                </Group>
                <Group gap="xs" wrap="nowrap">
                  {sharedDeviceIds.has(device.id) && <Badge color="blue" variant="light" size="xs">shared</Badge>}
                  {active ? <IconCircleCheck className="mobile-device-state" size={22} stroke={2.2} /> : <IconCircleX className="mobile-device-state muted" size={22} stroke={2.2} />}
                </Group>
              </Group>
            </button>
          );
        })}
      </Stack>
    </Card>
  );
}

function initialMobilePane(deviceCount: number): MobilePane {
  return deviceCount === 1 ? "projects" : "devices";
}

function mobilePaneTitle(pane: MobilePane, selectedDevice: Device | undefined, activeDirectory: string, selectedSession: Session | undefined) {
  if (pane === "devices") return "Code Mirror";
  if (pane === "projects") return selectedDevice?.name || "Projects";
  if (pane === "sessions") return projectName(activeDirectory) || "Sessions";
  return selectedSession?.title || "Messages";
}

type ErrorBoundaryState = { error: Error | null };

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    void logFrontend("error", "frontend render crashed", {
      message: error.message,
      stack: error.stack,
      componentStack: info.componentStack,
    });
  }

  render() {
    if (this.state.error) {
      return (
        <main className="boot error-screen">
          <section>
            <p className="eyebrow">Code Mirror</p>
            <h1>Console crashed</h1>
            <p className="muted">The error was logged. Reload the page after fixing the data or connection issue.</p>
            <pre>{this.state.error.message}</pre>
            <button onClick={() => window.location.reload()}>Reload</button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}

function safeParts(message: MessageBundle) {
  return Array.isArray(message.parts) ? message.parts : [];
}

function sessionHasTerminalError(messages: MessageBundle[]) {
  const lastAssistant = [...messages].reverse().find((message) => message.info?.role === "assistant");
  if (!lastAssistant) return false;
  if (stringPartValue((lastAssistant.info as Record<string, unknown>).finish) === "error") return true;
  return safeParts(lastAssistant).some((part) => stringPartValue(part.type) === "step-finish" && stringPartValue(part.reason) === "error");
}

function sessionTerminalErrorSummary(messages: MessageBundle[]) {
  const lastAssistant = [...messages].reverse().find((message) => message.info?.role === "assistant");
  const parts = lastAssistant ? safeParts(lastAssistant) : [];
  const lastPart = parts.at(-1) || {};
  const lastStep = [...parts].reverse().find((part) => stringPartValue(part.type) === "step-finish") || {};
  return {
    finish: stringPartValue((lastAssistant?.info as Record<string, unknown> | undefined)?.finish),
    lastPartType: stringPartValue(lastPart.type),
    lastStepReason: stringPartValue(lastStep.reason),
    messageID: lastAssistant?.info.id || "",
  };
}

function sessionPromptModel(session?: Session): SelectedModel | undefined {
  if (!session?.model?.providerID || !session.model.id) return undefined;
  return { providerID: session.model.providerID, modelID: session.model.id };
}

function modelKey(model: SelectedModel) {
  return `${model.providerID}/${model.modelID}`;
}

function parseModelKey(value: string): SelectedModel | undefined {
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { providerID: value.slice(0, separator), modelID: value.slice(separator + 1) };
}

function mergeModels(models: ModelInfo[], modelLimits: ModelLimits) {
  const merged = new Map<string, ModelInfo>();
  for (const model of normalizeModels(models)) merged.set(model.key, model);
  for (const [key, limit] of Object.entries(modelLimits)) {
    if (merged.has(key)) continue;
    const parsed = parseModelKey(key);
    if (!parsed) continue;
    merged.set(key, {
      key,
      providerID: parsed.providerID,
      modelID: parsed.modelID,
      name: limit.name,
      context: limit.context,
      output: limit.output,
    });
  }
  return Array.from(merged.values()).sort((left, right) => (left.name || left.key).localeCompare(right.name || right.key));
}

function normalizeModels(value: unknown): ModelInfo[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((model) => {
    const providerID = stringPartValue(model.providerID);
    const modelID = stringPartValue(model.modelID);
    const key = stringPartValue(model.key) || (providerID && modelID ? `${providerID}/${modelID}` : "");
    return {
      key,
      providerID,
      providerName: stringPartValue(model.providerName) || undefined,
      modelID,
      name: stringPartValue(model.name) || undefined,
      context: numberPartValue(model.context),
      output: numberPartValue(model.output),
      attachment: booleanPartValue(model.attachment),
      reasoning: booleanPartValue(model.reasoning),
      temperature: booleanPartValue(model.temperature),
      toolCall: booleanPartValue(model.toolCall),
      status: stringPartValue(model.status) || undefined,
      inputModalities: stringArrayPartValue(model.inputModalities),
      outputModalities: stringArrayPartValue(model.outputModalities),
    };
  }).filter((model) => model.key && model.providerID && model.modelID);
}

function messageBlocks(message: MessageBundle, deviceId: string, projectPath: string, registerSubAgentMessageListener: RegisterSubAgentMessageListener) {
  const blocks = safeParts(message).map((part, index) => renderPartBlock(part, index, deviceId, projectPath, true, registerSubAgentMessageListener)).filter(Boolean);
  return blocks;
}

function printableMessageMarkdown(message: MessageBundle) {
  return safeParts(message)
    .filter((part) => stringPartValue(part.type) === "text")
    .map(partText)
    .map((text) => text.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function printDocumentHeaderHTML({ projectName, sessionName, printedAt }: { projectName: string; sessionName: string; printedAt: string }) {
  const title = [projectName, sessionName].map((value) => value.trim()).filter(Boolean).join(" / ") || "Code Mirror";
  return `<header class="print-document-header"><div class="print-document-title">${escapeHTML(title)}</div><div class="print-document-meta">Printed ${escapeHTML(printedAt)}</div></header>`;
}

function formatPrintDateTime(date: Date) {
  return date.toLocaleString([], {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function escapeHTML(value: string) {
  return value.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[char] || char));
}

export function messagePrintCSS({ marginMm, debugEnabled = false, fontPreset = "system", customFontFamily = "", fontSizePt = 11 }: {
  marginMm: number;
  debugEnabled?: boolean;
  fontPreset?: string;
  customFontFamily?: string;
  fontSizePt?: number;
}) {
  const pageMarginMm = Math.min(40, Math.max(0, Math.round(Number.isFinite(marginMm) ? marginMm : 18)));
  const printFontSizePt = Math.min(18, Math.max(8, Math.round(Number.isFinite(fontSizePt) ? fontSizePt : 11)));
  const printFontFamily = printFontFamilyForPreset(fontPreset, customFontFamily);
  const debugCSS = debugEnabled ? `
      html { background: #ffffff; }
      body {
        outline: 1.5mm solid rgba(220, 38, 38, 0.85);
        outline-offset: -1.5mm;
        background: rgba(59, 130, 246, 0.08) !important;
      }
      .print-markdown-content {
        min-height: calc(100vh - (${pageMarginMm}mm * 2));
        background: rgba(34, 197, 94, 0.08);
      }
    ` : "";
  return `
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px;
      color: #0f172a;
      background: #ffffff;
      font-family: ${printFontFamily};
      font-size: ${printFontSizePt}pt;
      line-height: 1.55;
    }
    .print-document-header {
      display: flex;
      justify-content: space-between;
      gap: 24px;
      max-width: 760px;
      margin: 0 auto 22px;
      padding-bottom: 10px;
      border-bottom: 1px solid #dbeafe;
      color: #475569;
      font-size: 0.82em;
    }
    .print-document-title { min-width: 0; overflow-wrap: anywhere; font-weight: 700; color: #0f172a; }
    .print-document-meta { flex: 0 0 auto; text-align: right; white-space: nowrap; }
    .print-markdown-content { max-width: 760px; margin: 0 auto; }
    .print-markdown-content > :first-child { margin-top: 0; }
    .print-markdown-content > :last-child { margin-bottom: 0; }
    p, ul, ol, blockquote, pre, table { margin: 0 0 14px; }
    h1, h2, h3, h4 { margin: 22px 0 10px; line-height: 1.2; page-break-after: avoid; }
    h1 { font-size: 1.55rem; }
    h2 { font-size: 1.35rem; }
    h3 { font-size: 1.15rem; }
    h4 { font-size: 1rem; }
    ul, ol { padding-left: 1.35rem; }
    li + li { margin-top: 4px; }
    code { padding: 0.12rem 0.3rem; border-radius: 5px; background: #eff6ff; color: #1d4ed8; font-family: "SFMono-Regular", Consolas, monospace; font-size: 0.92em; }
    pre { overflow: visible; padding: 14px; border: 1px solid #dbeafe; border-radius: 12px; background: #f8fbff; white-space: pre-wrap; page-break-inside: avoid; }
    pre code { padding: 0; background: transparent; color: inherit; }
    blockquote { padding-left: 14px; border-left: 3px solid #93c5fd; color: #475569; }
    table { width: 100%; border-collapse: collapse; page-break-inside: avoid; }
    th, td { padding: 8px 10px; border: 1px solid #dbeafe; text-align: left; vertical-align: top; }
    th { background: #eff6ff; }
    a { color: #1d4ed8; text-decoration: underline; }
    @page {
      margin: 0;
      @bottom-right {
        content: "Page " counter(page) " / " counter(pages);
        color: #64748b;
        font-family: ${printFontFamily};
        font-size: 9pt;
      }
    }
    @media print {
      body { padding: ${pageMarginMm}mm; }
      .print-document-header { max-width: none; margin: 0 0 18px; }
      .print-markdown-content { max-width: none; margin: 0; }
      ${debugCSS}
    }
  `;
}

function printFontFamilyForPreset(preset: string, customFontFamily: string) {
  if (preset === "serif") return 'Georgia, "Times New Roman", serif';
  if (preset === "mono") return '"SFMono-Regular", Consolas, "Liberation Mono", monospace';
  if (preset === "chinese-sans") return '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  if (preset === "chinese-serif") return '"Songti SC", SimSun, "Noto Serif CJK SC", serif';
  if (preset === "custom") return sanitizePrintFontFamily(customFontFamily) || '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  return '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
}

function sanitizePrintFontFamily(value: string) {
  return value.replace(/[;\n\r{}<>]/g, "").trim().slice(0, 160);
}

function renderPartBlock(part: MessageBundle["parts"][number], index: number, deviceId: string, projectPath: string, allowSubAgentModal: boolean, registerSubAgentMessageListener?: RegisterSubAgentMessageListener) {
  const type = stringPartValue(part.type);
  if (type === "step-start") return null;
  if (type === "reasoning" && !partText(part).trim()) return null;
  if (type === "step-finish") return <StepFinishBlock key={partKey(part, index)} part={part} />;
  if (type === "patch") return <PatchBlock key={partKey(part, index)} part={part} />;
  if (type === "tool") {
    const tool = stringPartValue(part.tool);
    const subAgentSessionId = subAgentTaskSessionId(part);
    if (allowSubAgentModal && tool === "task" && subAgentSessionId) {
      return <SubAgentTaskBlock key={partKey(part, index)} deviceId={deviceId} part={part} projectPath={projectPath} registerSubAgentMessageListener={registerSubAgentMessageListener} />;
    }
    return <ToolBlock key={partKey(part, index)} part={part} />;
  }
  if (type === "file") return <FileBlock key={partKey(part, index)} deviceId={deviceId} part={part} />;
  if (type === "subtask") return <SubtaskBlock key={partKey(part, index)} part={part} />;
  if (type === "agent") return <AgentBlock key={partKey(part, index)} part={part} />;
  if (type === "retry") return <RetryBlock key={partKey(part, index)} part={part} />;
  if (type === "compaction") return <CompactionBlock key={partKey(part, index)} part={part} />;
  if (type === "snapshot") return null;

  const text = partText(part);
  if (type === "text" && !text.trim()) return null;
  if (text.trim()) return <MarkdownBlock key={partKey(part, index)} text={text} muted={type === "reasoning"} />;
  return <UnknownPartBlock key={partKey(part, index)} part={part} />;
}

function MarkdownBlock({ text, muted = false }: { text: string; muted?: boolean }) {
  return (
    <Box className={muted ? "markdown-content reasoning-text" : "markdown-content"}>
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </Box>
  );
}

function ToolBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const tool = stringPartValue(part.tool) || "tool";
  const state = isObject(part.state) ? part.state : {};
  const status = stringPartValue(state.status) || "completed";
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const output = formattedPartValue(state.output ?? part.output);
  const title = stringPartValue(state.title) || toolTitle(tool, input);
  const failed = status === "failed" || status === "error";
  const hasDetails = Boolean(output) || Object.keys(input).length > 0;
  const [detailsOpen, setDetailsOpen] = useState(false);

  return (
    <>
      <Card className="tool-card" withBorder>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Box>
            <Text fw={700} size="sm">{title}</Text>
            <Text size="xs" c="dimmed">{tool}</Text>
          </Box>
          <Group gap="xs" wrap="nowrap">
            {hasDetails && <Button size="xs" variant="subtle" color="gray" onClick={() => setDetailsOpen(true)}>Details</Button>}
            <Badge color={failed ? "red" : "green"} variant="light">{status}</Badge>
          </Group>
        </Group>
      </Card>
      <ToolDetailsModal
        input={input}
        opened={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        output={output}
        status={status}
        title={title}
        tool={tool}
      />
    </>
  );
}

function ToolDetailsModal({ input, opened, onClose, output, status, title, tool }: { input: Record<string, unknown>; opened: boolean; onClose: () => void; output: string; status: string; title: string; tool: string }) {
  const hasInput = Object.keys(input).length > 0;
  return (
    <Modal opened={opened} onClose={onClose} title={title} size="xl" centered>
      <Stack gap="sm">
        <Group gap="xs">
          <Badge color="gray" variant="light">{tool}</Badge>
          <Badge color={status === "failed" || status === "error" ? "red" : "green"} variant="light">{status}</Badge>
        </Group>
        {output && (
          <Box>
            <Text fw={700} size="sm" mb={6}>Output</Text>
            <Code block>{truncateText(output, 12000)}</Code>
          </Box>
        )}
        {hasInput && (
          <Box>
            <Text fw={700} size="sm" mb={6}>Input</Text>
            <Code block>{truncateText(formatJSON(input), 12000)}</Code>
          </Box>
        )}
      </Stack>
    </Modal>
  );
}

function SubAgentTaskBlock({ deviceId, part, projectPath, registerSubAgentMessageListener }: { deviceId: string; part: MessageBundle["parts"][number]; projectPath: string; registerSubAgentMessageListener?: RegisterSubAgentMessageListener }) {
  const state = isObject(part.state) ? part.state : {};
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const metadata = isObject(state.metadata) ? state.metadata : {};
  const status = stringPartValue(state.status) || "running";
  const output = formattedPartValue(state.output ?? part.output);
  const title = stringPartValue(state.title) || stringPartValue(input.description) || "Sub-agent task";
  const subagentType = stringPartValue(input.subagent_type) || stringPartValue(input.subagentType) || "sub-agent";
  const sessionId = subAgentTaskSessionId(part);
  const parentSessionId = stringPartValue(metadata.parentSessionId) || stringPartValue(metadata.parentSessionID) || stringPartValue(metadata.parent_session_id);
  const model = isObject(metadata.model) ? metadata.model : {};
  const modelLabel = [stringPartValue(model.providerID), stringPartValue(model.modelID) || stringPartValue(model.id)].filter(Boolean).join(" / ");
  const failed = status === "failed" || status === "error";
  const completed = status === "completed";
  const [opened, setOpened] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [subMessages, setSubMessages] = useState<MessageBundle[]>([]);
  const subAgentViewportRef = useRef<HTMLDivElement | null>(null);
  const subAgentStickToBottomRef = useRef(true);
  const subAgentScrollFrameRef = useRef<number | null>(null);

  function markSubAgentStickToBottom() {
    subAgentStickToBottomRef.current = isElementNearBottom(subAgentViewportRef.current, 80);
  }

  function scrollSubAgentToBottom() {
    if (subAgentScrollFrameRef.current !== null) window.cancelAnimationFrame(subAgentScrollFrameRef.current);
    subAgentScrollFrameRef.current = window.requestAnimationFrame(() => {
      subAgentScrollFrameRef.current = null;
      const viewport = subAgentViewportRef.current;
      if (viewport) viewport.scrollTop = viewport.scrollHeight;
    });
  }

  async function openMessages() {
    setOpened(true);
    subAgentStickToBottomRef.current = true;
    const requestDeviceId = deviceId || useWebStore.getState().selectedDeviceId;
    if (!requestDeviceId || !sessionId || loading) return;
    const cacheKey = subAgentMessageListenerKey(requestDeviceId, sessionId);
    const runtimeCachedMessages = cacheKey ? useWebStore.getState().messagesBySessionKey[cacheKey] || [] : [];
    if (runtimeCachedMessages.length > 0) setSubMessages(runtimeCachedMessages);
    setLoading(true);
    setError("");
    try {
      if (runtimeCachedMessages.length === 0 && cacheKey) {
        const cachedMessages = await getCachedSessionMessages(cacheKey);
        if (cachedMessages.length > 0) setSubMessages(cachedMessages);
      }
      const data = await opencode<MessageBundle[]>(requestDeviceId, {
        method: "GET",
        path: `/session/${sessionId}/message`,
        query: "cmTail=30",
        projectPath,
      });
      const fetchedMessages = normalizeSubAgentMessages(data);
      markSubAgentStickToBottom();
      setSubMessages((current) => {
        const nextMessages = mergeMessageBundles(current, fetchedMessages);
        if (cacheKey) useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
        return nextMessages;
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const requestDeviceId = deviceId || useWebStore.getState().selectedDeviceId;
    if (!opened || !requestDeviceId || !sessionId || !registerSubAgentMessageListener) return;
    const cacheKey = subAgentMessageListenerKey(requestDeviceId, sessionId);
    const updateSubMessages = (updater: (messages: MessageBundle[]) => MessageBundle[]) => {
      markSubAgentStickToBottom();
      setSubMessages((current) => {
        const nextMessages = updater(current);
        if (cacheKey) useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
        return nextMessages;
      });
    };
    return registerSubAgentMessageListener(requestDeviceId, sessionId, (event) => {
      if (event.type === "message.updated" && event.messageInfo) {
        updateSubMessages((current) => upsertMessageInfo(current, event.messageInfo!));
        return;
      }
      if (event.type === "message.part.updated" && event.part) {
        updateSubMessages((current) => upsertMessagePart(current, normalizedSubAgentMessagePart(event), event.delta));
        return;
      }
      if (event.type === "message.part.removed" && event.messageID && event.partID) {
        updateSubMessages((current) => removeMessagePart(current, event.messageID!, event.partID!));
        return;
      }
      if (event.type === "message.removed" && event.messageID) {
        updateSubMessages((current) => current.filter((message) => message.info.id !== event.messageID));
      }
    });
  }, [deviceId, opened, registerSubAgentMessageListener, sessionId]);

  useEffect(() => {
    if (opened && subAgentStickToBottomRef.current) scrollSubAgentToBottom();
  }, [opened, subMessages]);

  useEffect(() => () => {
    if (subAgentScrollFrameRef.current !== null) window.cancelAnimationFrame(subAgentScrollFrameRef.current);
  }, []);

  return (
    <Card className="tool-card sub-agent-task-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">{title}</Text>
          <Text size="xs" c="dimmed">{subagentType}{sessionId ? ` · ${shortSessionID(sessionId)}` : ""}</Text>
        </Box>
        <Badge color={failed ? "red" : completed ? "green" : "blue"} variant="light">{status}</Badge>
      </Group>
      <Stack gap={4} mt="xs">
        {modelLabel && <Text size="xs" c="dimmed">Model {modelLabel}</Text>}
        {parentSessionId && <Text size="xs" c="dimmed">Parent {shortSessionID(parentSessionId)}</Text>}
      </Stack>
      {!completed && !failed && <Progress aria-label="Sub-agent task running" animated color="blue" mt="sm" radius="xl" size="xs" striped value={100} />}
      <Group gap="xs" mt="sm">
        <Button size="xs" variant="light" onClick={openMessages}>View sub-agent messages</Button>
        {(output || Object.keys(input).length > 0) && <Button size="xs" variant="subtle" color="gray" onClick={() => setDetailsOpen(true)}>Details</Button>}
      </Group>
      <ToolDetailsModal
        input={input}
        opened={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        output={output}
        status={status}
        title={title}
        tool={subagentType}
      />
      <Modal opened={opened} onClose={() => setOpened(false)} title={title} size="xl" centered>
        <Stack gap="sm">
          <Group justify="space-between" gap="xs">
            <Text size="xs" c="dimmed">Sub-agent session {shortSessionID(sessionId)}</Text>
            <Badge color={failed ? "red" : completed ? "green" : "blue"} variant="light">{status}</Badge>
          </Group>
          {loading && subMessages.length === 0 && (
            <div className="empty-state">
              <Loader color="blue" size="sm" />
              <Text size="sm" c="dimmed">Loading sub-agent messages...</Text>
            </div>
          )}
          {loading && subMessages.length > 0 && <Text size="xs" c="dimmed">Refreshing sub-agent messages...</Text>}
          {error && <Alert color="red" title="Failed to load sub-agent messages">{error}</Alert>}
          {!loading && !error && subMessages.length === 0 && <Text size="sm" c="dimmed">No sub-agent messages loaded.</Text>}
          {!error && subMessages.length > 0 && (
            <Box ref={subAgentViewportRef} className="sub-agent-message-viewport">
              <Stack gap="sm">
              {subMessages.map((message) => {
                const blocks = safeParts(message).map((messagePart, index) => renderPartBlock(messagePart, index, deviceId, projectPath, false)).filter(Boolean);
                if (blocks.length === 0) return null;
                return (
                  <Card key={message.info.id} className={`message-card role-${message.info.role || "message"}`} withBorder>
                    <Badge className="message-role-badge" color={message.info.role === "assistant" ? "blue" : "cyan"} mb="xs" variant="light">{message.info.role || "message"}</Badge>
                    <Stack gap="xs">{blocks}</Stack>
                  </Card>
                );
              })}
              </Stack>
            </Box>
          )}
        </Stack>
      </Modal>
    </Card>
  );
}

function subAgentTaskSessionId(part: MessageBundle["parts"][number]) {
  const state = isObject(part.state) ? part.state : {};
  const metadata = isObject(state.metadata) ? state.metadata : {};
  return stringPartValue(metadata.sessionId) || stringPartValue(metadata.sessionID) || stringPartValue(metadata.session_id);
}

function normalizeSubAgentMessages(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isObject(item) || !isObject(item.info)) return [];
    return [{ info: { id: stringPartValue(item.info.id) || `msg_${Math.random().toString(36).slice(2)}`, role: stringPartValue(item.info.role), time: numberValue(item.info.time) }, parts: Array.isArray(item.parts) ? item.parts : [] }];
  });
}

function PatchBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const files = Array.isArray(part.files) ? part.files.map((file) => stringPartValue(file)).filter(Boolean) : [];
  return (
    <Card className="patch-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Changed files</Text>
          <Text size="xs" c="dimmed">{files.length ? files.join(", ") : "Patch recorded"}</Text>
        </Box>
        <Badge color="blue" variant="light">patch</Badge>
      </Group>
    </Card>
  );
}

function StepFinishBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const reason = stringPartValue(part.reason) || "completed";
  const tokens = normalizeTokens(part.tokens);
  const total = tokenTotal(tokens);
  const cost = optionalNumberValue(part.cost);
  const failed = reason === "error";
  const tokenDetail = total > 0 ? `${formatTokenCount(total)} context tokens` : "token usage unavailable";
  if (!failed) {
    return (
      <Box className="step-meta-row">
        <Text size="xs" c="dimmed">
          {stepReasonLabel(reason)}
          {total > 0 ? ` · ${tokenDetail}` : ""}
          {cost !== undefined && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}
        </Text>
      </Box>
    );
  }
  const detail = total > 0 ? `Assistant step failed after ${tokenDetail}` : "Assistant step failed before reporting token usage";
  return (
    <Card className="event-card step-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Step failed</Text>
          <Text size="xs" c="dimmed">
            {detail}
            {cost !== undefined && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}
          </Text>
        </Box>
        <Badge color={failed ? "red" : "gray"} variant="light">step</Badge>
      </Group>
    </Card>
  );
}

function stepReasonLabel(reason: string) {
  if (reason === "stop") return "Completed";
  if (reason === "tool-calls") return "Tool calls";
  if (reason === "length") return "Context limit reached";
  if (reason === "cancelled" || reason === "canceled") return "Cancelled";
  return `Step ${reason}`;
}

function FileBlock({ deviceId, part }: { deviceId: string; part: MessageBundle["parts"][number] }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const filename = stringPartValue(part.filename) || shortPath(stringPartValue(part.url)) || "file";
  const mime = stringPartValue(part.mime);
  const url = stringPartValue(part.url);
  const sessionID = stringPartValue(part.sessionID);
  const isImage = mime.startsWith("image/");
  const dataImageURL = isImage && url.startsWith("data:image/") ? url : "";
  const previewURL = dataImageURL || (deviceId && sessionID && url.startsWith("file://") && isImage && !previewFailed ? attachmentPreviewURL(deviceId, sessionID, url) : "");
  if (!previewURL) return <EventBlock title={filename} detail={mime || "File attached"} badge="file" color="cyan" />;
  return (
    <Card className="image-file-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap" mb="xs">
        <Box>
          <Text fw={700} size="sm">{filename}</Text>
          <Text size="xs" c="dimmed">{mime || "Image attached"}</Text>
        </Box>
        <Badge color="cyan" variant="light">image</Badge>
      </Group>
      <img src={previewURL} alt={filename} onError={() => setPreviewFailed(true)} />
    </Card>
  );
}

function SubtaskBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const description = stringPartValue(part.description) || stringPartValue(part.prompt) || "Subtask started";
  const agent = stringPartValue(part.agent);
  return <EventBlock title={description} detail={agent ? `Agent ${agent}` : "Subtask"} badge="subtask" color="violet" />;
}

function AgentBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const name = stringPartValue(part.name) || "agent";
  return <EventBlock title={`Agent ${name}`} detail="Generated agent context" badge="agent" color="violet" />;
}

function RetryBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const attempt = numberValue(part.attempt);
  const error = isObject(part.error) ? stringPartValue(part.error.message) : stringPartValue(part.error);
  return <EventBlock title={attempt ? `Retry ${attempt}` : "Retrying"} detail={error || "The assistant retried this step"} badge="retry" color="orange" />;
}

function CompactionBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const automatic = part.auto === true ? "Automatic" : "Manual";
  const overflow = part.overflow === true ? " · context overflow" : "";
  return <EventBlock title={`${automatic} compaction`} detail={`Conversation context compacted${overflow}`} badge="compact" color="blue" />;
}

function EventBlock({ title, detail, badge, color }: { title: string; detail: string; badge: string; color: string }) {
  return (
    <Card className="event-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">{title}</Text>
          <Text size="xs" c="dimmed">{detail}</Text>
        </Box>
        <Badge color={color} variant="light">{badge}</Badge>
      </Group>
    </Card>
  );
}

function UnknownPartBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const type = stringPartValue(part.type) || "unknown";
  const extractedText = partText(part).trim();
  const diff = stringPartValue(part.diff) || stringPartValue(part.patch);
  if (extractedText) return <MarkdownBlock text={extractedText} muted={type === "reasoning"} />;
  return (
    <Card className="event-card unknown-part-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Additional message event</Text>
          <Text size="xs" c="dimmed">Type: {type}</Text>
        </Box>
        <Badge color="gray" variant="light">raw</Badge>
      </Group>
      {diff && (
        <details className="tool-output" open>
          <summary>Diff</summary>
          <Code block>{truncateText(diff, 6000)}</Code>
        </details>
      )}
      <details className="tool-output">
        <summary>Details</summary>
        <Code block>{truncateText(formatJSON(redactMessagePart(part)), 6000)}</Code>
      </details>
    </Card>
  );
}

function mergeProjectResources(projects: OpencodeProject[], resources: ProjectResource[], selectedDeviceId: string) {
  const merged = new Map<string, OpencodeProject>();
  for (const project of projects) {
    if (!project.worktree) continue;
    merged.set(project.worktree, project);
  }
  const resourceOnlyProjects: OpencodeProject[] = [];
  for (const resource of resources) {
    if (resource.deviceId !== selectedDeviceId || !resource.directory || merged.has(resource.directory)) continue;
    const lastSessionTime = Date.parse(resource.lastSessionAt || "") || 0;
    resourceOnlyProjects.push({
      id: resource.opencodeProjectId || resource.id,
      worktree: resource.directory,
      vcs: resource.vcs,
      lastActivityAt: resource.lastSessionAt,
      lastActivityTime: lastSessionTime || undefined,
      time: {
        initialized: Date.parse(resource.updatedAt) || Date.parse(resource.createdAt) || undefined,
      },
    });
  }
  resourceOnlyProjects.sort((left, right) => projectLatestActivityTime(right) - projectLatestActivityTime(left) || left.worktree.localeCompare(right.worktree));
  return [...merged.values(), ...resourceOnlyProjects];
}

function projectLatestActivityTime(project: OpencodeProject) {
  return Date.parse(project.lastActivityAt || "")
    || project.lastActivityTime
    || opencodeProjectTime(project)
    || 0;
}

function opencodeProjectTime(project: OpencodeProject) {
  return project.time?.initialized || project.time?.created || 0;
}

function activeProjectOpencodeID(projects: OpencodeProject[], activeDirectory: string) {
  if (!activeDirectory) return "";
  return projects.find((project) => project.worktree === activeDirectory)?.id || "";
}

function compactIDs(ids: string[]) {
  return ids.filter(Boolean);
}

function resourceOnlySessions(visibleSessions: Session[], rawSessions: Session[], resources: SessionResource[]) {
  const rawIDs = new Set(rawSessions.map((session) => session.id));
  const resourcesByID = new Map(resources.map((resource) => [resource.id, resource]));
  return visibleSessions
    .filter((session) => session.id && !rawIDs.has(session.id))
    .map((session) => resourcesByID.get(session.id))
    .filter((resource): resource is SessionResource => Boolean(resource));
}

function accessRoleCounts(resources: SessionResource[]) {
  return resources.reduce<Record<string, number>>((counts, resource) => {
    const role = resource.accessRole || "none";
    counts[role] = (counts[role] || 0) + 1;
    return counts;
  }, {});
}

function mergeSessionResources(sessions: Session[], resources: SessionResource[], selectedDeviceId: string, activeOpencodeProjectId: string) {
  const resourcesBySessionId = new Map<string, SessionResource>();
  for (const resource of resources) {
    if (resource.deviceId !== selectedDeviceId || !resource.id) continue;
    if (!activeOpencodeProjectId || resource.opencodeProjectId !== activeOpencodeProjectId) continue;
    resourcesBySessionId.set(resource.id, resource);
  }
  const merged = sessions
    .filter((session) => session.id)
    .map((session) => {
      const resource = resourcesBySessionId.get(session.id);
      if (!resource) return session;
      return {
        ...session,
        title: session.title || resource.title,
        directory: session.directory || resource.directory,
        projectID: session.projectID || resource.projectId,
        updatedAt: session.updatedAt || resource.updatedAt || resource.seenAt,
      };
    })
  const sharedResourceOnlySessions: Session[] = [];
  for (const resource of resourcesBySessionId.values()) {
    if (merged.some((session) => session.id === resource.id) || !isSharedAccessRole(resource.accessRole)) continue;
    sharedResourceOnlySessions.push({
      id: resource.id,
      title: resource.title,
      directory: resource.directory,
      projectID: resource.projectId,
      updatedAt: resource.updatedAt || resource.seenAt,
    });
  }
  sharedResourceOnlySessions.sort((left, right) => sessionActivityTime(right) - sessionActivityTime(left));
  return [...merged, ...sharedResourceOnlySessions];
}

function sessionActivityTime(session: Session) {
  const parsed = Date.parse(session.updatedAt || session.seenAt || session.createdAt || "");
  if (Number.isFinite(parsed)) return parsed;
  if (typeof session.time === "number") return session.time;
  return session.time?.updated || session.time?.created || 0;
}

function isSharedAccessRole(role: ResourceAccessRole | undefined) {
  return role === "viewer" || role === "operator";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeCreatedSession(value: unknown, fallbackDirectory: string): Session {
  const rawSession = isObject(value) && isObject(value.session) ? value.session : value;
  const session = normalizeSession(isObject(rawSession) ? rawSession : {});
  return { ...session, directory: session.directory || fallbackDirectory };
}

function stringValue(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}

function partText(part: MessageBundle["parts"][number]) {
  const directText = stringPartValue(part.text)
    || stringPartValue(part.content)
    || stringPartValue(part.message)
    || stringPartValue(part.summary)
    || stringPartValue(part.description)
    || stringPartValue(part.title)
    || stringPartValue(part.output)
    || stringPartValue(part.result);
  if (directText) return directText;

  const nestedText = nestedPartText(part.content)
    || nestedPartText(part.message)
    || nestedPartText(part.data)
    || nestedPartText(part.output)
    || nestedPartText(part.result)
    || nestedPartText(part.error);
  if (nestedText) return nestedText;

  return "";
}

function shouldLogUnsupportedPart(part: MessageBundle["parts"][number]) {
  const type = stringPartValue(part.type);
  if (type === "reasoning" && !partText(part).trim()) return false;
  if (type === "step-start" || type === "snapshot") return false;
  if (["step-finish", "patch", "tool", "file", "subtask", "agent", "retry", "compaction"].includes(type)) return false;
  if (partText(part).trim()) return false;
  return true;
}

function partKey(part: MessageBundle["parts"][number], index: number) {
  return stringPartValue(part.id) || `part_${index}`;
}

function toolTitle(tool: string, input: Record<string, unknown>) {
  if (tool === "read") {
    return `Read ${shortPath(stringPartValue(input.filePath))}`;
  }
  if (tool === "apply_patch") {
    return "Edited files";
  }
  if (tool === "bash") {
    return stringPartValue(input.description) || `Ran ${truncateText(stringPartValue(input.command), 90)}`;
  }
  if (tool === "todowrite") {
    return "Updated task list";
  }
  if (tool === "skill") {
    return `Loaded ${stringPartValue(input.name) || "skill"}`;
  }
  if (tool === "task") {
    return stringPartValue(input.description) || "Ran subagent task";
  }
  return `Used ${tool}`;
}

function shortPath(path: string) {
  if (!path) return "file";
  const marker = "/code-mirror/";
  const markerIndex = path.indexOf(marker);
  if (markerIndex >= 0) return path.slice(markerIndex + marker.length);
  return path.split("/").filter(Boolean).slice(-3).join("/") || path;
}

function shortSessionID(sessionID: string) {
  if (!sessionID) return "unknown";
  return sessionID.length > 12 ? `${sessionID.slice(0, 8)}...${sessionID.slice(-4)}` : sessionID;
}

function pendingTaskDebugInfo(tasks: Record<string, { title?: string; projectPath?: string; createdAt?: number }>) {
  return Object.entries(tasks).map(([sessionID, task]) => ({
    sessionID,
    title: task.title || "",
    projectPath: task.projectPath || "",
    createdAt: task.createdAt || 0,
  }));
}

function idleProjectPaths(recentIdleSessions: Record<string, RecentIdleSession>, sessionProjectIndex: Record<string, SessionProjectInfo>, sessions: Session[]) {
  const paths = new Set<string>();
  const visibleSessionDirectories = new Map(sessions.map((session) => [session.id, session.directory || ""]));
  for (const [sessionID, notice] of Object.entries(recentIdleSessions)) {
    const projectPath = notice.projectPath || sessionProjectIndex[sessionID]?.projectPath || visibleSessionDirectories.get(sessionID) || "";
    if (projectPath) paths.add(projectPath);
  }
  return paths;
}

function idleProjectActivityTimes(recentIdleSessions: Record<string, RecentIdleSession>, sessionProjectIndex: Record<string, SessionProjectInfo>) {
  const times = new Map<string, number>();
  for (const [sessionID, notice] of Object.entries(recentIdleSessions)) {
    const projectPath = notice.projectPath || sessionProjectIndex[sessionID]?.projectPath || "";
    if (!projectPath) continue;
    const current = times.get(projectPath) || 0;
    if (notice.createdAt > current) times.set(projectPath, notice.createdAt);
  }
  return times;
}

type IdleProjectPromotion = {
  projectPath: string;
  projectKey: string;
  fromIndex: number;
  toIndex: number;
  visibleCount: number;
  viewportHeight: number;
  cardHeight: number;
  beforeFirstProjects: string[];
  afterFirstProjects: string[];
  reason: string;
};

function promoteIdleProjects(projects: OpencodeProject[], idleProjectTimes: Map<string, number>, metrics: ProjectListMetrics) {
  if (idleProjectTimes.size === 0) return { projects, moves: [] as IdleProjectPromotion[] };
  const moved = new Set<string>();
  const nextProjects = [...projects];
  const beforeFirstProjects = projects.slice(0, 8).map((project) => project.worktree);
  const idleProjects = projects
    .filter((project) => project.worktree && idleProjectTimes.has(project.worktree))
    .sort((left, right) => (idleProjectTimes.get(right.worktree) || 0) - (idleProjectTimes.get(left.worktree) || 0));
  if (idleProjects.length === 0) return { projects, moves: [] as IdleProjectPromotion[] };
  const moves: IdleProjectPromotion[] = [];
  const visibleCount = Math.max(1, metrics.visibleCount || 1);
  let insertIndex = 0;
  for (const project of idleProjects) {
    const key = projectStableKey(project);
    if (!key || moved.has(key)) continue;
    const currentIndex = nextProjects.findIndex((item) => projectStableKey(item) === key);
    if (currentIndex < 0 || currentIndex < visibleCount) continue;
    const [item] = nextProjects.splice(currentIndex, 1);
    nextProjects.splice(insertIndex, 0, item);
    moves.push({
      projectPath: project.worktree,
      projectKey: key,
      fromIndex: currentIndex,
      toIndex: insertIndex,
      visibleCount,
      viewportHeight: metrics.viewportHeight,
      cardHeight: metrics.cardHeight,
      beforeFirstProjects,
      afterFirstProjects: nextProjects.slice(0, 8).map((nextProject) => nextProject.worktree),
      reason: "recent_idle_invisible",
    });
    insertIndex += 1;
    moved.add(key);
  }
  return { projects: nextProjects, moves };
}

function projectStableKey(project: OpencodeProject) {
  return project.id || project.worktree;
}

function projectName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}

function truncateText(text: string, maxLength: number) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}\n… truncated ${text.length - maxLength} characters`;
}

function formatJSON(value: unknown) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formattedPartValue(value: unknown) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) || isObject(value)) return formatJSON(value);
  return "";
}

function redactMessagePart(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactMessagePart);
  if (!isObject(value)) return value;

  const redacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      redacted[key] = typeof item === "string" ? `[redacted, ${item.length} chars]` : "[redacted]";
      continue;
    }
    if (key === "reasoningEncryptedContent") {
      redacted[key] = typeof item === "string" ? `[redacted encrypted reasoning, ${item.length} chars]` : "[redacted encrypted reasoning]";
      continue;
    }
    redacted[key] = redactMessagePart(item);
  }
  return redacted;
}

function isSensitiveKey(key: string) {
  return /password|passwd|secret|token|api[_-]?key|authorization|credential/i.test(key);
}

function nestedPartText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(nestedPartText).filter(Boolean).join("\n");
  }
  if (!isObject(value)) return "";

  const directText = stringPartValue(value.text)
    || stringPartValue(value.content)
    || stringPartValue(value.message)
    || stringPartValue(value.summary)
    || stringPartValue(value.description)
    || stringPartValue(value.title)
    || stringPartValue(value.output)
    || stringPartValue(value.result);
  if (directText) return directText;
  const error = isObject(value.error) ? nestedPartText(value.error) : stringPartValue(value.error);
  if (error) return error;
  return "";
}

function stringPartValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function numberPartValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanPartValue(value: unknown) {
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayPartValue(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalNumberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function tokenTotal(tokens?: TokenUsage) {
  if (!tokens) return 0;
  if (tokens.total && tokens.total > 0) return tokens.total;
  return (tokens.input || 0) + (tokens.output || 0) + (tokens.reasoning || 0) + (tokens.cache?.read || 0) + (tokens.cache?.write || 0);
}

function formatTime(value: number) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function isSendShortcutEvent(event: React.KeyboardEvent<HTMLTextAreaElement>, shortcut: SendShortcut) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return false;
  if (shortcut === "shift-enter") return event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  if (shortcut === "ctrl-enter") return event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey;
  if (shortcut === "meta-enter") return event.metaKey && !event.shiftKey && !event.ctrlKey && !event.altKey;
  if (shortcut === "enter") return !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  return false;
}

function sendShortcutLabel(shortcut: SendShortcut) {
  if (shortcut === "shift-enter") return "Shift+Enter";
  if (shortcut === "ctrl-enter") return "Ctrl+Enter";
  if (shortcut === "meta-enter") return isMacPlatform() ? "Cmd+Enter" : "Meta+Enter";
  return "Enter";
}

function sendShortcutOptions() {
  return [
    { value: "shift-enter", label: "Shift + Enter" },
    { value: "ctrl-enter", label: "Ctrl + Enter" },
    { value: "meta-enter", label: isMacPlatform() ? "Cmd + Enter" : "Meta + Enter" },
    { value: "enter", label: "Enter" },
  ];
}

function normalizeSessionStatus(value: string): SessionStatusType {
  if (value === "idle" || value === "busy" || value === "retry" || value === "attention") return value;
  return "unknown";
}

function normalizeSessionStatusDetail(value: unknown): SessionStatusDetail {
  if (!isObject(value)) return { type: normalizeSessionStatus(stringPartValue(value)) };
  return {
    type: normalizeSessionStatus(stringPartValue(value.type)),
    attempt: optionalNumberValue(value.attempt),
    message: stringPartValue(value.message),
    next: optionalNumberValue(value.next),
  };
}

function isMacPlatform() {
  return /Mac|iPhone|iPad|iPod/.test(window.navigator.platform);
}

function normalizeTokens(value: unknown): TokenUsage | undefined {
  if (!isObject(value)) return undefined;
  const cache = isObject(value.cache) ? value.cache : undefined;
  const tokens: TokenUsage = {
    total: optionalNumberValue(value.total),
    input: optionalNumberValue(value.input),
    output: optionalNumberValue(value.output),
    reasoning: optionalNumberValue(value.reasoning),
    cache: cache ? {
      read: optionalNumberValue(cache.read),
      write: optionalNumberValue(cache.write),
    } : undefined,
  };
  return tokenTotal(tokens) ? tokens : undefined;
}

function upsertSession(sessions: Session[], session: Session) {
  if (!session.id) return sessions;
  if (isSubAgentSession(session)) return sessions.filter((item) => item.id !== session.id);
  const index = sessions.findIndex((item) => item.id === session.id);
  if (index < 0) return [session, ...sessions];
  return sessions.map((item, itemIndex) => itemIndex === index ? { ...item, ...session } : item);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

function isElementNearBottom(element: HTMLElement | null, threshold = 120) {
  if (!element) return true;
  return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold;
}

function subAgentMessageListenerKey(deviceId: string, sessionId: string) {
  return deviceId && sessionId ? `${deviceId}:${sessionId}` : "";
}

function dispatchSubAgentMessageEvent(listeners: Map<string, Set<SubAgentMessageListener>>, deviceId: string, event: OpencodeEvent) {
  if (!event.sessionID) return;
  const key = subAgentMessageListenerKey(deviceId, event.sessionID);
  const current = key ? listeners.get(key) : undefined;
  if (!current) return;
  for (const listener of current) listener(event);
}

function normalizedSubAgentMessagePart(event: OpencodeEvent) {
  const part = { ...(event.part || {}) };
  if (!stringPartValue(part.sessionID) && event.sessionID) part.sessionID = event.sessionID;
  if (!stringPartValue(part.messageID) && event.messageID) part.messageID = event.messageID;
  if (!stringPartValue(part.id) && event.partID) part.id = event.partID;
  return part;
}

function shouldFocusPromptFromKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  if (event.target instanceof Element && isEditableTarget(event.target)) return false;
  if (document.querySelector("[role='dialog'], [role='menu'], [data-mantine-modal-root]")) return false;
  return true;
}

function isEditableTarget(target: Element) {
  const editable = target.closest("input, textarea, select, [contenteditable='true']");
  return Boolean(editable);
}

export function Root() {
  return (
    <AppErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<App />} />
            <Route path="/admin" element={<RequireAdmin><Suspense fallback={<RouteLoader label="Loading admin..." />}><AdminPage /></Suspense></RequireAdmin>} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </AppErrorBoundary>
  );
}

function RouteLoader({ label }: { label: string }) {
  return (
    <Box className="boot-screen">
      <Loader />
      <Text c="dimmed">{label}</Text>
    </Box>
  );
}
