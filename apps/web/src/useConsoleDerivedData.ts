import { canOperate, effectiveAccessRole, isViewOnly } from "./accessRoles";
import { CurrentUser, Device, ProjectResource, ResourceAccessRole, Session, SessionResource } from "./api";
import { contextUsage } from "./contextUsage";
import { idleProjectActivityTimes, idleProjectPaths } from "./idleProjectPromotion";
import { sessionHasTerminalError } from "./messageUtils";
import { modelKey, sessionPromptModel } from "./modelUtils";
import { initialMobilePane, MobilePane, mobilePaneTitle } from "./MobileDeviceList";
import { activeProjectOpencodeID, isSharedAccessRole, mergeProjectResources, mergeSessionResources } from "./resourceMerging";
import { RecentIdleSession, SelectedModel, SessionProjectInfo } from "./store";

type UseConsoleDerivedDataOptions = {
  activeDirectory: string;
  currentUser: CurrentUser | null;
  devices: Device[];
  isMobileConsole: boolean;
  messages: Parameters<typeof contextUsage>[1];
  mobilePane: MobilePane;
  modelLimits: Parameters<typeof contextUsage>[2];
  mySharedProjects: ProjectResource[];
  mySharedSessions: SessionResource[];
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
  const selectedProjectAccessRole = (activeDirectory && projectResourcesByDirectory[activeDirectory]?.accessRole) || undefined;
  const sessionAccessRoles = sessionResources.reduce<Record<string, ResourceAccessRole>>((roles, session) => {
    if (session.deviceId === selectedDeviceId && session.accessRole) roles[session.id] = session.accessRole;
    return roles;
  }, {});

  const idleProjectTimes = idleProjectActivityTimes(recentIdleSessions, sessionProjectIndex);
  const visibleProjects = mergeProjectResources(recentProjects, projectResources, selectedDeviceId);
  const activeOpencodeProjectId = activeProjectOpencodeID(visibleProjects, activeDirectory);
  const visibleSessions = mergeSessionResources(sessions, sessionResources, selectedDeviceId, activeOpencodeProjectId);
  const recentIdleSessionIds = new Set(Object.keys(recentIdleSessions));
  const recentIdleProjectPaths = idleProjectPaths(recentIdleSessions, sessionProjectIndex, visibleSessions);
  const selectedSession = visibleSessions.find((session) => session.id === selectedSessionId);

  const selectedSessionAccessRole = effectiveAccessRole(sessionAccessRoles[selectedSessionId], selectedProjectAccessRole, selectedDevice?.accessRole);
  const selectedSessionViewOnly = isViewOnly(selectedSessionAccessRole);
  const activeProjectOperateRole = effectiveAccessRole(undefined, selectedProjectAccessRole, selectedDevice?.accessRole);
  const canCreateSession = Boolean(selectedDeviceId && activeDirectory && canOperate(activeProjectOperateRole));
  const selectedPromptModel = selectedModelBySessionId[selectedSessionId] || sessionPromptModel(selectedSession);
  const selectedModelKey = selectedPromptModel ? modelKey(selectedPromptModel) : "";
  const selectedSessionForContext = selectedSession && selectedPromptModel
    ? { ...selectedSession, model: { ...selectedSession.model, providerID: selectedPromptModel.providerID, id: selectedPromptModel.modelID } }
    : selectedSession;
  const mobileTitle = mobilePaneTitle(mobilePane, selectedDevice, activeDirectory, selectedSession);
  const mobileBackVisible = isMobileConsole && mobilePane !== initialMobilePane(devices.length);
  const selectedContextUsage = contextUsage(selectedSessionForContext, messages, modelLimits);
  const selectedSessionTerminalError = sessionHasTerminalError(messages) && sessionStatus !== "busy" && sessionStatus !== "retry";

  return {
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
  };
}
