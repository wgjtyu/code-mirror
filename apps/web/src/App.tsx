import { useEffect, useRef, useState } from "react";
import { Outlet } from "react-router";
import {
  AppShell,
  Box,
  Loader,
  Text,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { Session } from "./api";
import { useAuth } from "./auth";
import { ConsoleProvider } from "./ConsoleContext";
import { NotificationHistoryItem, NotificationTarget, PendingQuestion, SendShortcut } from "./store";
import { pendingCountsByProject } from "./pending";
import { usePendingInteractions } from "./usePendingInteractions";
import { useOpencodeEvents } from "./useOpencodeEvents";
import { normalizePermissionList, normalizeQuestionList, normalizeSession } from "./opencodeEventParser";
import { removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";
import { useProjectSessions } from "./useProjectSessions";
import { useNotifications } from "./useNotifications";
import { BusyAction } from "./appTypes";
import { useAuthForms } from "./useAuthForms";
import { SettingsModal } from "./SettingsModal";
import { DeviceRegisterModal } from "./DeviceRegisterModal";
import { ResourceShareModal } from "./ResourceShareModal";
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
import { useMobilePaneAutoAdvance } from "./useMobilePaneAutoAdvance";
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

export { messagePrintCSS, printDocumentHeaderHTML } from "./messagePrint";

export function App() {
  const { auth, currentUser, signIn, signOut, clearLocalAuth, refreshCurrentUser } = useAuth();
  const isMobileConsole = useMediaQuery("(max-width: 48em), (max-height: 500px) and (pointer: coarse)");
  const { deviceModalOpen, error, messagesLoading, mobilePane, passwordModalOpen, settingsModalOpen, setDeviceModalOpen, setError, setMessagesLoading, setMobilePane, setPasswordModalOpen, setSettingsModalOpen } = useConsoleUiState();
  useGlobalErrorLogging();
  const {
    activeDirectory,
    addNotificationHistory,
    addPendingTaskSession,
    clearNotificationHistory,
    clearPromptDraft,
    clearSessionIdleNotice,
    desktopNotificationsEnabled,
    devices,
    messages,
    modelLimits,
    markNotificationsRead,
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
    removePendingPermission,
    removePendingQuestion,
    recordInboxPermissionResponse,
    recordInboxQuestionResponse,
    resetWorkspaceState,
    selectedDeviceId,
    selectedModelBySessionId,
    selectedSessionId,
    sendShortcut,
    sessions,
    setActiveProjectPath,
    setDesktopNotificationsEnabled,
    setDeviceProjects,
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
  const prompt = selectedSessionId ? promptDraftBySessionId[selectedSessionId] || "" : promptWithoutSession;
  const [promptAttachments, setPromptAttachments] = useState<File[]>([]);
  const { changePromptAgent, currentPromptAgent } = usePromptAgentSelection({ promptAgent, promptAgentBySessionId, selectedSessionId, setPromptAgent, setSessionPromptAgent });
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const authForms = useAuthForms({ auth, refreshCurrentUser, setBusyAction, setError, signIn });
  const { resetAuthForms, resetPasswordForm } = authForms;
  const [answeringQuestionId, setAnsweringQuestionId] = useState("");
  const [eventState, setEventState] = useState<"offline" | "connecting" | "live" | "reconnecting">("offline");
  const { handleProjectListMetricsChange, projectListMetrics } = useProjectListMetrics();
  const { sessionStatus, sessionStatusDetail, setSessionStatus, setSessionStatusDetail, setSessionStatusDetailValue, setSessionStatusValue } = useSessionStatusState();
  const { clearMessageCache, refreshStorageStats, storageBusy, storageStats } = useStorageStats({ addNotificationHistory, settingsModalOpen });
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
  } = useAppRuntimeRefs({ activeDirectory, selectedDeviceId, selectedSessionId, sessions });
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const openNotificationTargetRef = useRef<(target: NotificationTarget) => void>(() => undefined);
  const { loggedPermissionIdsRef, notifiedPermissionIdsRef, notifiedQuestionIdsRef, resolvingSessionProjectIdsRef } = useInteractionRefs();
  const sseAuthCheckInFlightRef = useRef(false);
  const { logPermissionRequested, resolveSessionTitle, resolveNotificationContext } = createSessionResolution({
    sessionsRef,
    pendingTaskSessionsRef,
    sessionResourcesRef,
    projectResourcesRef,
    loggedPermissionIdsRef,
  });
  const { registerSubAgentMessageListener, subAgentMessageListenersRef } = useSubAgentMessageListeners();
  const { approvingPermissionAction, respondToPermission } = usePermissionResponses({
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
    requestNotifications,
  } = useNotifications({
    notifiedPermissionIdsRef,
    notifiedQuestionIdsRef,
    openNotificationTarget: (target) => openNotificationTargetRef.current(target),
    resolveNotificationContext,
    resolveSessionTitle,
    scrollMessagesToEnd,
    sessionsRef,
  });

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
    recordInboxQuestionResponse,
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
    refreshPendingPermissions,
  });
  const {
    clearDeviceWorkspaceState,
    devicesRefreshing,
    goBackMobilePane,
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
    isMobileConsole,
    setBusyAction,
    setMobilePane,
    setSessionStatusValue,
    setSessionStatusDetailValue,
    refreshProjects,
  });
  const { deviceName, newDeviceId, newDeviceToken, resetRegisteredDevice, setDeviceName, submitDevice, submitLogout } = useAccountDeviceActions({
    addNotificationHistory,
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
  } = useResourceSharing({ addNotificationHistory, refreshMyShares, refreshProjectResources, refreshSessionResources });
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
    mobilePane,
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
  const { openDeviceShare, openProjectShare, openSessionResourceShare, openSessionShare } = useShareActions({
    activeDirectory,
    canShareSelectedDevice: derived.canShareSelectedDevice,
    openResourceShare,
    selectedDevice: derived.selectedDevice,
    sessionAccessRoles: derived.sessionAccessRoles,
  });
  const { handleOpenProject, loadSessionMessages, openSharedProject, openSharedSession } = useNavigationActions({
    activeDirectory,
    clearDeviceWorkspaceState,
    clearSessionIdleNotice,
    isMobileConsole,
    loadMessages,
    openProject,
    projectPathInput,
    selectedDeviceId,
    sessionAccessRoles: derived.sessionAccessRoles,
    setActiveProjectPath,
    setMobilePane,
    setProjectPath,
    setSelectedDeviceId,
  });
  async function openNotificationTarget(target: NotificationTarget) {
    if (isCurrentNotificationTarget(target, selectedDeviceIdRef.current, activeDirectoryRef.current, selectedSessionIdRef.current)) {
      if (isMobileConsole) setMobilePane("messages");
      if (target.messageID) scrollMessageIntoView(target.messageID);
      else if (!target.sessionID) scrollMessagesToEnd();
      return;
    }
    const deviceId = target.deviceId || selectedDeviceIdRef.current;
    if (target.deviceId && target.deviceId !== selectedDeviceIdRef.current) {
      clearDeviceWorkspaceState();
      setSelectedDeviceId(target.deviceId);
    }
    if (target.projectPath) await loadSessions(target.projectPath, { deviceId });
    if (target.sessionID) {
      await loadMessages(target.sessionID, { deviceId, requestDirectory: target.projectPath, scrollToEnd: !target.messageID, force: true });
    }
    if (isMobileConsole) setMobilePane("messages");
    if (target.messageID) scrollMessageIntoView(target.messageID);
    else if (!target.sessionID) scrollMessagesToEnd();
  }
  openNotificationTargetRef.current = (target) => { void openNotificationTarget(target); };
  const handleOpenNotification = (item: NotificationHistoryItem) => {
    markNotificationsRead();
    if (item.target) void openNotificationTarget(item.target);
  };
  const { handleViewedSelectedSession, scheduleIdleMessageRefresh } = useIdleSessionHandling({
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
    setSessionStatusDetail,
    hasPendingInteractionForSession,
    notifyTaskCompleted,
  });
  const selectedSessionTodos = useSelectedSessionTodos(selectedDeviceId, selectedSessionId);
  const models = useModelManagement({ activeDirectory, auth, enabled: Boolean(derived.selectedDevice), modelLimits, refreshModelLimits, selectedDeviceId, selectedSession: derived.selectedSession });
  const modelOptions = mergeModels(models, modelLimits);

  useIdleProjectPromotion({ idleProjectTimes: derived.idleProjectTimes, projectListMetrics, recentProjects, selectedDeviceId, setDeviceProjects });
  useMobilePaneAutoAdvance({ deviceCount: devices.length, isMobileConsole: Boolean(isMobileConsole), selectedDeviceId, setMobilePane });
  const { abortSelectedSession, changeSessionModel, createSession, restartCurrentServe } = useSessionCommands({
    activeDirectory,
    addNotificationHistory,
    busyAction,
    canCreateSession: derived.canCreateSession,
    isMobileConsole,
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
    setMessages,
    setMobilePane,
    setOlderMessagesAvailable,
    setProjectSessionCache,
    setPromptDraft,
    setPromptWithoutSession,
    setSelectedSessionId,
    setSelectedSessionModel,
    setSessionStatus,
    setSessions,
    statusRequestDirectory,
  });
  const { handlePromptChange, handlePromptKeyDown, sendPrompt } = usePromptSubmission({
    activeDirectory,
    addPendingTaskSession,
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

  useEffect(() => {
    activeOpencodeProjectIdRef.current = derived.activeOpencodeProjectId;
  }, [derived.activeOpencodeProjectId]);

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
    refreshSelectedSessionStatus,
    refreshPendingPermissions,
    refreshDevices,
    refreshProjectResources,
    refreshSessionResources,
    refreshMyShares,
  });
  useSessionStatusEffects({
    activeDirectory,
    auth,
    pendingTaskSessionIds,
    refreshPendingSessionStatuses,
    refreshSelectedSessionStatus,
    selectedDeviceId,
    selectedSessionId,
  });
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
        <Text c="dimmed" fw={600}>Checking control link...</Text>
      </Box>
    );
  }

  if (auth === "anonymous") {
    return <AuthPage {...authPageProps} />;
  }

  const consoleLayoutProps = buildConsoleLayoutProps({
    abortSelectedSession,
    activeDirectory,
    busyAction,
    canCreateSession: derived.canCreateSession,
    canPrintMessage,
    canShareSelectedDevice: derived.canShareSelectedDevice,
    changePromptAgent,
    changeSessionModel,
    createSession,
    currentPromptAgent,
    currentSessionPermissions,
    currentSessionQuestions,
    devicePendingPermissions,
    devicePendingQuestions,
    devices,
    devicesRefreshing,
    eventState,
    handleOpenProject,
    handleProjectListMetricsChange,
    handlePromptChange,
    handlePromptKeyDown,
    handleViewedSelectedSession,
    handleVisibleSessionKeysChange,
    hasOlderMessages,
    hasOlderSessions,
    isMobileConsole: Boolean(isMobileConsole),
    loadMoreSessions,
    loadOlderMessages,
    loadSessions,
    loadSessionMessages,
    messages,
    messagesLoading,
    messagesRefreshing,
    messageViewport,
    mobilePane,
    modelOptions,
    olderMessagesLoading,
    olderSessionsLoading,
    openDeviceShare,
    openProjectShare,
    openSessionShare,
    printMessage,
    projectPathInput,
    projectPendingCounts,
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
    selectDevice,
    selectedContextUsage: derived.selectedContextUsage,
    selectedDevice: derived.selectedDevice,
    selectedDeviceId,
    selectedModelKey: derived.selectedModelKey,
    selectedSession: derived.selectedSession,
    selectedSessionId,
    selectedSessionTerminalError: derived.selectedSessionTerminalError,
    selectedSessionTodos,
    selectedSessionViewOnly: derived.selectedSessionViewOnly,
    sendPrompt,
    sendShortcut,
    sessionAccessRoles: derived.sessionAccessRoles,
    sessionStatus,
    sessionStatusDetail,
    sessionsRefreshing,
    setDeviceModalOpen,
    setMobilePane,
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
      onClearMessageCache: () => { void clearMessageCache(); },
      onClose: () => setSettingsModalOpen(false),
      onDesktopNotificationsChange: setDesktopNotificationsEnabled,
      onRequestNotifications: requestNotifications,
      onRefreshStorageStats: () => { void refreshStorageStats(); },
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
  const consoleHeaderProps = buildConsoleHeaderProps({
    answeringQuestionId,
    approvingPermissionAction,
    currentUser,
    desktopPermission: notificationPermission,
    notificationHistory,
    notificationUnreadCount,
    onChangePassword: () => setPasswordModalOpen(true),
    onClearNotifications: clearNotificationHistory,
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
    onMobileBack: goBackMobilePane,
    mobile: Boolean(isMobileConsole),
    mobileBackVisible: derived.mobileBackVisible,
    mobileTitle: derived.mobileTitle,
    pendingInteractionCount,
    permissions: devicePendingPermissions,
    inboxHistory,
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
    inboxHistory,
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
    onOpen: markNotificationsRead,
    onOpenNotification: handleOpenNotification,
  };

  const consoleContextValue = {
    error,
    isMobileConsole: Boolean(isMobileConsole),
    consoleLayoutProps,
    headerProps: { ...consoleHeaderProps, mobile: Boolean(isMobileConsole) },
    inboxProps,
    sharedProps,
    notificationProps,
    registerSubAgentMessageListener,
    selectedDeviceId,
    activeDirectory,
  };

  return (
    <ConsoleProvider value={consoleContextValue}>
      <MobileOverlayProvider isMobile={Boolean(isMobileConsole)}>
        <AppShell header={{ height: 72 }} className="page-shell console-shell">
          <ChangePasswordModal {...changePasswordModalProps} />
          <SettingsModal {...settingsModalProps} />
          <DeviceRegisterModal {...deviceRegisterModalProps} />
          <ResourceShareModal {...resourceShareModalProps} />
          <ConsoleHeader {...consoleHeaderProps} />
          <Outlet />
        </AppShell>
      </MobileOverlayProvider>
    </ConsoleProvider>
  );
}

function scrollMessageIntoView(messageID: string) {
  window.setTimeout(() => {
    const element = Array.from(document.querySelectorAll<HTMLElement>("[data-message-id]")).find((candidate) => candidate.dataset.messageId === messageID);
    element?.scrollIntoView({ block: "center" });
  }, 0);
}

export function isCurrentNotificationTarget(target: NotificationTarget, currentDeviceId: string, currentProjectPath: string, currentSessionId: string) {
  const sameDevice = !target.deviceId || target.deviceId === currentDeviceId;
  const sameProject = !target.projectPath || target.projectPath === currentProjectPath;
  const sameSession = !target.sessionID || target.sessionID === currentSessionId;
  return sameDevice && sameProject && sameSession;
}

export { Root } from "./AppRoot";
