import { useEffect, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate, useParams } from "react-router";
import { AppShell, Box, Loader, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  ProjectResource,
  Session,
  isAbortError,
  resolveProject,
  resolveSession,
} from "./api";
import { useAuth } from "./auth";
import { ConsoleProvider } from "./ConsoleContext";
import {
  NotificationHistoryItem,
  NotificationTarget,
  PendingQuestion,
  SendShortcut,
} from "./store";
import {
  aggregateProjectCardStatus,
  ProjectCardStatus,
} from "./projectCardStatus";
import { usePendingInteractions } from "./usePendingInteractions";
import { useOpencodeEvents } from "./useOpencodeEvents";
import {
  normalizePermissionList,
  normalizeQuestionList,
  normalizeSession,
} from "./opencodeEventParser";
import {
  removeMessagePart,
  upsertMessageInfo,
  upsertMessagePart,
} from "./messageReducers";
import { useProjectSessions } from "./useProjectSessions";
import { useNotifications } from "./useNotifications";
import { useCloudNotifications } from "./useCloudNotifications";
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
import { mergeModels } from "./modelUtils";
import { stringPartValue } from "./messageUtils";
import { useMessageScroll } from "./useMessageScroll";
import { useResourceSharing } from "./useResourceSharing";
import { useDeviceResources } from "./useDeviceResources";
import { useSessionStatusRefresh } from "./useSessionStatusRefresh";
import { useRealtimeEventStream } from "./useRealtimeEventStream";
import { useModelManagement } from "./useModelManagement";
import { useStorageStats } from "./useStorageStats";
import { useShareActions } from "./useShareActions";
import { useNavigationActions } from "./useNavigationActions";
import { usePromptSubmission } from "./usePromptSubmission";
import { useSessionCommands } from "./useSessionCommands";
import { useMessagePrinting } from "./useMessagePrinting";
import { useAccountDeviceActions } from "./useAccountDeviceActions";
import { useIdleSessionHandling } from "./useIdleSessionHandling";
import { usePermissionResponses } from "./usePermissionResponses";
import { useSessionStatusState } from "./useSessionStatusState";
import { useGlobalErrorLogging } from "./useGlobalErrorLogging";
import { useUnauthorizedReset } from "./useUnauthorizedReset";
import { useMessageDiagnostics } from "./useMessageDiagnostics";
import { useSubAgentMessageListeners } from "./useSubAgentMessageListeners";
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
import { createSessionResolution } from "./sessionResolution";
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
} from "./routes";
import { useRouteHydration } from "./useRouteHydration";
import { ConsoleLayout } from "./ConsoleLayout";
import { useInboxPresentation } from "./useInboxPresentation";
import { InboxInteractionModal } from "./InboxInteractionModal";
import { effectiveAccessRole } from "./accessRoles";
import { inboxInteractionKey } from "./inboxPresentation";
import { DeviceLifecycleModal } from "./DeviceLifecycleModal";
import { useDeviceLifecycleActions } from "./useDeviceLifecycleActions";

export { messagePrintCSS, printDocumentHeaderHTML } from "./messagePrint";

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
  useGlobalErrorLogging();
  const {
    activeDirectory,
    addPendingTaskSession,
    addNotificationHistory,
    clearPromptDraft,
    clearSessionIdleNotice,
    desktopNotificationsEnabled,
    devices,
    messages,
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
    printMarginMm,
    projectPathInput,
    promptAgent,
    promptAgentBySessionId,
    promptDraftBySessionId,
    recentIdleSessions,
    rememberSessionProjects,
    reorderDeviceProjects,
    removePendingPermission,
    removePendingQuestion,
    recordInboxPermissionResponse,
    recordInboxQuestionResponse,
    purgeDeviceData,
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
    setPrintMarginMm,
    setProjectPath,
    setProjectSessionCache,
    setPromptAgent,
    setPromptDraft,
    setSelectedDeviceId,
    setSelectedSessionId,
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
    upsertPendingPermission,
    upsertPendingQuestion,
  } = useAppStoreBindings();
  const [promptWithoutSession, setPromptWithoutSession] = useState("");
  const prompt = selectedSessionId
    ? promptDraftBySessionId[selectedSessionId] || ""
    : promptWithoutSession;
  const [promptAttachments, setPromptAttachments] = useState<File[]>([]);
  const { changePromptAgent, currentPromptAgent } = usePromptAgentSelection({
    promptAgent,
    promptAgentBySessionId,
    selectedSessionId,
    setPromptAgent,
    setSessionPromptAgent,
  });
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const authForms = useAuthForms({
    auth,
    refreshCurrentUser,
    setBusyAction,
    setError,
    signIn,
  });
  const { resetAuthForms, resetPasswordForm } = authForms;
  const [answeringQuestionId, setAnsweringQuestionId] = useState("");
  const [eventState, setEventState] = useState<
    "offline" | "connecting" | "live" | "reconnecting"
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
    activeOpencodeProjectIdRef,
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
  const openNotificationTargetRef = useRef<
    (target: NotificationTarget) => void
  >(() => undefined);
  const {
    loggedPermissionIdsRef,
    notifiedPermissionIdsRef,
    notifiedQuestionIdsRef,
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
  } = useCloudNotifications({ currentUser, presentRef: presentNotificationRef });
  const sseAuthCheckInFlightRef = useRef(false);
  const preferenceAwareProjectRef = useRef(false);
  const preferenceAwareProjectPathsRef = useRef(new Set<string>());
  const markPendingSessionActivityRef = useRef<(sessionID: string) => void>(
    () => undefined,
  );
  const sessionActivityVersionRef = useRef(new Map<string, number>());
  const devicesLoadedRef = useRef(false);
  const manualProjectOpenRef = useRef<{
    controller: AbortController;
    deviceId: string;
    generation: number;
    pathname: string;
  } | null>(null);
  const manualProjectOpenGenerationRef = useRef(0);
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;
  const onInboxInteractionDiscoveredRef = useRef<
    (
      kind: "permission" | "question",
      item:
        import("./store").PendingPermission | import("./store").PendingQuestion,
    ) => void
  >(() => undefined);

  useEffect(() => {
    const request = manualProjectOpenRef.current;
    if (
      request &&
      (request.deviceId !== selectedDeviceId ||
        request.pathname !== location.pathname)
    ) {
      manualProjectOpenRef.current = null;
      request.controller.abort();
    }
  }, [location.pathname, selectedDeviceId]);

  useEffect(
    () => () => {
      ++manualProjectOpenGenerationRef.current;
      manualProjectOpenRef.current?.controller.abort();
      manualProjectOpenRef.current = null;
    },
    [],
  );
  const {
    logPermissionRequested,
    resolveSessionTitle,
    resolveNotificationContext,
  } = createSessionResolution({
    sessionsRef,
    pendingTaskSessionsRef,
    sessionResourcesRef,
    projectResourcesRef,
    loggedPermissionIdsRef,
  });
  const { registerSubAgentMessageListener, subAgentMessageListenersRef } =
    useSubAgentMessageListeners();
  const { approvingPermissionAction, respondToPermission } =
    usePermissionResponses({
      activeDirectory,
      notifiedPermissionIdsRef,
      projectPathInput,
      recordInboxPermissionResponse,
      removePendingPermission,
      selectedDeviceId,
      setError,
    });
  const {
    markPinnedToCurrentPosition,
    messageViewport,
    preserveMessagesScrollPosition,
    scrollMessagesToEnd,
    scrollMessagesToEndIfNearBottom,
  } = useMessageScroll({ messages, selectedSessionId });
  const {
    notificationPermission,
    notifyPermissionRequested,
    notifyQuestionRequested,
    notifyTaskCompleted,
    playAlertSound,
    presentNotification,
    requestNotifications,
  } = useNotifications({
    createNotification,
    notifiedPermissionIdsRef,
    notifiedQuestionIdsRef,
    openNotificationTarget: (target) =>
      openNotificationTargetRef.current(target),
    resolveNotificationContext,
    resolveSessionTitle,
    scrollMessagesToEnd,
    sessionsRef,
  });
  presentNotificationRef.current = presentNotification;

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
    onInboxInteractionDiscovered: (kind, item) =>
      onInboxInteractionDiscoveredRef.current(kind, item),
    recordInboxQuestionResponse,
    errorMessage,
  });
  const pendingInteractionCount =
    devicePendingPermissions.length + devicePendingQuestions.length;
  const routeProjectId = projectIdForDeviceRoute(currentRoute, selectedDeviceId);
  const routeProjectResourceId = projectResourcesRef.current.find(
    (project) =>
      project.deviceId === selectedDeviceId &&
      (project.id === routeProjectId || project.opencodeProjectId === routeProjectId),
  )?.id || "";
  preferenceAwareProjectRef.current = Boolean(routeProjectResourceId);
  preferenceAwareProjectPathsRef.current = new Set(
    projectResourcesRef.current
      .filter((project) => project.deviceId === selectedDeviceId && project.id)
      .map((project) => project.directory),
  );
  const {
    archivedCount,
    archivedExpanded,
    archivedLoading,
    archivedSessions,
    hasOlderArchivedSessions,
    hasOlderMessages,
    hasOlderSessions,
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
    refreshModelLimits,
    refreshSessionPreferences,
    refreshProjects,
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
    refreshPendingPermissions,
    currentUserId: currentUser?.id || "",
  });
  const {
    clearDeviceWorkspaceState,
    devicesRefreshing,
    mySharedProjects,
    mySharedSessions,
    projectResources,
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
    setBusyAction,
    setSessionStatusValue,
    setSessionStatusDetailValue,
    refreshProjects,
  });
  const deviceLifecycle = useDeviceLifecycleActions({
    addNotificationHistory,
    navigateHome: () => navigate("/", { replace: true }),
    purgeDeviceData,
    refreshDevices,
    refreshMyShares,
    refreshProjectResources,
    refreshSessionResources,
  });

  useEffect(() => {
    if (devices.length > 0) {
      devicesLoadedRef.current = true;
    }
  }, [devices.length]);

  useRouteHydration({
    devices,
    devicesLoaded: devicesLoadedRef.current,
    isMobileConsole: Boolean(isMobileConsole),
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
      await refreshProjects(deviceId, options);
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
    refreshPendingPermissions,
    refreshPendingQuestions,
    refreshProjectResources,
    refreshProjects,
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
    messages,
    modelLimits,
    mySharedProjects,
    mySharedSessions,
    projectResources,
    recentIdleSessions,
    recentProjects,
    selectedDeviceId,
    selectedModelBySessionId,
    selectedSessionId,
    sessionProjectIndex,
    sessionResources,
    sessions,
    sessionStatus,
  });
  const projectStatusByPath: Record<string, ProjectCardStatus> =
    buildProjectStatusByPath(
      derived.visibleProjects,
      selectedDeviceId,
      sessionRuntimeStatusByProjectKey,
      devicePendingPermissions,
      devicePendingQuestions,
      sessionProjectIndex,
    );
  const sessionRuntimeStatuses =
    sessionRuntimeStatusByProjectKey[
      `${selectedDeviceId}:${activeDirectory || projectPathInput.trim()}`
    ] || {};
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

    const generation = ++manualProjectOpenGenerationRef.current;
    manualProjectOpenRef.current?.controller.abort();
    manualProjectOpenRef.current = null;

    const knownProject = projectResourceForDirectory(
      projectResourcesRef.current,
      deviceId,
      directory,
    );
    if (knownProject) {
      openProjectSessions(knownProject.id);
      return;
    }

    const controller = new AbortController();
    const request = {
      controller,
      deviceId,
      generation,
      pathname: location.pathname,
    };
    manualProjectOpenRef.current = request;
    const isCurrentRequest = () =>
      manualProjectOpenRef.current === request &&
      generation === manualProjectOpenGenerationRef.current &&
      !controller.signal.aborted &&
      useWebStore.getState().selectedDeviceId === deviceId &&
      pathnameRef.current === request.pathname;
    let stage = "load sessions";

    try {
      setError("");
      await loadSessions(directory, {
        activateSession: false,
        deviceId,
        signal: controller.signal,
        throwOnError: true,
      });
      if (!isCurrentRequest()) return;
      stage = "refresh project metadata";
      const resources = await refreshProjectsAndResources({
        signal: controller.signal,
        throwOnError: true,
      });
      if (!isCurrentRequest()) return;
      const project = projectResourceForDirectory(
        resources,
        deviceId,
        directory,
      );
      if (!project) {
        setError(
          `Unable to open project: no project resource was created for ${directory}`,
        );
        return;
      }
      openProjectSessions(project.id);
    } catch (err) {
      if (!isCurrentRequest() || isAbortError(err)) return;
      setError(`Unable to open project: ${stage} failed: ${errorMessage(err)}`);
    } finally {
      if (manualProjectOpenRef.current === request) {
        manualProjectOpenRef.current = null;
      }
    }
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
          projectId = knownSession.projectId || knownSession.opencodeProjectId;
          directory = knownSession.directory;
        } else {
          const session = await resolveSession(target.sessionID);
          deviceId = session.deviceId;
          projectId = session.projectId;
          directory = session.directory;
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
          sessionResource?.opencodeProjectId ||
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
        const project = await resolveProject(projectId);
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
  const { handleViewedSelectedSession, scheduleIdleMessageRefresh } =
    useIdleSessionHandling({
      activeDirectoryRef,
      clearSessionIdleNotice,
      loadMessages,
      markPinnedToCurrentPosition,
      selectedDeviceIdRef,
      selectedSessionIdRef,
      sessionsRef,
    });
  const { canPrintMessage, printMessage } = useMessagePrinting({
    activeDirectory,
    printCustomFontFamily,
    printDebugEnabled,
    printFontPreset,
    printFontSizePt,
    printMarginMm,
    projectPathInput,
    projectResourcesByDirectory: derived.projectResourcesByDirectory,
    resolveSessionTitle,
    selectedSession: derived.selectedSession,
    selectedSessionId,
    setError,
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
  const models = useModelManagement({
    activeDirectory,
    auth,
    enabled: Boolean(derived.selectedDevice),
    modelLimits,
    refreshModelLimits,
    selectedDeviceId,
    selectedSession: derived.selectedSession,
  });
  const modelOptions = mergeModels(models, modelLimits);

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
    createSession,
    regenerateSessionTitle,
    regeneratingSessionIds,
    restartCurrentServe,
  } = useSessionCommands({
    activeDirectory,
    createNotification,
    busyAction,
    canCreateSession: derived.canCreateSession,
    isMobileConsole: Boolean(isMobileConsole),
    loadSessions,
    promptWithoutSession,
    projectPathInput,
    refreshModelLimits,
    refreshProjectsAndResources,
    refreshSelectedSessionStatus,
    rememberSessionProjects,
    selectedDeviceId,
    selectedSessionId,
    selectedSessionViewOnly: derived.selectedSessionViewOnly,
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
      if (project && session.id) {
        navigate(chatPath(selectedDeviceId, project.id, session.id));
      }
    },
  });
  const { handlePromptChange, handlePromptKeyDown, sendPrompt } =
    usePromptSubmission({
      activeDirectory,
      addPendingTaskSession,
      markPendingSessionActivity: (sessionID: string) =>
        markPendingSessionActivityRef.current(sessionID),
      busyAction,
      clearPromptDraft,
      currentPromptAgent,
      projectPathInput,
      prompt,
      promptAttachments,
      resolveSessionTitle,
      scrollMessagesToEnd,
      selectedDeviceId,
      selectedPromptModel: derived.selectedPromptModel,
      selectedSession: derived.selectedSession,
      selectedSessionId,
      selectedSessionViewOnly: derived.selectedSessionViewOnly,
      sendShortcut,
      setBusyAction,
      setError,
      setPromptAttachments,
      setPromptDraft,
      setPromptWithoutSession,
      setSessionStatus,
      refreshActiveProjectSessions: (deviceId, directory) =>
        revalidateSessions(directory, { deviceId }),
      currentUserId: currentUser?.id || "",
    });
  usePromptKeyboardShortcuts({
    auth,
    changePromptAgent,
    promptInputRef,
    selectedSessionIdRef,
    setPromptDraft,
    setPromptWithoutSession,
  });
  useMessageDiagnostics({
    activeDirectory,
    activeOpencodeProjectId: derived.activeOpencodeProjectId,
    auth,
    messages,
    projectPathInput,
    selectedDeviceId,
    selectedSession: derived.selectedSession,
    selectedSessionId,
    selectedSessionTerminalError: derived.selectedSessionTerminalError,
    sessionAccessRoles: derived.sessionAccessRoles,
    sessionResources,
    sessions,
    sessionStatus,
    visibleSessions: derived.visibleSessions,
  });
  const { applyOpencodeEvent } = useOpencodeEvents({
    activeOpencodeProjectIdRef,
    activeProjectPathRef: activeDirectoryRef,
    preferenceAwareProjectRef,
    preferenceAwareProjectPathsRef,
    notifiedPermissionIdsRef,
    notifiedQuestionIdsRef,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    visibleSessionKeysRef,
    hasPendingInteractionForSession,
    logPermissionRequested,
    notifyPermissionRequested,
    notifyQuestionRequested,
    onInboxInteractionDiscovered: (kind, item) =>
      onInboxInteractionDiscoveredRef.current(kind, item),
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

  useEffect(() => {
    activeOpencodeProjectIdRef.current = derived.activeOpencodeProjectId;
  }, [derived.activeOpencodeProjectId, routeProjectResourceId]);

  useEffect(() => {
    visibleSessionKeysRef.current = new Set();
  }, [selectedDeviceId, derived.activeOpencodeProjectId]);

  useRealtimeEventStream({
    auth,
    selectedDeviceId,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    activeDirectoryRef,
    sseAuthCheckInFlightRef,
    subAgentMessageListenersRef,
    setEventState,
    applyOpencodeEvent,
    scheduleIdleMessageRefresh,
    scrollMessagesToEndIfNearBottom,
    notifyTaskCompleted,
    markPendingSessionActivity: (sessionID: string) =>
      markPendingSessionActivityRef.current(sessionID),
    refreshSelectedSessionStatus,
    refreshSelectedSessionSnapshot: async () => {
      const sessionID = selectedSessionIdRef.current;
      const directory = activeDirectoryRef.current;
      if (!sessionID || !directory) return { epoch: "", sequence: 0 };
      return loadMessages(sessionID, {
        deviceId: selectedDeviceId,
        requestDirectory: directory,
        silent: true,
        force: true,
        scrollToEnd: false,
        realtimeSnapshot: true,
      });
    },
    refreshPendingPermissions,
    refreshPendingQuestions,
    refreshDevices,
    refreshProjects,
    refreshActiveProjectSessions: (deviceId, directory) =>
      revalidateSessions(directory, { deviceId }),
    refreshSessionPreferences,
    refreshProjectResources,
    refreshSessionResources,
    refreshMyShares,
    navigateHome: () => navigate("/", { replace: true }),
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
  useEffect(() => {
    if (!isMobileConsole) return;
    if (location.pathname === inboxPath) return;
    if (!inboxPresentation.active) return;
    const currentRoute = parseRoute(location.pathname);
    const currentKey =
      currentRoute?.name === "inboxInteraction"
        ? inboxInteractionKey(
            currentRoute.kind,
            currentRoute.deviceId,
            currentRoute.interactionId,
          )
        : null;
    if (currentKey === inboxPresentation.activeKey) return;
    const stateReturnTo = (location.state as { returnTo?: unknown } | null)
      ?.returnTo;
    const stateRoute = isTrustedReturnTo(stateReturnTo)
      ? parseRoute(
          new URL(stateReturnTo as string, window.location.origin).pathname,
        )
      : null;
    const returnTo =
      stateRoute?.name !== "inboxInteraction" &&
      isTrustedReturnTo(stateReturnTo)
        ? stateReturnTo
        : location.pathname + location.search;
    const active = inboxPresentation.active;
    navigate(
      inboxInteractionPath(
        active.item.deviceId,
        active.kind,
        active.item.id,
        active.item.projectPath,
      ),
      { state: { returnTo }, replace: Boolean(currentKey) },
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

  const onProjectBack =
    currentRoute?.name === "projects" ? openDeviceList : undefined;
  const onSessionBack =
    currentRoute?.name === "sessions" || currentRoute?.name === "chat"
      ? () => openProjectList(currentRoute.deviceId)
      : undefined;

  const consoleLayoutProps = buildConsoleLayoutProps({
    abortSelectedSession,
    activeDirectory,
    busyAction,
    canCreateSession: derived.canCreateSession,
    canManageLegacyDevices: currentUser?.role === "admin",
    canShareSelectedDevice: derived.canShareSelectedDevice,
    canonicalProjectId,
    canPrintMessage,
    changePromptAgent,
    changeSessionModel,
    createSession,
    regenerateSessionTitle,
    regeneratingSessionIds,
    currentPromptAgent,
    currentSessionPermissions,
    currentSessionQuestions,
    devicePendingPermissions,
    devicePendingQuestions,
    devices,
    devicesRefreshing,
    eventState,
    handleOpenProject: (path: string) => {
      void openProjectPath(path);
    },
    onProjectBack,
    onSessionBack,
    handleProjectListMetricsChange,
    handlePromptChange,
    handlePromptKeyDown,
    handleViewedSelectedSession,
    handleVisibleSessionKeysChange,
    hasOlderMessages,
    hasOlderSessions,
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
    messages,
    messagesLoading,
    messagesRefreshing,
    messageViewport,
    modelOptions,
    olderMessagesLoading,
    olderSessionsLoading,
    openDeviceShare,
    openDeviceReassociation: deviceLifecycle.openRotate,
    openDeviceDeletion: deviceLifecycle.openDelete,
    openProjectShare,
    openSessionShare,
    printMessage,
    projectPathInput,
    projectStatusByPath,
    projectResourcesByDirectory: derived.projectResourcesByDirectory,
    projectsRefreshing,
    prompt,
    promptAttachments,
    promptInputRef,
    recentIdleProjectPaths: derived.recentIdleProjectPaths,
    recentIdleSessionIds: derived.recentIdleSessionIds,
    refreshDevices,
    refreshProjectsAndResources,
    registerSubAgentMessageListener,
    restartCurrentServe,
    scrollMessagesToEnd,
    selectDevice: openProjectList,
    selectedDevice: derived.selectedDevice,
    selectedDeviceId,
    selectedContextUsage: derived.selectedContextUsage,
    selectedModelKey: derived.selectedModelKey,
    selectedSession: derived.selectedSession,
    selectedSessionId,
    selectedSessionTerminalError: derived.selectedSessionTerminalError,
    selectedSessionTodos,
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
    setPromptAttachments,
    sharedDeviceIds: derived.sharedDeviceIds,
    visibleProjects: derived.visibleProjects,
    visibleSessions: derived.visibleSessions,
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
      onPrintMarginChange: setPrintMarginMm,
      onToastNotificationsChange: setToastNotificationsEnabled,
      opened: settingsModalOpen,
      printDebugEnabled,
      printCustomFontFamily,
      printFontPreset,
      printFontSizePt,
      printMarginMm,
      sendShortcut,
      soundAlertVolume,
      soundAlertsEnabled,
      storageBusy,
      storageStats,
      toastNotificationsEnabled,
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
    ? mobileBackRoute(currentRoute, devices.length)
    : null;

  let onMobileBackHandler: (() => void) | undefined;
  if (currentRoute && currentRoute.name === "inboxInteraction") {
    const deviceId = currentRoute.deviceId;
    const kind = currentRoute.kind;
    const interactionId = currentRoute.interactionId;
    const returnToState = (location.state as { returnTo?: unknown } | null)
      ?.returnTo;
    onMobileBackHandler = () => {
      if (
        (kind === "question" && answeringQuestionId === interactionId) ||
        (kind === "permission" &&
          approvingPermissionAction?.id === interactionId)
      )
        return;
      useWebStore
        .getState()
        .markInboxInteractionDeferred(
          inboxInteractionKey(kind, deviceId, interactionId),
        );
      if (isTrustedReturnTo(returnToState)) {
        navigate(returnToState as string);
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
    answeringQuestionId,
    approvingPermissionAction,
    currentUser,
    desktopPermission: notificationPermission,
    notificationHistory,
    notificationUnreadCount,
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
    onRejectQuestion: rejectQuestion,
    onRequestNotifications: requestNotifications,
    onRespondPermission: respondToPermission,
    onRespondQuestion: respondToQuestion,
    onSettings: () => setSettingsModalOpen(true),
    onMobileBack: onMobileBackHandler,
    mobile: Boolean(isMobileConsole),
    mobileBackVisible: !!backRoute,
    mobileTitle,
    pendingInteractionCount,
    permissions: devicePendingPermissions,
    inboxHistory: inboxHistory.filter(
      (entry) => entry.item.deviceId === selectedDeviceId,
    ),
    projectResources,
    questions: devicePendingQuestions,
    opencodeProjects: derived.visibleProjects,
    sessionProjectIndex,
    ownedProjects: derived.ownedProjectsForNavbar,
    ownedSessions: derived.ownedSessionsForNavbar,
    sharedProjects: derived.sharedProjectsForNavbar,
    sharedSessions: derived.sharedSessionsForNavbar,
  });

  const inboxProps = {
    count: pendingInteractionCount,
    questions: devicePendingQuestions,
    permissions: devicePendingPermissions,
    inboxHistory: inboxHistory.filter(
      (entry) => entry.item.deviceId === selectedDeviceId,
    ),
    projectResources,
    answeringQuestionId,
    approvingPermissionAction,
    opencodeProjects: derived.visibleProjects,
    sessionProjectIndex,
    onRespondQuestion: respondToQuestion,
    onRejectQuestion: rejectQuestion,
    onRespondPermission: respondToPermission,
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
  };

  const consoleContextValue = {
    isMobileConsole: Boolean(isMobileConsole),
    consoleLayoutProps,
    headerProps: { ...consoleHeaderProps, mobile: Boolean(isMobileConsole) },
    inboxProps,
    sharedProps,
    notificationProps,
    registerSubAgentMessageListener,
    refreshPendingPermissions,
    refreshPendingQuestions,
    selectedDeviceId,
    selectedProjectId: selectedProject?.id || canonicalProjectId,
    activeDirectory,
    inboxPresentation,
    devices,
    projectResources,
    sessionResources,
    accessResourcesReady,
  };

  return (
    <ConsoleProvider value={consoleContextValue}>
      <MobileOverlayProvider isMobile={Boolean(isMobileConsole)}>
        <AppShell header={{ height: 72 }} className="page-shell console-shell">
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
          <ConsoleHeader {...consoleHeaderProps} />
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
                  answeringQuestionId={answeringQuestionId}
                  approvingPermissionAction={approvingPermissionAction}
                  projectResources={projectResources}
                  opencodeProjects={derived.visibleProjects}
                  sessionProjectIndex={sessionProjectIndex}
                  pendingQueueCount={inboxPresentation.next.length}
                  onRespondQuestion={respondToQuestion}
                  onRejectQuestion={rejectQuestion}
                  onRespondPermission={respondToPermission}
                  onLater={() => {
                    if (inboxPresentation.active)
                      inboxPresentation.laterInteraction(
                        inboxPresentation.active,
                      );
                  }}
                  dismissDisabled={Boolean(
                    (inboxPresentation.active?.kind === "question" &&
                      answeringQuestionId ===
                        inboxPresentation.active.item.id) ||
                    (inboxPresentation.active?.kind === "permission" &&
                      approvingPermissionAction?.id ===
                        inboxPresentation.active.item.id),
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
    Record<string, import("./useOpencodeEvents").SessionStatusType>
  >,
  pendingPermissions: import("./store").PendingPermission[],
  pendingQuestions: import("./store").PendingQuestion[],
  sessionProjectIndex: Record<string, import("./store").SessionProjectInfo>,
): Record<string, ProjectCardStatus> {
  const result: Record<string, ProjectCardStatus> = {};
  for (const project of projects) {
    const status = aggregateProjectCardStatus({
      deviceId,
      projectPath: project.worktree,
      runtimeStatuses,
      pendingPermissions,
      pendingQuestions,
      sessionProjectIndex,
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
