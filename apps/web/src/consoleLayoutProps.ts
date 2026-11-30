import { RefObject } from "react";
import { ContextUsage } from "./contextUsage";
import type { PromptAttachment } from "./promptAttachments";
import { BusyAction } from "./appTypes";
import {
  Device,
  isPiProjectWorkspaceKey,
  isValidPiSessionId,
  MessageBundle,
  ModelInfo,
  PiThinkingLevel,
  DeviceProject,
  ProjectResource,
  ResourceAccessRole,
  Session,
} from "./api";
import { normalizeSessionBackend } from "./sessionBackend";
import { ConsoleLayoutProps } from "./ConsoleLayout";
import { messageGroupSegments } from "./messageRendering";
import {
  InboxHistoryItem,
  PendingPiApproval,
  PromptAgent,
  SendShortcut,
} from "./store";
import { DeletableProject, ProjectListMetrics, ShareableProject } from "./ProjectList";
import { ProjectCardStatus } from "./projectCardStatus";
import { SessionStatusDetail, SessionStatusType } from "./sessionStatus";
import { sendShortcutLabel } from "./modelUtils";
import { projectDirectoryName } from "./routes";
import type { PiModelCatalogStatus } from "./usePiModelManagement";

type UseConsoleLayoutPropsOptions = {
  abortSelectedSession: () => Promise<void> | void;
  activeDirectory: string;
  devicePendingPiApprovals: PendingPiApproval[];
  busyAction: BusyAction | null;
  canCreateSession: boolean;
  canManageLegacyDevices: boolean;
  canRestartServe: boolean;
  canShareSelectedDevice: boolean;
  canonicalProjectId: string;
  canPrintMessage: (message: MessageBundle) => boolean;
  changeSessionModel: (modelKey: string | null, thinkingLevel?: PiThinkingLevel) => void;
  compactSelectedSession: () => Promise<void> | void;
  createSession: () => Promise<void> | void;
  cloneSession: () => Promise<void> | void;
  forkSession: (messageId: string) => Promise<void> | void;
  piModelChangePending: boolean;
  regenerateSessionTitle: (session: Session) => Promise<void> | void;
  regeneratingSessionIds: Set<string>;
  inboxHistory: InboxHistoryItem[];
  devices: Device[];
  devicesRefreshing: boolean;
  eventState: "offline" | "connecting" | "live" | "reconnecting" | "syncing";
  handleOpenProject: (path: string) => void;
  onProjectBack?: () => void;
  onSessionBack?: () => void;
    sessionBackLabel?: string;
  handleProjectListMetricsChange: (metrics: ProjectListMetrics) => void;
  handlePromptChange: (prompt: string) => void;
  handlePromptKeyDown: (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ) => void;
  handleViewedSelectedSession: (
    reason: "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change",
  ) => void;
  handleVisibleSessionKeysChange: (keys: string[]) => void;
  hasOlderMessages: boolean;
  hasOlderSessions: boolean;
  incompleteActive: boolean;
  incompleteArchived: boolean;
  archivedCount: number;
  archivedSessions: Session[];
  archivedExpanded: boolean;
  archivedLoading: boolean;
  hasOlderArchivedSessions: boolean;
  isMobileConsole: boolean;
  loadMoreSessions: () => Promise<void> | void;
  loadMoreArchivedSessions: () => Promise<void> | void;
  loadOlderMessages: () => Promise<void> | void;
  loadSessions: (pathOverride?: string) => Promise<void> | void;
  loadSessionMessages: (session: Session) => void;
  onPreferenceChange?: (
    session: Session,
    state: "normal" | "starred" | "archived",
  ) => Promise<void> | void;
  preferencePendingSessionIds?: Set<string>;
  toggleArchived?: () => Promise<void> | void;
  onDeleteSession?: (session: Session) => void;
  deletePendingSessionIds?: Set<string>;
  messagesLoading: boolean;
  messagesRefreshing?: boolean;
  messageViewport: RefObject<HTMLDivElement | null>;
  modelOptions: ModelInfo[];
    modelCatalogStatus?: PiModelCatalogStatus;
  olderMessagesLoading: boolean;
  onModelPickerOpen?: () => void;
  olderSessionsLoading: boolean;
  openProjectShare: (project: ShareableProject) => void;
  openProjectDeletion: (project: DeletableProject) => void;
  openDeviceShare: () => void;
  openDeviceReassociation: (device: Device) => void;
  openDeviceDeletion: (device: Device) => void;
  openSessionShare: (session: Session) => void;
  printMessage: (message: MessageBundle, contentHTML: string) => void;
  projectPathInput: string;
  projectStatusByPath: Record<string, ProjectCardStatus>;
  projectResourcesByDirectory: Record<string, ProjectResource>;
  projectsRefreshing: boolean;
  prompt: string;
  promptAttachments: PromptAttachment[];
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  onPromptAttachmentsChange: (attachments: PromptAttachment[]) => void;
  recentIdleProjectPaths: Set<string>;
  recentIdleSessionIds: Set<string>;
  refreshDevices: () => Promise<void>;
  refreshProjectsAndResources: () => Promise<ProjectResource[]>;
  scrollMessagesToEnd: () => void;
  selectDevice: (deviceId: string) => void;
  selectedDevice?: Device;
  selectedDeviceId: string;
  selectedContextUsage: ContextUsage | null;
  selectedPiContextWindow?: number;
  selectedModelKey: string;
  selectedThinkingLevel?: PiThinkingLevel;
  selectedSession?: Session;
  selectedSessionId: string;
  selectedSessionViewOnly: boolean;
  sendPrompt: (event: React.FormEvent) => void;
  sendShortcut: SendShortcut;
  sessionAccessRoles: Record<string, ResourceAccessRole>;
  sessionRuntimeStatuses: Record<string, SessionStatusType>;
  sessionStatus: string;
  sessionStatusDetail: SessionStatusDetail;
  sessionsRefreshing: boolean;
  setDeviceModalOpen: (open: boolean) => void;
  setProjectPath: (path: string) => void;
  sharedDeviceIds: Set<string>;
  visibleProjects: DeviceProject[];
  visibleSessions: Session[];
  sessionResources: import("./api").SessionResource[];
  projectResources: ProjectResource[];
};

export function buildConsoleLayoutProps({
  abortSelectedSession,
  activeDirectory,
  busyAction,
  canCreateSession,
  canManageLegacyDevices,
  canRestartServe,
  canShareSelectedDevice,
  canonicalProjectId,
  canPrintMessage,
  changeSessionModel,
  compactSelectedSession,
  createSession,
  cloneSession,
  forkSession,
  piModelChangePending,
  regenerateSessionTitle,
  regeneratingSessionIds,
  inboxHistory,
  devices,
  devicePendingPiApprovals,
  devicesRefreshing,
  eventState,
  handleOpenProject,
  onProjectBack,
  onSessionBack,
    sessionBackLabel,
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
  isMobileConsole,
  loadMoreSessions,
  loadMoreArchivedSessions,
  loadOlderMessages,
  loadSessions,
  loadSessionMessages,
  onPreferenceChange,
  preferencePendingSessionIds,
  toggleArchived,
  onDeleteSession,
  deletePendingSessionIds,
  messagesLoading,
  messagesRefreshing,
  messageViewport,
  modelOptions,
    modelCatalogStatus,
  olderMessagesLoading,
  onModelPickerOpen,
  olderSessionsLoading,
  openProjectShare,
  openProjectDeletion,
  openDeviceShare,
  openDeviceReassociation,
  openDeviceDeletion,
  openSessionShare,
  printMessage,
  projectPathInput,
  projectStatusByPath,
  projectResourcesByDirectory,
  projectsRefreshing,
  prompt,
  promptAttachments,
  promptInputRef,
  onPromptAttachmentsChange,
  recentIdleProjectPaths,
  recentIdleSessionIds,
  refreshDevices,
  refreshProjectsAndResources,
  scrollMessagesToEnd,
  selectDevice,
  selectedDevice,
  selectedDeviceId,
  selectedContextUsage,
  selectedPiContextWindow,
  selectedModelKey,
  selectedThinkingLevel,
  selectedSession,
  selectedSessionId,
  selectedSessionViewOnly,
  sendPrompt,
  sendShortcut,
  sessionAccessRoles,
  sessionRuntimeStatuses,
  sessionStatus,
  sessionStatusDetail,
  sessionsRefreshing,
  setDeviceModalOpen,
  setProjectPath,
  sharedDeviceIds,
  visibleProjects,
  visibleSessions,
  sessionResources,
  projectResources,
}: UseConsoleLayoutPropsOptions): ConsoleLayoutProps {
  const piTextOnly = isValidPiSessionId(selectedSessionId);
  const mobileDeviceListProps = {
    devices,
    refreshing: devicesRefreshing && busyAction !== "refreshDevices",
    selectedDeviceId,
    sharedDeviceIds,
     shareDisabled: !canShareSelectedDevice,
     canManageLegacyDevices,
    onAddDevice: () => setDeviceModalOpen(true),
    onRefresh: () => refreshDevices(),
    onSelectDevice: selectDevice,
    onShareDevice: openDeviceShare,
    onReassociateDevice: openDeviceReassociation,
    onDeleteDevice: openDeviceDeletion,
  };
  const baseProjectPanelProps = {
    busy: busyAction === "loadSessions",
    canOpenPath: true,
    currentPath: projectPathInput,
    onPathChange: setProjectPath,
    onBack: onProjectBack,
    onRefreshProjects: refreshProjectsAndResources,
    onSelectProject: handleOpenProject,
    onShareProject: openProjectShare,
    onDeleteProject: openProjectDeletion,
    onProjectListMetricsChange: handleProjectListMetricsChange,
    idleProjectPaths: recentIdleProjectPaths,
    projectStatusByPath,
    projects: visibleProjects,
    refreshing: projectsRefreshing,
    projectResourcesByDirectory,
    selectedDeviceId,
    restartBusy: busyAction === "restartServe",
  };
  const sessionDirectory =
    selectedSession?.directory || activeDirectory || projectPathInput.trim();
  const sessionProject = visibleProjects.find(
    (project) => project.worktree === sessionDirectory,
  );
  const sessionProjectId =
    projectResourcesByDirectory[sessionDirectory]?.id ||
    sessionProject?.id ||
    canonicalProjectId;
  const desktopSessionTitle =
    projectResourcesByDirectory[sessionDirectory]?.title?.trim() ||
    sessionProject?.title?.trim() ||
    (sessionDirectory ? projectDirectoryName(sessionDirectory) : "Project");
  // fork/clone 会在项目下创建新会话。只读、忙或正在执行其他动作时不展示入口。
  // Pi 与 Codex 支持 fork / clone；Antigravity 不支持，入口在会话层隐藏（ADR-0163、ADR-0172）。
  const selectedBackend = normalizeSessionBackend(selectedSession?.backend);
  const branchActionAllowed =
    (selectedBackend === "pi" || selectedBackend === "codex") &&
    !selectedSessionViewOnly &&
    (busyAction === null || busyAction === "forkSession" || busyAction === "cloneSession") &&
    (sessionStatus === "idle" || sessionStatus === "unknown");

  return {
    isMobileConsole,
    mobileDeviceListProps,
    mobileProjectPanelProps: {
      ...baseProjectPanelProps,
      onOpen: (path: string) => {
        setProjectPath(path);
        void loadSessions(path);
      },
    },
    desktopProjectPanelProps: {
      ...baseProjectPanelProps,
      busy: false,
      onOpen: (path: string) => handleOpenProject(path),
      title: selectedDevice?.name || "Project",
    },
    sessionListProps: {
      activeDirectory,
      canCreateSession,
      createSessionBusy: busyAction === "createSession",
      devicePendingPiApprovals,
      loading: busyAction === "loadSessions",
      refreshing: sessionsRefreshing && busyAction !== "loadSessions",
      hasOlderSessions,
      incompleteActive,
      incompleteArchived,
      archivedCount,
      archivedSessions,
      archivedExpanded,
      archivedLoading,
      hasOlderArchivedSessions,
      olderSessionsLoading,
      onLoadMoreSessions: () => void loadMoreSessions(),
      onLoadMoreArchivedSessions: toggleArchived
        ? () => void loadMoreArchivedSessions()
        : undefined,
      onToggleArchived: toggleArchived
        ? () => void toggleArchived()
        : undefined,
      onPreferenceChange,
      preferencePendingSessionIds,
      onBack: onSessionBack,
        backLabel: sessionBackLabel,
      onLoadMessages: loadSessionMessages,
      onCreateSession: () => void createSession(),
      onShareSession: openSessionShare,
      onRegenerateSessionTitle: regenerateSessionTitle,
      regeneratingSessionIds,
      onDeleteSession,
      deletePendingSessionIds,
      onVisibleSessionKeysChange: handleVisibleSessionKeysChange,
      idleSessionIds: recentIdleSessionIds,
      selectedDevice,
      selectedSessionId,
      sessionAccessRoles,
      sessionRuntimeStatuses,
      sessions: visibleSessions,
    },
    desktopSessionTitle,
    recentDeviceSessionsProps: { deviceId: selectedDeviceId, sessionResources, projectResources, eventState, onVisibleSessionKeysChange: handleVisibleSessionKeysChange },
    chatPanelProps: {
      busy: busyAction === "sendPrompt",
      clonePending: busyAction === "cloneSession",
      approvalHistory: inboxHistory,
      contextUsage: selectedContextUsage,
      contextCompactDisabled:
        !selectedSessionId ||
        selectedSessionViewOnly ||
        sessionStatus !== "idle" ||
        busyAction !== null,
      contextCompactDisabledReason:
        selectedSessionViewOnly
          ? "View-only access."
          : sessionStatus !== "idle"
            ? "Wait for the session to become idle."
            : busyAction !== null
              ? "Another action is in progress."
              : "",
      contextCompactPending: busyAction === "compactSession",
      onCloneSession: branchActionAllowed ? () => void cloneSession() : undefined,
      onCompactContext: () => void compactSelectedSession(),
      onForkMessage: branchActionAllowed ? (messageId: string) => void forkSession(messageId) : undefined,
      branchPending: busyAction === "forkSession" || busyAction === "cloneSession",
      piContextWindow: selectedPiContextWindow,
      deviceId: selectedDeviceId,
      disabled:
        !selectedSessionId ||
        selectedSessionViewOnly ||
        piModelChangePending ||
        busyAction === "compactSession" ||
        busyAction === "forkSession" ||
        busyAction === "cloneSession" ||
        (!prompt.trim() && promptAttachments.length === 0),
      eventState,
      handlePromptKeyDown,
      // 流式消息 ID 由聊天面板按需订阅后传入，避免把消息列表放在 App 的
      // 渲染依赖里。其余入参在此绑定。
      messageBlocks: (messages: MessageBundle[], streamingMessageId: string) =>
        messageGroupSegments(
          messages,
          selectedDeviceId,
          sessionProjectId,
          sessionDirectory,
          selectedSessionId,
          streamingMessageId,
        ),
      // Every input of the bound `messageBlocks` closure above. Message cards
      // re-render when this key changes even though their messages did not.
      messageRenderContextKey: [
        selectedDeviceId,
        sessionProjectId,
        sessionDirectory,
        selectedSessionId,
      ].join("\u0000"),
      messageViewport,
      canPrintMessage,
      hasOlderMessages,
      messagesLoading,
      messagesRefreshing,
      models: modelOptions,
        modelCatalogStatus,
      thinkingLevel: piTextOnly ? selectedThinkingLevel : undefined,
      thinkingLevelEnabled: piTextOnly,
      modelSelectDisabled:
        !selectedSessionId ||
        selectedSessionViewOnly ||
        busyAction === "sendPrompt" ||
        busyAction === "compactSession" ||
        sessionStatus !== "idle" || piModelChangePending,
      modelPickerInspectable: true,
      olderMessagesLoading,
      onModelPickerOpen,
      onLoadOlderMessages: () => void loadOlderMessages(),
      onModelChange: changeSessionModel,
      onPrintMessage: printMessage,
      onPromptChange: handlePromptChange,
      onScrollMessagesToEnd: scrollMessagesToEnd,
      onViewedSelectedSession: handleViewedSelectedSession,
      onStopSession: () => void abortSelectedSession(),
      onSubmit: sendPrompt,
      onDeleteSession,
      deletePendingSessionIds,
      projectId: sessionProjectId,
      prompt,
      promptAttachments,
      promptInputRef,
      onPromptAttachmentsChange,
      readOnlyNotice: selectedSessionViewOnly
        ? "You have view-only access to this session."
        : "",
      selectedSession,
      selectedModelKey,
      sendShortcut,
      sendShortcutLabel,
      sessionStatus,
      sessionStatusDetail,
      stopSessionBusy: busyAction === "abortSession",
      stopSessionDisabled: !selectedSessionId || selectedSessionViewOnly || busyAction === "compactSession",
      isMobileConsole,
    },
  };
}
