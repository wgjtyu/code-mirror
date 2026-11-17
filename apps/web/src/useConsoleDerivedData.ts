import { useMemo } from "react";
import { canOperate, effectiveAccessRole, isViewOnly } from "./accessRoles";
import { CurrentUser, Device, isValidPiSessionId, MessageBundle, PiContextUsage, ProjectResource, ResourceAccessRole, Session, SessionResource } from "./api";
import { contextUsage, contextUsageFromPi } from "./contextUsage";
import { idleProjectActivityTimes, idleProjectPaths } from "./idleProjectPromotion";
import { sessionHasTerminalError } from "./messageUtils";
import { modelKey, sessionPromptModel } from "./modelUtils";
import { activeDeviceProjectID, isSharedAccessRole, mergeProjectResources, mergeSessionResources } from "./resourceMerging";
import { sessionKey } from "./sessionKeys";
import { RecentIdleSession, SelectedModel, SessionProjectInfo } from "./store";

type UseConsoleDerivedDataOptions = {
  activeDirectory: string;
  currentUser: CurrentUser | null;
  devices: Device[];
  isMobileConsole: boolean;
  messages: MessageBundle[];
  modelLimits: Parameters<typeof contextUsage>[1];
  mySharedProjects: ProjectResource[];
  mySharedSessions: SessionResource[];
  piContextUsageBySessionKey: Record<string, PiContextUsage>;
  projectResources: ProjectResource[];
  recentIdleSessions: Record<string, RecentIdleSession>;
  recentProjects: Parameters<typeof mergeProjectResources>[0];
  selectedDeviceId: string;
  selectedModelBySessionId: Record<string, SelectedModel>;
  selectedSessionId: string;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionResources: SessionResource[];
  sessions: Session[];
  sessionStatus: string;
};

// 派生数据会在每次 store 更新时重新计算；流式输出期间更新频率很高，所以按
// 输入切片缓存。除消息与状态外的输入都来自不可变 store 字段，可以按引用比较。
export function useConsoleDerivedData({
  activeDirectory,
  currentUser,
  devices,
  messages,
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
  sessionStatus,
}: UseConsoleDerivedDataOptions) {
  const selectedDevice = useMemo(
    () => devices.find((device) => device.id === selectedDeviceId),
    [devices, selectedDeviceId],
  );
  const canShareSelectedDevice = useMemo(
    () => Boolean(selectedDevice && currentUser && (currentUser.role === "admin" || !selectedDevice.ownerUserId || selectedDevice.ownerUserId === currentUser.id)),
    [currentUser, selectedDevice],
  );
  const sharedDeviceIds = useMemo(
    () => new Set(devices.filter((device) => device.accessRole === "viewer" || device.accessRole === "operator" || (currentUser && currentUser.role !== "admin" && device.ownerUserId && device.ownerUserId !== currentUser.id)).map((device) => device.id)),
    [currentUser, devices],
  );
  const deviceNames = useMemo(
    () => devices.reduce<Record<string, string>>((names, device) => {
      names[device.id] = device.name;
      return names;
    }, {}),
    [devices],
  );

  const sharedProjectsForNavbar = useMemo(
    () => projectResources.filter((project) => isSharedAccessRole(project.accessRole)),
    [projectResources],
  );
  const sharedSessionsForNavbar = useMemo(
    () => sessionResources.filter((session) => isSharedAccessRole(session.accessRole)),
    [sessionResources],
  );
  const ownedProjectsForNavbar = mySharedProjects;
  const ownedSessionsForNavbar = mySharedSessions;
  const projectResourcesByDirectory = useMemo(
    () => projectResources.reduce<Record<string, ProjectResource>>((resources, project) => {
      if (project.deviceId === selectedDeviceId) resources[project.directory] = project;
      return resources;
    }, {}),
    [projectResources, selectedDeviceId],
  );
  const selectedProjectAccessRole = useMemo(
    () => (activeDirectory && projectResourcesByDirectory[activeDirectory]?.accessRole) ||
      recentProjects.find((project) => project.worktree === activeDirectory)?.accessRole,
    [activeDirectory, projectResourcesByDirectory, recentProjects],
  );
  const sessionAccessRoles = useMemo(
    () => [...sessions, ...sessionResources].reduce<Record<string, ResourceAccessRole>>((roles, session) => {
      const sessionDeviceId = "deviceId" in session ? session.deviceId : undefined;
      if ((!sessionDeviceId || sessionDeviceId === selectedDeviceId) && session.accessRole) roles[session.id] = session.accessRole;
      return roles;
    }, {}),
    [selectedDeviceId, sessionResources, sessions],
  );

  const idleProjectTimes = useMemo(
    () => idleProjectActivityTimes(recentIdleSessions, sessionProjectIndex),
    [recentIdleSessions, sessionProjectIndex],
  );
  const visibleProjects = useMemo(
    () => mergeProjectResources(recentProjects, projectResources, selectedDeviceId),
    [projectResources, recentProjects, selectedDeviceId],
  );
  const activeDeviceProjectId = useMemo(
    () => activeDeviceProjectID(visibleProjects, activeDirectory),
    [activeDirectory, visibleProjects],
  );
  const visibleSessions = useMemo(
    () => mergeSessionResources(sessions, sessionResources, selectedDeviceId, activeDeviceProjectId),
    [activeDeviceProjectId, selectedDeviceId, sessionResources, sessions],
  );
  const recentIdleSessionIds = useMemo(
    () => new Set(Object.keys(recentIdleSessions)),
    [recentIdleSessions],
  );
  const recentIdleProjectPaths = useMemo(
    () => idleProjectPaths(recentIdleSessions, sessionProjectIndex, visibleSessions),
    [recentIdleSessions, sessionProjectIndex, visibleSessions],
  );
  const selectedSession = useMemo(
    () => visibleSessions.find((session) => session.id === selectedSessionId),
    [selectedSessionId, visibleSessions],
  );

  const selectedSessionAccessRole = effectiveAccessRole(selectedSession?.accessRole || sessionAccessRoles[selectedSessionId], selectedProjectAccessRole, selectedDevice?.accessRole);
  const selectedSessionViewOnly = isViewOnly(selectedSessionAccessRole);
  const activeProjectOperateRole = effectiveAccessRole(undefined, selectedProjectAccessRole, selectedDevice?.accessRole);
  const canCreateSession = Boolean(selectedDeviceId && activeDirectory && canOperate(activeProjectOperateRole));
  // Restart is device-scoped: it is driven by the selected device's own role,
  // not by the active project or session role. A legacy device with an
  // undefined accessRole remains eligible.
  const canRestartServe = Boolean(selectedDevice && canOperate(selectedDevice?.accessRole));
  const selectedPromptModel = selectedModelBySessionId[selectedSessionId]
    || (isValidPiSessionId(selectedSessionId) ? undefined : sessionPromptModel(selectedSession));
  const selectedModelKey = selectedPromptModel ? modelKey(selectedPromptModel) : "";
  const selectedSessionForContext = useMemo(
    () => (selectedSession && selectedPromptModel
      ? { ...selectedSession, model: { ...selectedSession.model, providerID: selectedPromptModel.providerID, id: selectedPromptModel.modelID } }
      : selectedSession),
    [selectedPromptModel, selectedSession],
  );
  // Pi 会话的用量来自 bridge 事件；缺少记录时保持徽标“不可用”而不是猜测。
  const selectedPiContextUsage = isValidPiSessionId(selectedSessionId)
    ? piContextUsageBySessionKey[sessionKey(selectedDeviceId, selectedSessionId)]
    : undefined;
  const selectedContextUsage = useMemo(
    () => (isValidPiSessionId(selectedSessionId)
      ? (selectedPiContextUsage ? contextUsageFromPi(selectedPiContextUsage) : null)
      : contextUsage(selectedSessionForContext, modelLimits)),
    [modelLimits, selectedPiContextUsage, selectedSessionForContext, selectedSessionId],
  );
  const selectedPiContextWindow = isValidPiSessionId(selectedSessionId) ? selectedPiContextUsage?.contextWindow : undefined;
  // 只在消息或会话状态变化时扫描最后一条 assistant 消息。
  const selectedSessionTerminalError = useMemo(
    () => sessionHasTerminalError(messages) && sessionStatus !== "busy" && sessionStatus !== "retry",
    [messages, sessionStatus],
  );

  return {
    activeDeviceProjectId,
    canCreateSession,
    canRestartServe,
    canShareSelectedDevice,
    deviceNames,
    idleProjectTimes,
    ownedProjectsForNavbar,
    ownedSessionsForNavbar,
    projectResourcesByDirectory,
    recentIdleProjectPaths,
    recentIdleSessionIds,
    selectedContextUsage,
    selectedPiContextWindow,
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
  };
}
