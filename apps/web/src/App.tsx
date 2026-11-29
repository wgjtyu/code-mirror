import { checkAgyChatCompletion } from "./agyChatReplay";
import { getAgyChatCheckpoint } from "./piChatCache";
import { useEffect, useMemo, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate, useParams } from "react-router";
import { AppShell, Box, Loader, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  ProjectResource,
  Session,
  isAbortError,
  isValidPiSessionId,
  isPiProjectWorkspaceKey,
  piProjectIdFromWorkspaceKey,
  listResourceProjects,
} from "./api";
import { useAuth } from "./auth";
import { preloadMarkdownRenderer } from "./markdownRenderer";
import { ConsoleProvider } from "./ConsoleContext";
import {
  NotificationHistoryItem,
  NotificationTarget,
  PendingPiApproval,
  SendShortcut,
} from "./store";
import {
  aggregateProjectCardStatus,
  ProjectCardStatus,
} from "./projectCardStatus";
import { removeMessagePart } from "./messageReducers";
import { useProjectSessions } from "./useProjectSessions";
import { useNotifications } from "./useNotifications";
import { useCloudNotifications } from "./useCloudNotifications";
import { useWebPush } from "./useWebPush";
import { useServerChan } from "./useServerChan";
import { useColorSchemeThemeColor } from "./useColorSchemeTheme";
import { BusyAction } from "./appTypes";
import { useAuthForms } from "./useAuthForms";
import { SettingsModal } from "./SettingsModal";
import { DeviceRegisterModal } from "./DeviceRegisterModal";
import { ResourceShareModal } from "./ResourceShareModal";
import { useWebStore } from "./store";
import { AuthPage } from "./AuthPage";
import { ChangePasswordModal } from "./ChangePasswordModal";
import { ConsoleHeader } from "./ConsoleHeader";
import { useConsoleDerivedData } from "./useConsoleDerivedData";
import { messageBlocks } from "./messageRendering";
import { stringPartValue } from "./messageUtils";
import { useMessageScroll } from "./useMessageScroll";
import { useResourceSharing } from "./useResourceSharing";
import { useDeviceResources } from "./useDeviceResources";
import { useDirectTransportKeepAlive } from "./useDirectTransportKeepAlive";
import { useSessionStatusRefresh } from "./useSessionStatusRefresh";
import { useRealtimeEventStream } from "./useRealtimeEventStream";
import { usePiModelManagement } from "./usePiModelManagement";
import { useStorageStats } from "./useStorageStats";
import { useShareActions } from "./useShareActions";
import { useNavigationActions } from "./useNavigationActions";
import { usePromptSubmission } from "./usePromptSubmission";
import type { PromptAttachment } from "./promptAttachments";
import { useSessionCommands } from "./useSessionCommands";
import { useMessagePrinting } from "./useMessagePrinting";
import { useIdleSessionHandling } from "./useIdleSessionHandling";
import { useAccountDeviceActions } from "./useAccountDeviceActions";
import { usePiApprovalResponses } from "./usePiApprovalResponses";
import { useSessionStatusState } from "./useSessionStatusState";
import { useGlobalErrorLogging } from "./useGlobalErrorLogging";
import { useUnauthorizedReset } from "./useUnauthorizedReset";
import { MessageDiagnosticsReporter } from "./MessageDiagnosticsReporter";
import { usePromptKeyboardShortcuts } from "./usePromptKeyboardShortcuts";
import { useConsoleBootstrap } from "./useConsoleBootstrap";
import { useProjectListMetrics } from "./useProjectListMetrics";
import { useSessionStatusEffects } from "./useSessionStatusEffects";
import { buildConsoleLayoutProps } from "./consoleLayoutProps";
import { useIdleProjectPromotion } from "./useIdleProjectPromotion";
import { useAppStoreBindings } from "./useAppStoreBindings";
import { buildAuthPageProps } from "./authPageProps";
import { buildConsoleModalProps } from "./consoleModalProps";
import { buildConsoleHeaderProps } from "./consoleHeaderProps";
import { useAppRuntimeRefs } from "./useAppRuntimeRefs";
import { usePromptAgentSelection } from "./usePromptAgentSelection";
import { useSelectedSessionTodos } from "./useSelectedSessionTodos";
import { useInteractionRefs } from "./useInteractionRefs";
import { useConsoleUiState } from "./useConsoleUiState";
import { buildSessionTitleIndex, createSessionResolution } from "./sessionResolution";
import type { NotificationDisplayContext } from "./notificationDisplay";
import { errorMessage, isEditableTarget, upsertSession } from "./appHelpers";
import { MobileOverlayProvider } from "./useMobileOverlayHistory";
import {
  AppRoute,
  parseRoute,
  routeTitle,
  mobileBackRoute,
  routeToPath,
  projectDirectoryName,
  chatPath,
  isUtilityRoute,
  isTrustedReturnTo,
  inboxInteractionPath,
  inboxPath,
  deviceListDevicesPath,
  recentSessionsPath,
  trustedRecentReturnToForChat,
    trustedReturnToForRecent,
} from "./routes";
import { useRouteHydration } from "./useRouteHydration";
import { ConsoleLayout } from "./ConsoleLayout";
import { useInboxPresentation } from "./useInboxPresentation";
import { InboxInteractionModal } from "./InboxInteractionModal";
import { effectiveAccessRole } from "./accessRoles";
import { inboxInteractionKey, resolveInboxOperability } from "./inboxPresentation";
import { interactionBusyKeyMatches } from "./interactionIdentity";
import { DeviceLifecycleModal } from "./DeviceLifecycleModal";
import { CreateSessionModal } from "./CreateSessionModal";
import type { SessionBackend } from "./sessionBackend";
import { fetchCodingBackends } from "./api";
import { useDeviceLifecycleActions } from "./useDeviceLifecycleActions";
import { useSessionDeletion } from "./useSessionDeletion";
import { SessionDeletionModal } from "./SessionDeletionModal";
import { useProjectDeletion } from "./useProjectDeletion";
import { ProjectDeletionModal } from "./ProjectDeletionModal";
import { useAccountInteractionEvents } from "./useAccountInteractionEvents";
import { usePiRecentSessions } from "./usePiRecentSessions";
import { usePiProjectSessionActivity } from "./usePiProjectSessionActivity";
import { logPiApprovalDiagnostic } from "./piApprovalDiagnostics";

export { messagePrintCSS, printDocumentHeaderHTML } from "./messagePrint";

// Returns true when any returned deleted ID matches a routed chat/todos/tool
// detail/subagent session for the given device. Sub-agent routes match on
// subAgentSessionId; chat/todos/tool-detail match on sessionId. A non-current
// route returns false so the caller can preserve the user's location.
export function matchesRoutedRoute(
  route: AppRoute | null,
  deviceId: string,
  deletedIds: string[],
): boolean {
  if (!route) return false;
  if (!("deviceId" in route) || route.deviceId !== deviceId) return false;
  if ("subAgentSessionId" in route) {
    return deletedIds.includes(route.subAgentSessionId);
  }
  if ("sessionId" in route) {
    return deletedIds.includes(route.sessionId);
  }
  return false;
}

const EMPTY_PROMPT_ATTACHMENTS: PromptAttachment[] = [];

export function App() {
  const {
    auth,
    currentUser,
    signIn,
    signOut,
    clearLocalAuth,
    refreshCurrentUser,
  } = useAuth();
  const isMobileConsole = useMediaQuery(
    "(max-width: 48em), (max-height: 500px) and (pointer: coarse)",
    undefined,
    // 首帧同步读取媒体查询，避免移动端短暂按桌面布局挂载审批弹窗。
    { getInitialValueInEffect: false },
  );
  const navigate = useNavigate();
  const [accessResourcesReady, setAccessResourcesReady] = useState(false);
  const location = useLocation();
  const currentRoute = parseRoute(location.pathname);
  const {
    deviceModalOpen,
    error,
    messagesLoading,
    passwordModalOpen,
    settingsModalOpen,
    setDeviceModalOpen,
    setError,
    setMessagesLoading,
    setPasswordModalOpen,
    setSettingsModalOpen,
  } = useConsoleUiState();
  useColorSchemeThemeColor();
  useGlobalErrorLogging();
  const {
    activeDirectory,
    addPendingTaskSession,
    addNotificationHistory,
    clearPromptDraft,
    clearSessionIdleNotice,
    desktopNotificationsEnabled,
    devices,
    modelLimits,
    notificationHistory,
    inboxHistory,
    notificationUnreadCount,
    pendingTaskSessionIds,
    pendingTaskSessions,
    printCustomFontFamily,
    printDebugEnabled,
    printFontPreset,
    printFontSizePt,
    printMarginsMm,
    printLayout,
    projectPathInput,
    promptAgent,
    promptAgentBySessionId,
    promptDraftBySessionId,
    recentIdleSessions,
    rememberSessionProjects,
    reorderDeviceProjects,
    purgeDeviceData,
    purgeSessionData,
    purgeProjectSessions,
    resetWorkspaceState,
    selectedDeviceId,
    selectedModelBySessionId,
    selectedSessionId,
    sendShortcut,
    sessions,
    setActiveProjectPath,
    setDesktopNotificationsEnabled,
    sessionRuntimeStatusByProjectKey,
    setSessionRuntimeStatus,
    setDevices,
    setMessages,
    setModelLimits,
    setOlderMessagesAvailable,
    setPrintCustomFontFamily,
    setPrintDebugEnabled,
    setPrintFontPreset,
    setPrintFontSizePt,
    setPrintLayout,
    setPrintMarginsMm,
    setProjectPath,
    setProjectSessionCache,
    setPromptAgent,
    setPromptDraft,
    setSelectedDeviceId,
    setSelectedSessionId,
    setCurrentUserId,
    bindSelectedSession,
    setSelectedSessionModel,
    setSendShortcut,
    setSessionPromptAgent,
    setSessions,
    setSoundAlertVolume,
    setSoundAlertsEnabled,
    setToastNotificationsEnabled,
    soundAlertVolume,
    soundAlertsEnabled,
    toastNotificationsEnabled,
  } = useAppStoreBindings();
  const pendingPiApprovals = useWebStore((state) => state.pendingPiApprovals);
  const piContextUsageBySessionKey = useWebStore((state) => state.piContextUsageBySessionKey);
  const [promptWithoutSession, setPromptWithoutSession] = useState("");
  const prompt = selectedSessionId
    ? promptDraftBySessionId[selectedSessionId] || ""
    : promptWithoutSession;
  // 附件按会话保存，切换会话不会把上一会话的文件带到新会话。
  const [promptAttachmentsBySessionId, setPromptAttachmentsBySessionId] = useState<Record<string, PromptAttachment[]>>({});
  const promptAttachments = selectedSessionId
    ? promptAttachmentsBySessionId[selectedSessionId] || EMPTY_PROMPT_ATTACHMENTS
    : EMPTY_PROMPT_ATTACHMENTS;
  const setPromptAttachments = (attachments: PromptAttachment[]) => {
    const sessionId = selectedSessionId;
    if (!sessionId) return;
    setPromptAttachmentsBySessionId((current) => {
      if (attachments.length === 0) {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      }
      return { ...current, [sessionId]: attachments };
    });
  };
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [createSessionOpen, setCreateSessionOpen] = useState(false);
  const [availableBackends, setAvailableBackends] = useState<string[] | null>(null);
  const [backendsLoading, setBackendsLoading] = useState(false);
  const authForms = useAuthForms({
    auth,
    refreshCurrentUser,
    setBusyAction,
    setError,
    signIn,
  });
  const { resetAuthForms, resetPasswordForm } = authForms;
  const [eventState, setEventState] = useState<
    "offline" | "connecting" | "live" | "reconnecting" | "syncing"
  >("offline");
  const { handleProjectListMetricsChange, projectListMetrics } =
    useProjectListMetrics();
  const {
    sessionStatus,
    sessionStatusDetail,
    setSessionStatus,
    setSessionStatusDetail,
    setSessionStatusDetailValue,
    setSessionStatusValue,
  } = useSessionStatusState();
  const { clearMessageCache, refreshStorageStats, storageBusy, storageStats } =
    useStorageStats({ settingsModalOpen });
  const {
    activeDirectoryRef,
    activeDeviceProjectIdRef,
    handleVisibleSessionKeysChange,
    pendingTaskSessionsRef,
    projectResourcesRef,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    sessionResourcesRef,
    sessionsRef,
    visibleSessionKeysRef,
  } = useAppRuntimeRefs({
    activeDirectory,
    selectedDeviceId,
    selectedSessionId,
    sessions,
  });
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const currentUserIdRef = useRef(currentUser?.id || "");
  currentUserIdRef.current = currentUser?.id || "";
  useEffect(() => {
    setCurrentUserId(currentUser?.id || "");
  }, [currentUser?.id, setCurrentUserId]);
  useEffect(() => {
    // 登录后在空闲时间预取 Markdown 解析器：消息正文通常晚于首帧到达，
    // 提前下载可以让首次渲染不等 chunk。
    if (auth !== "authenticated") return;
    const timer = window.setTimeout(() => preloadMarkdownRenderer(), 300);
    return () => window.clearTimeout(timer);
  }, [auth]);
  useEffect(() => {
    // 账号切换时丢弃未发送的附件，避免把上一账号的文件提交到新账号。
    setPromptAttachmentsBySessionId({});
  }, [currentUser?.id]);
  const openNotificationTargetRef = useRef<
    (target: NotificationTarget) => void
  >(() => undefined);
  const {
    loggedPermissionIdsRef,
    notifiedPermissionIdsRef,
    resolvingSessionProjectIdsRef,
  } = useInteractionRefs();
  const presentNotificationRef = useRef<(item: NotificationHistoryItem) => void>(
    () => undefined,
  );
  const {
    createNotification,
    clearNotificationHistory,
    markNotificationsRead,
    removeNotificationHistory,
    refresh: refreshCloudNotifications,
  } = useCloudNotifications({ currentUser, presentRef: presentNotificationRef });
  const webPush = useWebPush({
    currentUserId: currentUser?.id || "",
    onPushMessage: () => {
      void refreshCloudNotifications();
    },
  });
  const serverChan = useServerChan({ currentUserId: currentUser?.id || "" });
  const sseAuthCheckInFlightRef = useRef(false);
  const preferenceAwareProjectRef = useRef(false);
  const preferenceAwareProjectPathsRef = useRef(new Set<string>());
  const markPendingSessionActivityRef = useRef<(sessionID: string) => void>(
    () => undefined,
  );
  const sessionActivityVersionRef = useRef(new Map<string, number>());
  const manualProjectOpenRef = useRef<{
    controller: AbortController;
    deviceId: string;
    directory: string;
    generation: number;
    pathname: string;
  } | null>(null);
  const manualProjectOpenGenerationRef = useRef(0);
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;
  const onInboxInteractionDiscoveredRef = useRef<
    (kind: "pi-approval", item: PendingPiApproval) => void
  >(() => undefined);
  const notifyPiApprovalRequestedRef = useRef<(approval: PendingPiApproval) => void>(() => undefined);

  useEffect(() => {
    const request = manualProjectOpenRef.current;
    if (
      request &&
      (request.deviceId !== selectedDeviceId ||
        request.pathname !== location.pathname ||
        request.directory !== projectPathInput.trim())
    ) {
      manualProjectOpenRef.current = null;
      request.controller.abort();
    }
  }, [location.pathname, selectedDeviceId, projectPathInput]);

  useEffect(
    () => () => {
      ++manualProjectOpenGenerationRef.current;
      manualProjectOpenRef.current?.controller.abort();
      manualProjectOpenRef.current = null;
    },
    [],
  );
  const { resolveSessionTitle, resolveNotificationContext } = createSessionResolution({
    sessionsRef,
    pendingTaskSessionsRef,
    sessionResourcesRef,
    projectResourcesRef,
  });
  const { approvingPiApprovalAction, refreshPiApprovals, respondToPiApproval } =
    usePiApprovalResponses({
      selectedDeviceId,
      selectedSessionId,
      setError,
      onDiscovered: (approval) => {
        notifyPiApprovalRequestedRef.current(approval);
        onInboxInteractionDiscoveredRef.current("pi-approval", approval);
      },
    });
  const {
    markPinnedToCurrentPosition,
    messageViewport,
    preserveMessagesScrollPosition,
    scrollMessagesToEnd,
    scrollMessagesToEndIfNearBottom,
  } = useMessageScroll();
  const {
    notificationPermission,
    notifyPiApprovalRequested,
    notifyTaskCompleted,
    playAlertSound,
    presentNotification,
    requestNotifications,
  } = useNotifications({
    notifiedPermissionIdsRef,
    openNotificationTarget: (target) =>
      openNotificationTargetRef.current(target),
    resolveNotificationContext,
    resolveSessionTitle,
    scrollMessagesToEnd,
    sessionsRef,
    isPushSubscriptionActive: webPush.isSubscriptionActive,
    createCloudNotification: createNotification,
  });
  notifyPiApprovalRequestedRef.current = notifyPiApprovalRequested;
  presentNotificationRef.current = presentNotification;

  const sessionProjectIndex = useWebStore((state) => state.sessionProjectIndex);

  const devicePendingPiApprovals = pendingPiApprovals.filter((approval) => approval.deviceId === selectedDeviceId);
  const pendingInteractionCount = devicePendingPiApprovals.length;
  const hasPendingInteractionForSession = (sessionID: string) => pendingPiApprovals.some(
    (approval) => approval.deviceId === selectedDeviceId && approval.sessionId === sessionID,
  );
  const routeProjectId = projectIdForDeviceRoute(currentRoute, selectedDeviceId);
  const routeProjectResourceId = projectResourcesRef.current.find(
    (project) =>
      project.deviceId === selectedDeviceId &&
      project.id === routeProjectId,
  )?.id || "";
  preferenceAwareProjectRef.current = Boolean(routeProjectResourceId);
  preferenceAwareProjectPathsRef.current = new Set(
    projectResourcesRef.current
      .filter((project) => project.deviceId === selectedDeviceId && project.id)
      .map((project) => project.directory),
  );
  const refreshSessionResourcesRef = useRef<() => Promise<void>>(async () => {});
  const {
    archivedCount,
    archivedExpanded,
    archivedLoading,
    archivedSessions,
    hasOlderArchivedSessions,
    hasOlderMessages,
    hasOlderSessions,
    incompleteActive,
    incompleteArchived,
    loadMessages,
    loadMoreArchivedSessions,
    loadMoreSessions,
    loadOlderMessages,
    loadSessions,
    messagesRefreshing,
    olderMessagesLoading,
    olderSessionsLoading,
    preferencePendingSessionIds,
    projectsRefreshing,
    recentProjects,
    refreshProjects,
    refreshSessionPreferences,
    revalidateSessions,
    sessionsRefreshing,
    setSessionPreference,
    toggleArchived,
  } = useProjectSessions({
    activeProjectPath: activeDirectory,
    projectPath: projectPathInput,
    preserveMessagesScrollPosition,
    scrollMessagesToEnd,
    selectedDeviceId,
    selectedSessionId,
    projectResourceId: routeProjectResourceId,
    setBusyAction,
    setError,
    setMessagesLoading,
    setSessionStatus,
    currentUserId: currentUser?.id || "",
    preferenceUserId: currentUser?.id,
    sessionResources: sessionResourcesRef.current,
    onSessionPreferenceCommitted: () => refreshSessionResourcesRef.current(),
  });
  usePiProjectSessionActivity({
    userId: currentUser?.id || "",
    deviceId: selectedDeviceId,
    projectId: routeProjectResourceId,
    directory: activeDirectory,
    deviceOnline: devices.some((device) => device.id === selectedDeviceId && device.online && !device.revoked),
    selectedSessionId,
    revalidateSessions,
  });
  const {
    clearDeviceWorkspaceState,
    devicesLoaded,
    devicesRefreshing,
    mySharedProjects,
    mySharedSessions,
    projectsAuthoritativelyFetched,
    sessionsAuthoritativelyFetched,
    projectResources,
    discoverRecentDeviceSessions,
    refreshDevices,
    refreshMyShares,
    refreshProjectResources,
    refreshProjectsAndResources,
    refreshSessionResources,
    selectDevice,
    sessionResources,
    setMySharedProjects,
    setMySharedSessions,
    setProjectResources,
    setSessionResources,
  } = useDeviceResources({
    selectedDeviceId,
    refreshProjects,
    setBusyAction,
    setSessionStatusValue,
    setSessionStatusDetailValue,
  });
  const sessionTitleIndex = useMemo(
    () =>
      buildSessionTitleIndex({
        deviceId: selectedDeviceId,
        sessions,
        sessionResources,
      }),
    [selectedDeviceId, sessions, sessionResources],
  );
  // 通知列表展示时按条目类型现场拼装；所有查找数据在这里一次性组装。
  const notificationDisplayContext = useMemo<NotificationDisplayContext>(
    () => ({
      sessionProjectIndex,
      sessionTitles: sessionTitleIndex,
      projectResources,
      inboxHistory,
    }),
    [inboxHistory, projectResources, sessionProjectIndex, sessionTitleIndex],
  );
  refreshSessionResourcesRef.current = refreshSessionResources;

    usePiRecentSessions({
        auth,
        userId: currentUser?.id || "",
        deviceIds: currentRoute?.name === "devices" ? devices.map((device) => device.id)
            : currentRoute?.name === "recentSessions" || (currentRoute?.name === "projects" && !isMobileConsole)
                ? [currentRoute.deviceId] : [],
        projectResources,
        sessionResources,
        projectsAuthoritativelyFetched,
        sessionsAuthoritativelyFetched,
        refreshProjectResources,
        refreshSessionResources,
    });

  const routedSessionIdentity = (() => {
    const route = currentRoute;
    if (
      !route ||
      !("sessionId" in route) ||
      !route.sessionId ||
      !route.deviceId
    ) {
      return null;
    }
    return { deviceId: route.deviceId, sessionId: route.sessionId };
  })();
  const isRoutedSessionMatch =
    Boolean(routedSessionIdentity) &&
    routedSessionIdentity?.deviceId === selectedDeviceId &&
    routedSessionIdentity?.sessionId === selectedSessionId;
  const recentDiscoveryRef = useRef<string>("");
  const recentDiscoveryPassRef = useRef(0);
  const recentActivationRef = useRef({ identity: "", key: 0, controller: null as AbortController | null });
  const previousEventStateRef = useRef(eventState);
  const discoverRecentDeviceSessionsRef = useRef(discoverRecentDeviceSessions);
    discoverRecentDeviceSessionsRef.current = (deviceId, options) => {
        // Pure Pi Recent discovery is owned by the bounded activity scheduler.
        if (true) return Promise.resolve(true);
        return discoverRecentDeviceSessions(deviceId, options);
    };
  const recentDiscoveryKeyFor = (deviceId: string) => {
    const ids = projectResources
      .filter((project) => project.deviceId === deviceId)
      .map((project) => project.id)
      .sort();
    return ids.length > 0 ? `${deviceId}:${ids.join(",")}` : "";
  };
  // The activation marker only represents a fully successful activation: it is
  // set when a discovery pass completes every project and cleared on any
  // incomplete/failed pass so a later project change or reconnect re-runs it.
  // The pass id ensures a stale pass can never override a newer pass's result.
  const handleRecentDiscoverySettled = (pass: number, identity: string, key: string, complete: boolean) => {
    const active = recentActivationRef.current;
    if (active.identity !== identity || active.controller?.signal.aborted) return;
    if (pass !== recentDiscoveryPassRef.current) return;
    if (complete) recentDiscoveryRef.current = key;
    else if (recentDiscoveryRef.current === key) recentDiscoveryRef.current = "";
  };
  useEffect(() => {
    const recentRoute = currentRoute?.name === "recentSessions" || currentRoute?.name === "projects" ? currentRoute : null;
    const deviceId = recentRoute?.deviceId || "";
    const identity = `${recentRoute?.name || ""}:${deviceId}`;
    if (recentActivationRef.current.identity === identity && !recentActivationRef.current.controller?.signal.aborted) return;
    recentActivationRef.current.controller?.abort();
    recentDiscoveryRef.current = "";
    recentDiscoveryPassRef.current = 0;
    recentActivationRef.current = {
      identity,
      key: recentActivationRef.current.key + 1,
      controller: deviceId ? new AbortController() : null,
    };
    if (!deviceId) {
      recentDiscoveryRef.current = "";
      return;
    }
    return () => {
      if (recentActivationRef.current.identity === identity) recentActivationRef.current.controller?.abort();
    };
  }, [currentRoute?.name, currentRoute?.name === "recentSessions" || currentRoute?.name === "projects" ? currentRoute?.deviceId : ""]);
  useEffect(() => {
    const recentRoute = currentRoute?.name === "recentSessions" || currentRoute?.name === "projects" ? currentRoute : null;
    const deviceId = recentRoute?.deviceId || "";
    const identity = `${recentRoute?.name || ""}:${deviceId}`;
    if (!deviceId || !recentActivationRef.current.controller) return;
    const key = recentDiscoveryKeyFor(deviceId);
    if (!key) return;
    if (recentDiscoveryRef.current === key) return;
    const pass = ++recentDiscoveryPassRef.current;
    recentDiscoveryRef.current = key;
    void discoverRecentDeviceSessionsRef.current(deviceId, {
      signal: recentActivationRef.current.controller.signal,
      activationKey: String(recentActivationRef.current.key),
    }).then((complete) => {
      handleRecentDiscoverySettled(pass, identity, key, complete);
    });
  }, [currentRoute?.name, currentRoute && (currentRoute.name === "recentSessions" || currentRoute.name === "projects" ? currentRoute.deviceId : ""), projectResources]);
  useEffect(() => {
    const recentRoute = currentRoute?.name === "recentSessions" || currentRoute?.name === "projects" ? currentRoute : null;
    const deviceId = recentRoute?.deviceId || "";
    const identity = `${recentRoute?.name || ""}:${deviceId}`;
    // Only a genuine Agent/event reconnect transition (a live event-stream that
    // just came back) refetches completed projects once. A metadata refresh or
    // any other change while the stream stays live must keep deduping.
    const previousEventState = previousEventStateRef.current;
    previousEventStateRef.current = eventState;
    if (previousEventState === "live" || eventState !== "live" || !deviceId)
      return;
    const controller = recentActivationRef.current.controller;
    if (!controller || controller.signal.aborted) return;
    const key = recentDiscoveryKeyFor(deviceId);
    if (!key) return;
    // A device/agent reconnect immediately retries any pending project
    // discovery and refetches each completed project once so sessions created
    // during the disconnect are discovered. In-flight requests remain
    // single-flighted by the hook, so this is safe to fire on every reconnect.
    const pass = ++recentDiscoveryPassRef.current;
    void discoverRecentDeviceSessionsRef.current(deviceId, {
      signal: controller.signal,
      activationKey: String(recentActivationRef.current.key),
      accelerate: true,
      reconnect: true,
    }).then((complete) => {
      handleRecentDiscoverySettled(pass, identity, key, complete);
    });
  }, [eventState, currentRoute?.name, currentRoute && (currentRoute.name === "recentSessions" || currentRoute.name === "projects" ? currentRoute.deviceId : ""), projectResources]);
  const deviceLifecycle = useDeviceLifecycleActions({
    addNotificationHistory,
    navigateHome: () => navigate("/", { replace: true }),
    purgeDeviceData,
    refreshDevices,
    refreshMyShares,
    refreshProjectResources,
    refreshSessionResources,
  });

  const sessionDeletion = useSessionDeletion({
    currentUserId: currentUser?.id,
    currentDeviceId: selectedDeviceId,
    addNotificationHistory,
    onDeleted: async ({ deviceId: deletedDeviceId, sessionIds }) => {
      // Purge every deleted session ID first (allSettled so one failure does
      // not block navigation) so the catalog refresh cannot resurrect a
      // session the server has already dropped.
      await Promise.allSettled(
        sessionIds.map((sessionId) =>
          purgeSessionData(deletedDeviceId, sessionId),
        ),
      );
      // Determine whether any returned deleted ID matches the currently routed
      // chat/todos/tool/subagent session (or its sub-agent). Parse the route
      // from pathnameRef at completion time so a navigation that happened
      // mid-flight is honored rather than a stale closure over currentRoute.
      const route = parseRoute(pathnameRef.current);
      const matchesRouted = matchesRoutedRoute(route, deletedDeviceId, sessionIds);
      if (matchesRouted) {
        const projectId = route && "projectId" in route ? route.projectId : "";
        if (projectId) {
          navigate(
            routeToPath({
              name: "sessions",
              deviceId: deletedDeviceId,
              projectId,
            }),
            { replace: true },
          );
        } else {
          navigate(routeToPath({ name: "devices" }), { replace: true });
        }
      }
      // Refresh resource/catalog/preference/share/notification state scoped
      // to the affected device only.
      await Promise.allSettled([
        refreshSessionResources(),
        refreshProjectResources(),
        refreshMyShares(),
        revalidateSessions(activeDirectory, { deviceId: deletedDeviceId }),
      ]);
    },
  });

  useRouteHydration({
    devices,
    currentUserId: currentUser?.id || "",
    devicesLoaded,
    isMobileConsole: Boolean(isMobileConsole),
    resourcesReady: accessResourcesReady,
    projectsAuthoritativelyFetched,
    sessionsAuthoritativelyFetched,
    projectResources,
    sessionResources,
    activeDirectory,
    selectedDeviceId,
    selectedSessionId,
    loadProjects: async (deviceId, options) => {
      if (selectedDeviceId !== deviceId) {
        clearDeviceWorkspaceState();
        setSelectedDeviceId(deviceId);
      }
      await refreshProjectResources(options);
    },
    loadSessions: async (directory, options) => {
      setProjectPath(directory);
      setActiveProjectPath(directory);
      await loadSessions(directory, options);
    },
    revalidateSessions,
    loadMessages,
    setSelectedDeviceId,
    setActiveProjectPath,
    setProjectPath,
    bindSelectedSession,
    setError,
    clearDeviceWorkspaceState,
    purgeSessionData,
    purgeProjectSessions,
  });

  const {
    deviceName,
    newDeviceId,
    newDeviceToken,
    resetRegisteredDevice,
    setDeviceName,
    submitDevice,
    submitLogout,
  } = useAccountDeviceActions({
    clearLocalAuth,
    refreshDevices,
    resetAuthForms,
    resetPasswordForm,
    resetWorkspaceState,
    setBusyAction,
    setError,
    setEventState,
    setMySharedProjects,
    setMySharedSessions,
    setProjectResources,
    setSelectedDeviceId,
    setSessionResources,
    setSessionStatus,
    setSessionStatusDetailValue,
    signOut,
  });
  const {
    openResourceShare,
    removeResourceShare,
    resetResourceSharing,
    resourceShares,
    setShareModalOpen,
    setShareRole,
    setShareUser,
    shareBusy,
    shareError,
    shareModalOpen,
    shareRole,
    shareTarget,
    shareUser,
    submitResourceShare,
    updateResourceShareRole,
  } = useResourceSharing({
    createNotification,
    refreshMyShares,
    refreshProjectResources,
    refreshSessionResources,
  });
  useConsoleBootstrap({
    auth,
    refreshDevices,
    refreshMyShares,
    refreshProjects,
    refreshProjectResources,
    refreshSessionResources,
    selectedDeviceId,
    sessionsLength: sessions.length,
    setError,
    setAccessResourcesReady,
  });
  useUnauthorizedReset({
    resetAuthForms,
    resetPasswordForm,
    resetRegisteredDevice,
    resetResourceSharing,
    resetWorkspaceState,
    setBusyAction,
    setDeviceModalOpen,
    setDevices,
    setError,
    setEventState,
    setMessagesLoading,
    setMySharedProjects,
    setMySharedSessions,
    setPasswordModalOpen,
    setProjectResources,
    setSessionResources,
    setSessionStatus,
    setSessionStatusDetailValue,
    setSettingsModalOpen,
  });
  pendingTaskSessionsRef.current = pendingTaskSessions;
  sessionResourcesRef.current = sessionResources;
  projectResourcesRef.current = projectResources;
  const derived = useConsoleDerivedData({
    activeDirectory,
    currentUser,
    devices,
    isMobileConsole: Boolean(isMobileConsole),
    modelLimits,
    mySharedProjects,
    mySharedSessions,
    piContextUsageBySessionKey,
    projectResources,
    recentIdleSessions,
    recentProjects,
    selectedDeviceId,
    selectedModelBySessionId,
    selectedSessionId,
    sessionProjectIndex,
    sessionResources,
    sessions,
  });
  const runtimeStatusVisible = eventState === "live" && devicesLoaded && Boolean(derived.selectedDevice?.online);
  const piRuntimeStatusVisible = devicesLoaded && Boolean(derived.selectedDevice?.online);
  const projectStatusByPath: Record<string, ProjectCardStatus> =
    buildProjectStatusByPath(
      derived.visibleProjects,
      selectedDeviceId,
      sessionRuntimeStatusByProjectKey,
      devicePendingPiApprovals,
      runtimeStatusVisible,
      piRuntimeStatusVisible,
    );
  const activeRuntimeStatusVisible = runtimeStatusVisible
    || (piRuntimeStatusVisible && isPiProjectWorkspaceKey(activeDirectory || projectPathInput.trim()));
  const sessionRuntimeStatuses = activeRuntimeStatusVisible
    ? sessionRuntimeStatusByProjectKey[
        `${selectedDeviceId}:${activeDirectory || projectPathInput.trim()}`
      ] || {}
    : {};
  const {
    openDeviceShare,
    openProjectShare,
    openSessionResourceShare,
    openSessionShare,
  } = useShareActions({
    activeDirectory,
    canShareSelectedDevice: derived.canShareSelectedDevice,
    openResourceShare,
    selectedDevice: derived.selectedDevice,
    sessionAccessRoles: derived.sessionAccessRoles,
  });

  const {
    loadSessionMessages,
    openDeviceList,
    openProjectList,
    openProjectSessions,
    openSharedProject,
    openSharedSession,
  } = useNavigationActions({
    activeDirectory,
    clearSessionIdleNotice,
    projectPathInput,
    selectedDeviceId,
    sessionAccessRoles: derived.sessionAccessRoles,
    setActiveProjectPath,
    setProjectPath,
    bindSelectedSession,
  });

  async function openProjectPath(path: string) {
    const directory = path.trim();
    const deviceId = selectedDeviceId;
    if (!deviceId || !directory) return;
    setProjectPath(directory);
    const knownProject = projectResourceForDirectory(
      projectResourcesRef.current,
      deviceId,
      directory,
    );
    if (knownProject) {
      openProjectSessions(knownProject.id);
      return;
    }
    setError("Project is not in the catalog. Select a Pi project from the project list.");
  }

  async function openNotificationTarget(target: NotificationTarget) {
    try {
      let deviceId = target.deviceId || selectedDeviceIdRef.current;
      let projectId: string | undefined;
      let directory = target.projectPath;

      if (target.deviceId && target.deviceId !== selectedDeviceIdRef.current) {
        clearDeviceWorkspaceState();
        setSelectedDeviceId(target.deviceId);
      }

      if (target.sessionID && !projectId && !directory) {
        const knownSession = sessionResourcesRef.current.find(
          (session) => session.id === target.sessionID,
        );
        const indexedSession =
          useWebStore.getState().sessionProjectIndex[target.sessionID];
        if (knownSession) {
          deviceId = knownSession.deviceId;
          projectId = knownSession.projectId;
          directory = knownSession.directory;
        } else {
          const session = sessionResourcesRef.current.find((entry) => entry.id === target.sessionID);
          if (session) {
            deviceId = session.deviceId;
            projectId = session.projectId;
            directory = session.directory;
          }
        }
        directory ||= indexedSession?.projectPath;
        if (deviceId !== selectedDeviceIdRef.current) {
          clearDeviceWorkspaceState();
          setSelectedDeviceId(deviceId);
        }
      }

      if (!projectId && directory) {
        const found = projectResources.find(
          (p) => p.deviceId === deviceId && p.directory === directory,
        );
        if (found) {
          projectId = found.id;
        }
      }

      if (!projectId && target.sessionID) {
        const sessionResource = sessionResourcesRef.current.find(
          (session) =>
            session.deviceId === deviceId && session.id === target.sessionID,
        );
        projectId =
          sessionResource?.projectId ||
          directory;
        directory ||= sessionResource?.directory;
        projectId ||= directory || "shared";
      }
      if (!projectId && target.sessionID) projectId = directory || "shared";

      if (!projectId) {
        navigate(routeToPath({ name: "projects", deviceId }));
        return;
      }

      if (!directory) {
        const project = projectResources.find((entry) => entry.deviceId === deviceId && entry.id === projectId);
        if (!project) return;
        directory = project.directory;
        setProjectPath(directory);
        setActiveProjectPath(directory);
        await loadSessions(directory, { deviceId });
      }

      if (target.sessionID) {
        if (directory) {
          setProjectPath(directory);
          setActiveProjectPath(directory);
        }
        await loadMessages(target.sessionID, {
          deviceId,
          requestDirectory: directory,
          scrollToEnd: !target.messageID,
          force: true,
        });
        navigate(
          routeToPath({
            name: "chat",
            deviceId,
            projectId,
            sessionId: target.sessionID,
          }),
        );
      } else if (directory) {
        navigate(routeToPath({ name: "sessions", deviceId, projectId }));
      } else {
        navigate(routeToPath({ name: "projects", deviceId }));
      }

      if (target.messageID) {
        scrollMessageIntoView(target.messageID);
      } else if (!target.sessionID) {
        scrollMessagesToEnd();
      }
    } catch {
      navigate(routeToPath({ name: "devices" }));
    }
  }
  openNotificationTargetRef.current = (target) => {
    void openNotificationTarget(target);
  };
  const handleOpenNotification = (item: NotificationHistoryItem) => {
    markNotificationsRead();
    if (item.target) void openNotificationTarget(item.target);
  };
  const { handleViewedSelectedSession } = useIdleSessionHandling({
    clearSessionIdleNotice,
    markPinnedToCurrentPosition,
    selectedSessionIdRef,
  });

  const { canPrintMessage, printMessage } = useMessagePrinting({
    activeDirectory,
    printCustomFontFamily,
    printDebugEnabled,
    printFontPreset,
    printFontSizePt,
    printMarginsMm,
    printLayout,
    projectPathInput,
    projectResourcesByDirectory: derived.projectResourcesByDirectory,
    resolveSessionTitle,
    selectedSession: derived.selectedSession,
    selectedSessionId,
    sessionStatus,
    setError,
  });
  const projectDeletion = useProjectDeletion({
    currentUserId: currentUser?.id,
    currentDeviceId: selectedDeviceId,
    addNotificationHistory,
    onDeleted: async ({ deviceId, projectId, directory, sessionIds }) => {
      // 每一步都独立降级：服务端已经删除成功，本地缓存清理不能反过来
      // 把删除结果报告为失败。
      try {
        await purgeProjectSessions(deviceId, sessionIds, directory, currentUser?.id);
      } catch {
        // purgeProjectSessions 自己会记录可恢复的失败；这里继续刷新资源。
      }
      try {
        const store = useWebStore.getState();
        store.setDeviceProjects(
          deviceId,
          (store.projectsByDeviceId[deviceId] || []).filter(
            (project) => project?.worktree !== directory,
          ),
        );
      } catch {
        // 资源刷新会在稍后移除该项目卡片。
      }
      try {
        setProjectResources(
          projectResourcesRef.current.filter(
            (project) =>
              project &&
              !(project.deviceId === deviceId && project.id === projectId),
          ),
        );
      } catch {
        // 保留旧列表，等待 refreshProjectResources 覆盖。
      }
      const route = parseRoute(pathnameRef.current);
      const routedSessionDeleted = matchesRoutedRoute(route, deviceId, sessionIds);
      const routedProject =
        route && "deviceId" in route && route.deviceId === deviceId
          ? ("projectId" in route && route.projectId === projectId) ||
            activeDirectoryRef.current === directory
          : false;
      if (routedSessionDeleted || routedProject) {
        navigate(routeToPath({ name: "projects", deviceId }), { replace: true });
      }
      await Promise.allSettled([
        refreshProjectResources(),
        refreshSessionResources(),
        refreshMyShares(),
      ]);
    },
  });

  const {
    refreshPendingSessionStatuses,
    refreshSelectedSessionStatus,
    refreshSessionStatuses,
    statusRequestDirectory,
  } = useSessionStatusRefresh({
    selectedDeviceIdRef,
    selectedSessionIdRef,
    activeDirectoryRef,
    selectedSession: derived.selectedSession,
    projectPathInput,
    pendingTaskSessionIds,
    pendingTaskSessions,
    sessionActivityVersionRef,
    setSessionStatusDetail,
    hasPendingInteractionForSession,
    notifyTaskCompleted,
  });
  const selectedSessionTodos = useSelectedSessionTodos(
    selectedDeviceId,
    selectedSessionId,
  );
  const piModels = usePiModelManagement({
    accountId: currentUser?.id || "",
    auth,
    selectedDeviceId,
    selectedSessionId,
    setSelectedSessionModel,
  });
  const piModelSelection = isPiProjectWorkspaceKey(activeDirectory) || isValidPiSessionId(selectedSessionId);
  const modelOptions = piModels.models;

  useIdleProjectPromotion({
    enabled: currentRoute?.name === "projects",
    idleProjectTimes: derived.idleProjectTimes,
    projectListMetrics,
    recentProjects,
    reorderDeviceProjects,
    selectedDeviceId,
  });

  const {
    abortSelectedSession,
    changeSessionModel,
    cloneSession,
    compactSelectedSession,
    createSession,
    forkSession,
    piModelChangePending,
    regenerateSessionTitle,
    regeneratingSessionIds,
  } = useSessionCommands({
    activeDirectory,
    createNotification,
    busyAction,
    canCreateSession: derived.canCreateSession,
    currentUserId: currentUser?.id || "",
    deviceName: derived.selectedDevice?.name || "",
    isMobileConsole: Boolean(isMobileConsole),
    loadSessions,
    promptWithoutSession,
    projectPathInput,
    refreshProjectsAndResources,
    refreshSelectedSessionStatus,
    rememberSessionProjects,
    selectedDeviceId,
    selectedSessionId,
    selectedSessionViewOnly: derived.selectedSessionViewOnly,
    sessionStatus,
    sessions,
    setBusyAction,
    setError,
    setOlderMessagesAvailable,
    setProjectSessionCache,
    setPromptDraft,
    setPromptWithoutSession,
    bindSelectedSession,
    setSelectedSessionModel,
    setSessionStatus,
    setSessions,
    statusRequestDirectory,
    onSessionCreated: (session) => {
      const project = projectResources.find(
        (p) =>
          p.deviceId === selectedDeviceId && p.directory === session.directory,
      );
      const projectId = project?.id || piProjectIdFromWorkspaceKey(session.directory || "");
      if (projectId && session.id) {
        navigate(chatPath(selectedDeviceId, projectId, session.id));
      }
    },
  });
  const { handlePromptChange, handlePromptKeyDown, sendPrompt } =
    usePromptSubmission({
      activeDirectory,
      addPendingTaskSession,
      markPendingSessionActivity: (sessionID: string) =>
        markPendingSessionActivityRef.current(sessionID),
      notifyTaskCompleted,
      blurPromptInput: () => promptInputRef.current?.blur(),
      busyAction,
      clearPromptDraft,
      isMobileConsole: Boolean(isMobileConsole),
      projectPathInput,
      prompt,
      promptAttachments,
      clearPromptAttachments: () => setPromptAttachments([]),
      piModelChangePending,
      resolveSessionTitle,
      scrollMessagesToEnd,
      selectedDeviceId,
      selectedSession: derived.selectedSession,
      selectedSessionId,
      selectedSessionViewOnly: derived.selectedSessionViewOnly,
      sendShortcut,
      setBusyAction,
      setError,
      setPromptDraft,
      setPromptWithoutSession,
      setSessionStatus,
      currentUserId: currentUser?.id || "",
    });
  usePromptKeyboardShortcuts({
    auth,
    promptInputRef,
    selectedSessionIdRef,
    setPromptDraft,
    setPromptWithoutSession,
  });
  // 诊断追踪器自己订阅消息列表，App 不再因为流式 token 重渲染。
  const messageDiagnosticsReporter = (
    <MessageDiagnosticsReporter
      activeDirectory={activeDirectory}
      activeDeviceProjectId={derived.activeDeviceProjectId}
      auth={auth}
      projectPathInput={projectPathInput}
      selectedDeviceId={selectedDeviceId}
      selectedSession={derived.selectedSession}
      selectedSessionId={selectedSessionId}
      sessionAccessRoles={derived.sessionAccessRoles}
      sessionResources={sessionResources}
      sessions={sessions}
      sessionStatus={sessionStatus}
      visibleSessions={derived.visibleSessions}
    />
  );
  useRealtimeEventStream({
    auth,
    selectedDeviceId,
    selectedSessionId,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    activeDirectoryRef,
    setEventState,
    setSessionStatus,
    scrollMessagesToEndIfNearBottom,
    notifyTaskCompleted,
    refreshSelectedSessionSnapshot: async () => {
      const sessionID = selectedSessionIdRef.current;
      // 页面切换期间 activeDirectory 可能暂时为空，优先使用已解析的会话目录。
      const directory = activeDirectoryRef.current || derived.selectedSession?.directory || projectPathInput.trim();
      if (!sessionID || !directory) return { epoch: "", sequence: 0 };
      return loadMessages(sessionID, {
        deviceId: selectedDeviceIdRef.current,
        requestDirectory: directory,
        silent: true,
        force: true,
        scrollToEnd: false,
        realtimeSnapshot: true,
      });
    },
    onPiApprovalDiscovered: (approval) => {
      notifyPiApprovalRequested(approval);
      onInboxInteractionDiscoveredRef.current("pi-approval", approval);
    },
  });
  useAccountInteractionEvents({
    auth,
    notifyPiApprovalRequested,
    onApprovalDiscovered: (approval) => onInboxInteractionDiscoveredRef.current("pi-approval", approval),
    onPiSessionIdle: (deviceId, sessionId) => {
      const userId = useWebStore.getState().currentUserId;
      if (getAgyChatCheckpoint(userId, deviceId, sessionId)) {
        checkAgyChatCompletion(userId, deviceId, sessionId);
        return;
      }
      if (selectedDeviceIdRef.current !== deviceId || selectedSessionIdRef.current !== sessionId) return;
      const directory = activeDirectoryRef.current || derived.selectedSession?.directory || projectPathInput.trim();
      if (!directory) return;
      void loadMessages(sessionId, {
        deviceId,
        requestDirectory: directory,
        silent: true,
        force: true,
        scrollToEnd: false,
        realtimeSnapshot: true,
      }).then((boundary) => {
        if (boundary?.status === "idle"
          && selectedDeviceIdRef.current === deviceId
          && selectedSessionIdRef.current === sessionId) notifyTaskCompleted(sessionId);
      });
    },
  });
  useSessionStatusEffects({
    auth,
    pendingTaskSessionIds,
    pendingTaskSessions,
    refreshPendingSessionStatuses,
    refreshSelectedSessionStatus,
    selectedDeviceId,
    selectedSessionId,
    markPendingSessionActivityRef,
    sessionActivityVersionRef,
  });

  useEffect(() => {
    if (auth !== "authenticated" || !error) return;
    notifications.show({
      title: "Request failed",
      message: error,
      color: "red",
      autoClose: false,
    });
    setError("");
  }, [auth, error, setError]);

  const inboxPresentation = useInboxPresentation({
    selectedDeviceId,
    devices,
    projectResources,
    sessionResources,
    accessResourcesReady,
  });
  onInboxInteractionDiscoveredRef.current = inboxPresentation.discover;
  const presentedPiApproval = inboxPresentation.active?.kind === "pi-approval"
    ? inboxPresentation.active.item
    : null;
  useEffect(() => {
    if (!presentedPiApproval) return;
    const suppressedByInboxRoute = location.pathname === "/inbox" || location.pathname.startsWith("/inbox/");
    logPiApprovalDiagnostic("desktop_modal_evaluated", {
      approvalId: presentedPiApproval.id,
      deviceId: presentedPiApproval.deviceId,
      outcome: isMobileConsole
        ? "mobile_route_navigation"
        : suppressedByInboxRoute
          ? "suppressed_inbox_route"
          : "opened",
      sessionId: presentedPiApproval.sessionId,
    }, suppressedByInboxRoute ? "warn" : "info");
  }, [isMobileConsole, location.pathname, presentedPiApproval?.deviceId, presentedPiApproval?.id, presentedPiApproval?.sessionId]);
  useEffect(() => {
    if (!isMobileConsole) return;
    if (location.pathname === inboxPath) return;
    if (!inboxPresentation.active) return;
    const currentRoute = parseRoute(location.pathname);
    const currentKey =
      currentRoute?.name === "inboxInteraction" && currentRoute.kind === "pi-approval"
        ? inboxInteractionKey(
            currentRoute.kind,
            currentRoute.deviceId,
            currentRoute.interactionId,
            new URLSearchParams(location.search).get("projectPath") || "",
            new URLSearchParams(location.search).get("sessionId") || "",
          )
        : null;
    if (currentKey === inboxPresentation.activeKey) return;
    const state = location.state as
      | { returnTo?: unknown; returnToState?: unknown }
      | null;
    const stateReturnTo = state?.returnTo;
    const stateRoute = isTrustedReturnTo(stateReturnTo)
      ? parseRoute(
          new URL(stateReturnTo as string, window.location.origin).pathname,
        )
      : null;
    // 已在交互页时保留原来的返回目标（队列推进）；在其他页面时把当前页面
    // 当作返回目标。不能沿用当前页面自己的 returnTo 状态，否则审批结束后会
    // 跳过用户正在看的页面（例如从 Recent 进入聊天后被审批打断）。
    const reuseReturnTo =
      Boolean(currentKey) &&
      stateRoute?.name !== "inboxInteraction" &&
      isTrustedReturnTo(stateReturnTo);
    const returnTo = reuseReturnTo
      ? (stateReturnTo as string)
      : location.pathname + location.search;
    const returnToState = reuseReturnTo
      ? state?.returnToState
      : state ?? undefined;
    const active = inboxPresentation.active;
    navigate(
      inboxInteractionPath(
        active.item.deviceId,
        active.kind,
        active.item.id,
        active.item.projectPath,
        active.item.sessionId,
      ),
      {
        state: {
          returnTo,
          ...(returnToState !== undefined && returnToState !== null
            ? { returnToState }
            : {}),
        },
        replace: Boolean(currentKey),
      },
    );
  }, [
    isMobileConsole,
    inboxPresentation.active,
    inboxPresentation.activeKey,
    location.pathname,
    location.search,
    location.state,
    navigate,
  ]);

  const authPageProps = buildAuthPageProps({
    ...authForms,
    busyAction,
    error,
    setError,
  });

  if (auth === "checking") {
    return (
      <Box className="boot-screen">
        <Loader color="blue" />
        <Text c="dimmed" fw={600}>
          Checking control link...
        </Text>
      </Box>
    );
  }

  if (auth === "anonymous") {
    return <AuthPage {...authPageProps} />;
  }

  const selectedProject = selectedDeviceId
    ? projectResourceForDirectory(
        projectResources,
        selectedDeviceId,
        activeDirectory,
      )
    : undefined;
  const canonicalProjectId =
    currentRoute &&
    "sessionId" in currentRoute &&
    currentRoute.sessionId === selectedSessionId
      ? routeProjectId
      : "";

  const canReturnToDevices = devices.length > 1;
    const recentChatReturnTo = currentRoute?.name === "chat"
        ? trustedRecentReturnToForChat(currentRoute, location.state?.returnTo)
        : null;
    const recentChatReturnsToDeviceList = recentChatReturnTo?.split(/[?#]/, 1)[0] === "/";
    const onRecentChatBack = recentChatReturnTo && currentRoute?.name === "chat"
        ? () => navigate(recentChatReturnTo, {
            state: recentChatReturnsToDeviceList
                ? { showDeviceList: true }
                : { returnTo: trustedReturnToForRecent(currentRoute.deviceId, location.state?.recentReturnTo) },
        })
        : undefined;
  const onProjectBack =
    canReturnToDevices &&
    (currentRoute?.name === "projects" ||
      currentRoute?.name === "recentSessions")
      ? openDeviceList
      : undefined;
  const onSessionBack = onRecentChatBack || (
    canReturnToDevices &&
    (currentRoute?.name === "sessions" || currentRoute?.name === "chat")
      ? () => openProjectList(currentRoute.deviceId)
      : undefined);

  const consoleLayoutProps = buildConsoleLayoutProps({
    abortSelectedSession,
    activeDirectory,
    busyAction,
    canCreateSession: derived.canCreateSession,
    canManageLegacyDevices: currentUser?.role === "admin",
    canRestartServe: derived.canRestartServe,
    canShareSelectedDevice: derived.canShareSelectedDevice,
    canonicalProjectId,
    canPrintMessage,
    changeSessionModel,
    cloneSession,
    compactSelectedSession,
    createSession: openCreateSession,
    forkSession,
    piModelChangePending,
    regenerateSessionTitle,
    regeneratingSessionIds,
    inboxHistory,
    devices,
    devicePendingPiApprovals,
    devicesRefreshing,
    eventState,
    handleOpenProject: (path: string) => {
      const piProjectId = piProjectIdFromWorkspaceKey(path);
      if (piProjectId) {
        openProjectSessions(piProjectId);
        return;
      }
      void openProjectPath(path);
    },
    onProjectBack,
    onSessionBack,
    sessionBackLabel: recentChatReturnTo === "/" ? "Back to devices"
        : recentChatReturnTo && parseRoute(recentChatReturnTo.split(/[?#]/, 1)[0])?.name === "recentSessions"
            ? "Back to recent sessions" : "Back to projects",
    handleProjectListMetricsChange,
    handlePromptChange,
    handlePromptKeyDown,
    handleViewedSelectedSession,
    handleVisibleSessionKeysChange,
    hasOlderMessages,
    hasOlderSessions,
    incompleteActive,
    incompleteArchived,
    archivedCount,
    archivedSessions,
    archivedExpanded,
    archivedLoading,
    hasOlderArchivedSessions,
    isMobileConsole: Boolean(isMobileConsole),
    loadMoreSessions,
    loadMoreArchivedSessions,
    loadOlderMessages,
    loadSessions,
    loadSessionMessages: (session: Session) => {
      const project = projectResourceForDirectory(
        projectResourcesRef.current,
        selectedDeviceId,
        session.directory || activeDirectory,
      );
      const routedProjectId =
        !session.directory || session.directory === activeDirectory
          ? routeProjectId
          : "";
      loadSessionMessages(session, project?.id || routedProjectId);
    },
    onPreferenceChange: routeProjectResourceId
      ? setSessionPreference
      : undefined,
    preferencePendingSessionIds: routeProjectResourceId
      ? preferencePendingSessionIds
      : undefined,
    toggleArchived: routeProjectResourceId ? toggleArchived : undefined,
    onDeleteSession:
      routeProjectResourceId &&
      projectsAuthoritativelyFetched &&
      sessionsAuthoritativelyFetched
        ? (session) => {
            const sessionResource = sessionResources.find(
              (resource) => resource.id === session.id,
            );
            // Resolve effective role from the target session's resource,
            // not from the selected session.
            const accessRole =
              sessionResource?.accessRole ||
              derived.sessionAccessRoles[session.id];
            // Fail-closed: only explicit owner or operator.
            if (accessRole !== "owner" && accessRole !== "operator") return;
            const runtimeStatus = sessionRuntimeStatuses[session.id];
            const deviceId = sessionResource?.deviceId || selectedDeviceId;
            if (!deviceId) return;
            sessionDeletion.open({
              id: session.id,
              title: session.title,
              accessRole,
              deviceId,
              runtimeStatus,
            });
          }
        : undefined,
    deletePendingSessionIds: sessionDeletion.pendingById,
    messagesLoading,
    messagesRefreshing,
    messageViewport,
    modelOptions,
    olderMessagesLoading,
    onModelPickerOpen: piModels.refresh,
    modelCatalogStatus: piModels.status,
    olderSessionsLoading,
    openDeviceShare,
    openDeviceReassociation: deviceLifecycle.openRotate,
    openDeviceDeletion: deviceLifecycle.openDelete,
    openProjectShare,
    openProjectDeletion: projectDeletion.open,
    openSessionShare,
    printMessage,
    projectPathInput,
    projectStatusByPath,
    projectResourcesByDirectory: derived.projectResourcesByDirectory,
    projectsRefreshing,
    prompt,
    promptAttachments,
    promptInputRef,
    onPromptAttachmentsChange: setPromptAttachments,
    recentIdleProjectPaths: derived.recentIdleProjectPaths,
    recentIdleSessionIds: derived.recentIdleSessionIds,
    refreshDevices,
    refreshProjectsAndResources,
    scrollMessagesToEnd,
    selectDevice: (deviceId: string) => navigate(recentSessionsPath(deviceId), { state: { returnTo: deviceListDevicesPath } }),
    selectedDevice: derived.selectedDevice,
    selectedDeviceId,
    selectedContextUsage: derived.selectedContextUsage,
    selectedPiContextWindow: derived.selectedPiContextWindow,
    selectedModelKey: piModelSelection && piModels.models.length === 0 ? "" : derived.selectedModelKey,
    selectedThinkingLevel: piModelSelection ? derived.selectedPromptModel?.thinkingLevel : undefined,
    selectedSession: derived.selectedSession,
    selectedSessionId,
    selectedSessionViewOnly: derived.selectedSessionViewOnly,
    sendPrompt,
    sendShortcut,
    sessionAccessRoles: derived.sessionAccessRoles,
    sessionRuntimeStatuses,
    sessionStatus,
    sessionStatusDetail,
    sessionsRefreshing,
    setDeviceModalOpen,
    setProjectPath,
    sharedDeviceIds: derived.sharedDeviceIds,
    visibleProjects: derived.visibleProjects,
    visibleSessions: derived.visibleSessions,
    sessionResources,
    projectResources,
  });
  const {
    changePasswordModalProps,
    deviceRegisterModalProps,
    resourceShareModalProps,
    settingsModalProps,
  } = buildConsoleModalProps({
    changePasswordModalProps: {
      changingPassword: authForms.changingPassword,
      confirmPassword: authForms.confirmPassword,
      currentPassword: authForms.currentPassword,
      newPassword: authForms.newPassword,
      onClose: () => setPasswordModalOpen(false),
      opened: passwordModalOpen,
      passwordError: authForms.passwordError,
      resetPasswordForm,
      setConfirmPassword: authForms.setConfirmPassword,
      setCurrentPassword: authForms.setCurrentPassword,
      setNewPassword: authForms.setNewPassword,
      submitPasswordChange: authForms.submitPasswordChange,
    },
    settingsModalProps: {
      desktopNotificationsEnabled,
      deviceId: derived.selectedDevice?.id,
      deviceName: derived.selectedDevice?.name,
      deviceOnline: Boolean(derived.selectedDevice?.online),
      notificationPermission,
      onClearMessageCache: () => {
        void clearMessageCache();
      },
      onClose: () => setSettingsModalOpen(false),
      onDesktopNotificationsChange: setDesktopNotificationsEnabled,
      onRequestNotifications: requestNotifications,
      onRefreshStorageStats: () => {
        void refreshStorageStats();
      },
      onSendShortcutChange: setSendShortcut,
      onSoundAlertVolumeChange: setSoundAlertVolume,
      onSoundAlertsChange: setSoundAlertsEnabled,
      onPreviewDoneSound: () => playAlertSound("done"),
      onPreviewInputSound: () => playAlertSound("input"),
      onPrintDebugChange: setPrintDebugEnabled,
      onPrintCustomFontFamilyChange: setPrintCustomFontFamily,
      onPrintFontPresetChange: setPrintFontPreset,
      onPrintFontSizeChange: setPrintFontSizePt,
      onPrintMarginsChange: setPrintMarginsMm,
      onPrintLayoutChange: setPrintLayout,
      onToastNotificationsChange: setToastNotificationsEnabled,
      onWebPushSubscribe: () => {
        void webPush.subscribe();
      },
      onWebPushDisable: () => {
        void webPush.disable();
      },
      opened: settingsModalOpen,
      printDebugEnabled,
      printCustomFontFamily,
      printFontPreset,
      printFontSizePt,
      printMarginsMm,
      printLayout,
      sendShortcut,
      serverChan,
      soundAlertVolume,
      soundAlertsEnabled,
      storageBusy,
      storageStats,
      toastNotificationsEnabled,
      webPushStatus: webPush.status,
    },
    deviceRegisterModalProps: {
      busy: busyAction === "registerDevice",
      deviceName,
      newDeviceId,
      newDeviceToken,
      onClose: () => setDeviceModalOpen(false),
      onDeviceNameChange: setDeviceName,
      onSubmit: submitDevice,
      opened: deviceModalOpen,
    },
    resourceShareModalProps: {
      busy: shareBusy,
      error: shareError,
      onClose: () => setShareModalOpen(false),
      onDeleteShare: removeResourceShare,
      onRoleChange: setShareRole,
      onSubmit: submitResourceShare,
      onUpdateShareRole: updateResourceShareRole,
      onUserChange: setShareUser,
      opened: shareModalOpen,
      role: shareRole,
      shares: resourceShares,
      target: shareTarget,
      user: shareUser,
    },
  });

  const backRoute = currentRoute
    ? mobileBackRoute(currentRoute, devices.length, location.state?.returnTo)
    : null;

  let onMobileBackHandler: (() => void) | undefined;
  if (currentRoute && currentRoute.name === "inboxInteraction") {
    const deviceId = currentRoute.deviceId;
    const kind = currentRoute.kind;
    const interactionId = currentRoute.interactionId;
    const routeInteractionKey = kind === "pi-approval" ? inboxInteractionKey(
      kind,
      deviceId,
      interactionId,
      new URLSearchParams(location.search).get("projectPath") || "",
      new URLSearchParams(location.search).get("sessionId") || "",
    ) : "";
    const routeState = location.state as
      | { returnTo?: unknown; returnToState?: unknown }
      | null;
    onMobileBackHandler = () => {
      if (
        kind === "pi-approval" &&
        (approvingPiApprovalAction?.interactionKey === routeInteractionKey || (!approvingPiApprovalAction?.interactionKey && approvingPiApprovalAction?.id === interactionId))
      )
        return;
      useWebStore
        .getState()
        .markInboxInteractionDeferred(
          kind === "pi-approval" ? inboxInteractionKey(
            kind,
            deviceId,
            interactionId,
            new URLSearchParams(location.search).get("projectPath") || "",
            new URLSearchParams(location.search).get("sessionId") || "",
          ) : "",
        );
      if (isTrustedReturnTo(routeState?.returnTo)) {
        navigate(
          routeState.returnTo as string,
          routeState?.returnToState !== undefined &&
            routeState.returnToState !== null
            ? { state: routeState.returnToState }
            : undefined,
        );
      } else {
        navigate("/");
      }
    };
  } else if (isUtilityRoute(currentRoute)) {
    const returnTo = (location.state as { returnTo?: unknown } | null)
      ?.returnTo;
    if (isTrustedReturnTo(returnTo)) {
      onMobileBackHandler = () => navigate(-1);
    } else {
      onMobileBackHandler = () => navigate("/");
    }
  } else if (currentRoute?.name === "chat") {
    onMobileBackHandler = onRecentChatBack || (() => navigate(routeToPath(backRoute as AppRoute)));
  } else if (currentRoute?.name === "recentSessions" && backRoute?.name === "devices") {
    const returnTo = (location.state as { returnTo?: unknown } | null)?.returnTo;
    const deviceListReturnTo = trustedReturnToForRecent(currentRoute.deviceId, returnTo) || "/";
    onMobileBackHandler = () => navigate(deviceListReturnTo, { state: { showDeviceList: true } });
  } else if (backRoute) {
    onMobileBackHandler = () => navigate(routeToPath(backRoute as AppRoute));
  }

  const mobileTitle = currentRoute
    ? routeTitle(
        currentRoute,
        derived.selectedDevice?.name,
        selectedProject
          ? selectedProject.title ||
              projectDirectoryName(selectedProject.directory)
          : undefined,
        derived.selectedSession?.title,
      )
    : "Code Mirror";

  const consoleHeaderProps = buildConsoleHeaderProps({
    approvingPiApprovalAction,
    currentUser,
    desktopPermission: notificationPermission,
    notificationHistory,
    notificationUnreadCount,
    notificationDisplayContext,
    serverChan,
    onChangePassword: () => setPasswordModalOpen(true),
    onClearNotifications: clearNotificationHistory,
    onDeleteNotification: removeNotificationHistory,
    onLogout: submitLogout,
    onOpenNotification: handleOpenNotification,
    onOpenNotifications: markNotificationsRead,
    onManageSharedProject: openProjectShare,
    deviceNames: derived.deviceNames,
    onManageSharedSession: openSessionResourceShare,
    onOpenSharedProject: openSharedProject,
    onOpenSharedSession: openSharedSession,
    onRequestNotifications: requestNotifications,
    onRespondPiApproval: respondToPiApproval,
    onSettings: () => setSettingsModalOpen(true),
    onMobileBack: onMobileBackHandler,
    mobile: Boolean(isMobileConsole),
    mobileBackVisible: !!backRoute,
    mobileTitle,
    pendingInteractionCount,
    piApprovals: devicePendingPiApprovals,
    canRespondPiApproval: (approval) => resolveInboxOperability({
      selectedDeviceId,
      itemDeviceId: approval.deviceId,
      sessionID: approval.sessionId,
      projectPath: approval.projectPath,
      devices,
      projectResources,
      sessionResources,
    }).canOperate,
    inboxHistory: inboxHistory.filter(
      (entry) => entry.item.deviceId === selectedDeviceId,
    ),
    projectResources,
    projects: derived.visibleProjects,
    sessionProjectIndex,
    sessionTitles: sessionTitleIndex,
    ownedProjects: derived.ownedProjectsForNavbar,
    ownedSessions: derived.ownedSessionsForNavbar,
    sharedProjects: derived.sharedProjectsForNavbar,
    sharedSessions: derived.sharedSessionsForNavbar,
  });

  const inboxProps = {
    count: pendingInteractionCount,
    piApprovals: devicePendingPiApprovals,
    inboxHistory: inboxHistory.filter(
      (entry) => entry.item.deviceId === selectedDeviceId,
    ),
    projectResources,
    approvingPiApprovalAction,
    sessionProjectIndex,
    sessionTitles: sessionTitleIndex,
    onRespondPiApproval: respondToPiApproval,
    canRespondPiApproval: (approval: PendingPiApproval) => resolveInboxOperability({
      selectedDeviceId,
      itemDeviceId: approval.deviceId,
      sessionID: approval.sessionId,
      projectPath: approval.projectPath,
      devices,
      projectResources,
      sessionResources,
    }).canOperate,
  };

  const sharedProps = {
    deviceNames: derived.deviceNames,
    projects: derived.sharedProjectsForNavbar,
    sessions: derived.sharedSessionsForNavbar,
    ownedProjects: derived.ownedProjectsForNavbar,
    ownedSessions: derived.ownedSessionsForNavbar,
    onOpenProject: openSharedProject,
    onOpenSession: openSharedSession,
    onManageProject: openProjectShare,
    onManageSession: openSessionResourceShare,
  };

  const notificationProps = {
    notifications: notificationHistory,
    unreadCount: notificationUnreadCount,
    onClear: clearNotificationHistory,
    onDeleteNotification: removeNotificationHistory,
    onOpen: markNotificationsRead,
    onOpenNotification: handleOpenNotification,
    displayContext: notificationDisplayContext,
  };

  const consoleContextValue = {
    isMobileConsole: Boolean(isMobileConsole),
    consoleLayoutProps,
    headerProps: { ...consoleHeaderProps, mobile: Boolean(isMobileConsole) },
    inboxProps,
    sharedProps,
    notificationProps,
    refreshPiApprovals,
    selectedDeviceId,
    selectedProjectId: selectedProject?.id || canonicalProjectId,
    activeDirectory,
    inboxPresentation,
    devices,
    projectResources,
    sessionResources,
    accessResourcesReady,
  };

  function openCreateSession() {
    setCreateSessionOpen(true);
    setAvailableBackends(null);
    if (!selectedDeviceId) return;
    setBackendsLoading(true);
    void fetchCodingBackends(selectedDeviceId)
      .then((backends) => setAvailableBackends(backends.length > 0 ? backends : null))
      .catch(() => setAvailableBackends(null))
      .finally(() => setBackendsLoading(false));
  }
  async function submitCreateSession(backend: SessionBackend, title: string) {
    setCreateSessionOpen(false);
    await createSession(backend, title);
  }

  return (
    <ConsoleProvider value={consoleContextValue}>
      <MobileOverlayProvider isMobile={Boolean(isMobileConsole)}>
        <AppShell header={{ height: 56 }} className="page-shell console-shell">
          <ChangePasswordModal {...changePasswordModalProps} />
          <SettingsModal {...settingsModalProps} />
          <DeviceRegisterModal {...deviceRegisterModalProps} />
          <DeviceLifecycleModal
            action={deviceLifecycle.action}
            busy={deviceLifecycle.busy}
            error={deviceLifecycle.error}
            newToken={deviceLifecycle.newToken}
            onClose={deviceLifecycle.close}
            onDelete={deviceLifecycle.remove}
            onRotate={deviceLifecycle.rotate}
            target={deviceLifecycle.target}
          />
          <ResourceShareModal {...resourceShareModalProps} />
          <SessionDeletionModal
            state={sessionDeletion}
            onClose={sessionDeletion.close}
            onConfirm={sessionDeletion.remove}
          />
          <ProjectDeletionModal
            state={projectDeletion}
            onClose={projectDeletion.close}
            onConfirm={projectDeletion.remove}
          />
          <CreateSessionModal
            opened={createSessionOpen}
            busy={busyAction === "createSession"}
            projectLabel={activeDirectory}
            availableBackends={availableBackends}
            availabilityLoading={backendsLoading}
            onClose={() => setCreateSessionOpen(false)}
            onCreate={submitCreateSession}
          />
          <ConsoleHeader {...consoleHeaderProps} />
          {messageDiagnosticsReporter}
          {!isMobileConsole &&
            inboxPresentation.hydrated &&
            !passwordModalOpen &&
            !settingsModalOpen &&
            !deviceModalOpen &&
            !shareModalOpen &&
            (() => {
              const suppressed =
                location.pathname === "/inbox" ||
                location.pathname.startsWith("/inbox/");
              const active = suppressed ? null : inboxPresentation.active;
              return (
                <InboxInteractionModal
                  interaction={active}
                  approvingPiApprovalAction={approvingPiApprovalAction}
                  projectResources={projectResources}
                  sessionProjectIndex={sessionProjectIndex}
                  sessionTitles={sessionTitleIndex}
                  pendingQueueCount={inboxPresentation.next.length}
                  onRespondPiApproval={respondToPiApproval}
                  onLater={() => {
                    if (inboxPresentation.active)
                      inboxPresentation.laterInteraction(
                        inboxPresentation.active,
                      );
                  }}
                  dismissDisabled={Boolean(
                    inboxPresentation.active?.kind === "pi-approval" &&
                      interactionBusyKeyMatches(approvingPiApprovalAction?.interactionKey || approvingPiApprovalAction?.id, "pi-approval", inboxPresentation.active.item),
                  )}
                />
              );
            })()}
          <ConsoleLayout {...consoleLayoutProps}>
            <Outlet />
          </ConsoleLayout>
        </AppShell>
      </MobileOverlayProvider>
    </ConsoleProvider>
  );
}

function scrollMessageIntoView(messageID: string) {
  window.setTimeout(() => {
    const element = Array.from(
      document.querySelectorAll<HTMLElement>("[data-message-id]"),
    ).find((candidate) => candidate.dataset.messageId === messageID);
    element?.scrollIntoView({ block: "center" });
  }, 0);
}

function buildProjectStatusByPath(
  projects: { worktree: string }[],
  deviceId: string,
  runtimeStatuses: Record<
    string,
    Record<string, import("./sessionStatus").SessionStatusType>
  >,
  pendingPiApprovals: import("./store").PendingPiApproval[],
  runtimeStatusVisible: boolean,
  piRuntimeStatusVisible: boolean,
): Record<string, ProjectCardStatus> {
  const result: Record<string, ProjectCardStatus> = {};
  for (const project of projects) {
    const status = aggregateProjectCardStatus({
      deviceId,
      projectPath: project.worktree,
      runtimeStatuses,
      pendingPiApprovals,
      runtimeStatusVisible: runtimeStatusVisible
        || (piRuntimeStatusVisible && isPiProjectWorkspaceKey(project.worktree)),
    });
    if (status) result[project.worktree] = status;
  }
  return result;
}

function projectIdForDeviceRoute(route: AppRoute | null, deviceId: string) {
  return route && "projectId" in route && route.deviceId === deviceId
    ? route.projectId
    : "";
}

function projectResourceForDirectory(
  resources: ProjectResource[],
  deviceId: string,
  directory: string,
) {
  return resources.find(
    (project) =>
      project.deviceId === deviceId && project.directory === directory,
  );
}

export function isCurrentNotificationTarget(
  target: NotificationTarget,
  currentDeviceId: string,
  currentProjectPath: string,
  currentSessionId: string,
) {
  const sameDevice = !target.deviceId || target.deviceId === currentDeviceId;
  const sameProject =
    !target.projectPath || target.projectPath === currentProjectPath;
  const sameSession =
    !target.sessionID || target.sessionID === currentSessionId;
  return sameDevice && sameProject && sameSession;
}

export { Root } from "./AppRoot";
