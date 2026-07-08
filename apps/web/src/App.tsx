import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppShell,
  Box,
  Loader,
  Text,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { ProjectResource, Session, SessionResource } from "./api";
import { useAuth } from "./auth";
import { PendingQuestion, PromptAgent, SendShortcut, useWebStore } from "./store";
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
import { ConsoleLayout } from "./ConsoleLayout";
import { useConsoleDerivedData } from "./useConsoleDerivedData";
import { messageBlocks } from "./messageRendering";
import { mergeModels } from "./modelUtils";
import { MobilePane } from "./MobileDeviceList";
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
import { createSessionResolution } from "./sessionResolution";
import { errorMessage, isEditableTarget, upsertSession } from "./appHelpers";

export { messagePrintCSS, printDocumentHeaderHTML } from "./messagePrint";

const EMPTY_TODOS: [] = [];

export function App() {
  const { auth, currentUser, signIn, signOut, clearLocalAuth, refreshCurrentUser } = useAuth();
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [deviceModalOpen, setDeviceModalOpen] = useState(false);
  const isMobileConsole = useMediaQuery("(max-width: 48em)");
  const [mobilePane, setMobilePane] = useState<MobilePane>("devices");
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
  const currentPromptAgent = selectedSessionId ? promptAgentBySessionId[selectedSessionId] || promptAgent : promptAgent;
  const changePromptAgent = useCallback((agent: PromptAgent) => {
    if (selectedSessionId) {
      setSessionPromptAgent(selectedSessionId, agent);
      return;
    }
    setPromptAgent(agent);
  }, [selectedSessionId, setPromptAgent, setSessionPromptAgent]);
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [messagesLoading, setMessagesLoading] = useState(false);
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
  const [answeringQuestionId, setAnsweringQuestionId] = useState("");
  const [eventState, setEventState] = useState<"offline" | "connecting" | "live" | "reconnecting">("offline");
  const { handleProjectListMetricsChange, projectListMetrics } = useProjectListMetrics();
  const { sessionStatus, sessionStatusDetail, setSessionStatus, setSessionStatusDetail, setSessionStatusDetailValue, setSessionStatusValue } = useSessionStatusState();
  const { clearMessageCache, refreshStorageStats, storageBusy, storageStats } = useStorageStats({ addNotificationHistory, settingsModalOpen });
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  const activeDirectoryRef = useRef(activeDirectory);
  const activeOpencodeProjectIdRef = useRef("");
  const selectedSessionIdRef = useRef(selectedSessionId);
  const visibleSessionKeysRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<Session[]>([]);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const notifiedPermissionIdsRef = useRef<Set<string>>(new Set());
  const notifiedQuestionIdsRef = useRef<Set<string>>(new Set());
  const loggedPermissionIdsRef = useRef<Set<string>>(new Set());
  const resolvingSessionProjectIdsRef = useRef<Set<string>>(new Set());
  const sseAuthCheckInFlightRef = useRef(false);
  const pendingTaskSessionsRef = useRef<Record<string, { title?: string; projectPath?: string; createdAt?: number }>>({});
  const sessionResourcesRef = useRef<SessionResource[]>([]);
  const projectResourcesRef = useRef<ProjectResource[]>([]);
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
  const {
    activeOpencodeProjectId,
    canCreateSession,
    canShareSelectedDevice,
    deviceNames,
    idleProjectTimes,
    mobileBackVisible,
    mobileTitle,
    ownedProjectsForNavbar,
    ownedSessionsForNavbar,
    projectResourcesByDirectory,
    recentIdleProjectPaths,
    recentIdleSessionIds,
    selectedContextUsage,
    selectedDevice,
    selectedModelKey,
    selectedPromptModel,
    selectedSession,
    selectedSessionTerminalError,
    selectedSessionViewOnly,
    sessionAccessRoles,
    sharedDeviceIds,
    sharedProjectsForNavbar,
    sharedSessionsForNavbar,
    visibleProjects,
    visibleSessions,
  } = useConsoleDerivedData({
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
    canShareSelectedDevice,
    openResourceShare,
    selectedDevice,
    sessionAccessRoles,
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
    sessionAccessRoles,
    setActiveProjectPath,
    setMobilePane,
    setProjectPath,
    setSelectedDeviceId,
  });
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
    projectResourcesByDirectory,
    resolveSessionTitle,
    selectedSession,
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
    selectedSession,
    projectPathInput,
    pendingTaskSessionIds,
    pendingTaskSessions,
    setSessionStatusDetail,
    hasPendingInteractionForSession,
    notifyTaskCompleted,
  });
  const selectedSessionTodos = useWebStore((state) => state.todosBySessionKey[`${selectedDeviceId}:${selectedSessionId}`] || EMPTY_TODOS);
  const models = useModelManagement({ activeDirectory, auth, enabled: Boolean(selectedDevice), modelLimits, refreshModelLimits, selectedDeviceId, selectedSession });
  const modelOptions = mergeModels(models, modelLimits);

  useIdleProjectPromotion({ idleProjectTimes, projectListMetrics, recentProjects, selectedDeviceId, setDeviceProjects });
  useMobilePaneAutoAdvance({ deviceCount: devices.length, isMobileConsole: Boolean(isMobileConsole), selectedDeviceId, setMobilePane });
  const { abortSelectedSession, changeSessionModel, createSession, restartCurrentServe } = useSessionCommands({
    activeDirectory,
    addNotificationHistory,
    busyAction,
    canCreateSession,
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
    selectedSessionViewOnly,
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
    selectedPromptModel,
    selectedSession,
    selectedSessionId,
    selectedSessionViewOnly,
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
    activeOpencodeProjectId,
    auth,
    messages,
    projectPathInput,
    selectedDeviceId,
    selectedSession,
    selectedSessionId,
    selectedSessionTerminalError,
    sessionAccessRoles,
    sessionResources,
    sessions,
    sessionStatus,
    visibleSessions,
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

  const handleVisibleSessionKeysChange = useCallback((keys: string[]) => {
    visibleSessionKeysRef.current = new Set(keys);
  }, []);

  useEffect(() => {
    selectedDeviceIdRef.current = selectedDeviceId;
    activeDirectoryRef.current = activeDirectory;
    activeOpencodeProjectIdRef.current = activeOpencodeProjectId;
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedDeviceId, activeDirectory, activeOpencodeProjectId, selectedSessionId]);

  useEffect(() => {
    visibleSessionKeysRef.current = new Set();
  }, [selectedDeviceId, activeOpencodeProjectId]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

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

  const consoleLayoutProps = buildConsoleLayoutProps({
    abortSelectedSession,
    activeDirectory,
    busyAction,
    canCreateSession,
    canPrintMessage,
    canShareSelectedDevice,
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
    projectResourcesByDirectory,
    projectsRefreshing,
    prompt,
    promptAttachments,
    promptInputRef,
    recentIdleProjectPaths,
    recentIdleSessionIds,
    refreshDevices,
    refreshProjectsAndResources,
    registerSubAgentMessageListener,
    restartCurrentServe,
    scrollMessagesToEnd,
    selectDevice,
    selectedContextUsage,
    selectedDevice,
    selectedDeviceId,
    selectedModelKey,
    selectedSession,
    selectedSessionId,
    selectedSessionTerminalError,
    selectedSessionTodos,
    selectedSessionViewOnly,
    sendPrompt,
    sendShortcut,
    sessionAccessRoles,
    sessionStatus,
    sessionStatusDetail,
    sessionsRefreshing,
    setDeviceModalOpen,
    setMobilePane,
    setProjectPath,
    setPromptAttachments,
    sharedDeviceIds,
    visibleProjects,
    visibleSessions,
  });

  return (
    <AppShell header={{ height: 72 }} className="page-shell console-shell">
      <ChangePasswordModal
        changingPassword={changingPassword}
        confirmPassword={confirmPassword}
        currentPassword={currentPassword}
        newPassword={newPassword}
        onClose={() => setPasswordModalOpen(false)}
        opened={passwordModalOpen}
        passwordError={passwordError}
        resetPasswordForm={resetPasswordForm}
        setConfirmPassword={setConfirmPassword}
        setCurrentPassword={setCurrentPassword}
        setNewPassword={setNewPassword}
        submitPasswordChange={submitPasswordChange}
      />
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
      <ConsoleLayout
        {...consoleLayoutProps}
        error={error}
      />
    </AppShell>
  );
}

export { Root } from "./AppRoot";
