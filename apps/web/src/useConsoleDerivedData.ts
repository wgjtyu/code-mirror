import { canOperate, effectiveAccessRole, isViewOnly } from "./accessRoles";
import { CurrentUser, Device, isValidPiSessionId, PiContextUsage, ProjectResource, ResourceAccessRole, Session, SessionResource } from "./api";
import { contextUsage, contextUsageFromPi } from "./contextUsage";
import { idleProjectActivityTimes, idleProjectPaths } from "./idleProjectPromotion";
import { sessionHasTerminalError } from "./messageUtils";
import { modelKey, sessionPromptModel } from "./modelUtils";
import { activeProjectOpencodeID, isSharedAccessRole, mergeProjectResources, mergeSessionResources } from "./resourceMerging";
import { sessionKey } from "./sessionKeys";
import { RecentIdleSession, SelectedModel, SessionProjectInfo } from "./store";

type UseConsoleDerivedDataOptions = {
  activeDirectory: string;
  currentUser: CurrentUser | null;
  devices: Device[];
  isMobileConsole: boolean;
  messages: Parameters<typeof contextUsage>[1];
  modelLimits: Parameters<typeof contextUsage>[2];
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

export function useConsoleDerivedData({
  activeDirectory,
  currentUser,
  devices,
  isMobileConsole,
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
  const selectedProjectAccessRole =
    (activeDirectory && projectResourcesByDirectory[activeDirectory]?.accessRole) ||
    recentProjects.find((project) => project.worktree === activeDirectory)?.accessRole;
  const sessionAccessRoles = [...sessions, ...sessionResources].reduce<Record<string, ResourceAccessRole>>((roles, session) => {
    const sessionDeviceId = "deviceId" in session ? session.deviceId : undefined;
    if ((!sessionDeviceId || sessionDeviceId === selectedDeviceId) && session.accessRole) roles[session.id] = session.accessRole;
    return roles;
  }, {});

  const idleProjectTimes = idleProjectActivityTimes(recentIdleSessions, sessionProjectIndex);
  const visibleProjects = mergeProjectResources(recentProjects, projectResources, selectedDeviceId);
  const activeOpencodeProjectId = activeProjectOpencodeID(visibleProjects, activeDirectory);
  const visibleSessions = mergeSessionResources(sessions, sessionResources, selectedDeviceId, activeOpencodeProjectId);
  const recentIdleSessionIds = new Set(Object.keys(recentIdleSessions));
  const recentIdleProjectPaths = idleProjectPaths(recentIdleSessions, sessionProjectIndex, visibleSessions);
  const selectedSession = visibleSessions.find((session) => session.id === selectedSessionId);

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
  const selectedSessionForContext = selectedSession && selectedPromptModel
    ? { ...selectedSession, model: { ...selectedSession.model, providerID: selectedPromptModel.providerID, id: selectedPromptModel.modelID } }
    : selectedSession;
  // Pi 会话的用量来自 bridge 事件；缺少记录时保持徽标“不可用”而不是猜测。
  const selectedPiContextUsage = isValidPiSessionId(selectedSessionId)
    ? piContextUsageBySessionKey[sessionKey(selectedDeviceId, selectedSessionId)]
    : undefined;
  const selectedContextUsage = isValidPiSessionId(selectedSessionId)
    ? (selectedPiContextUsage ? contextUsageFromPi(selectedPiContextUsage) : null)
    : contextUsage(selectedSessionForContext, messages, modelLimits);
  const selectedPiContextWindow = isValidPiSessionId(selectedSessionId) ? selectedPiContextUsage?.contextWindow : undefined;
  const selectedSessionTerminalError = sessionHasTerminalError(messages) && sessionStatus !== "busy" && sessionStatus !== "retry";

  return {
    activeOpencodeProjectId,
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
