import { useNavigate } from "react-router";
import { ProjectResource, ResourceAccessRole, Session, SessionResource, logFrontend } from "./api";
import { chatPath, projectListPath, sessionListPath } from "./routes";

type OpenProject = (path: string, options?: { deviceId?: string }) => void;

type UseNavigationActionsOptions = {
  activeDirectory: string;
  clearSessionIdleNotice: (sessionID: string) => void;
  isMobileConsole: boolean;
  openProject: OpenProject;
  projectPathInput: string;
  selectedDeviceId: string;
  sessionAccessRoles: Record<string, ResourceAccessRole>;
  setActiveProjectPath: (path: string) => void;
  setProjectPath: (path: string) => void;
  bindSelectedSession: (deviceId: string, sessionId: string) => void;
};

export function useNavigationActions({
  activeDirectory,
  clearSessionIdleNotice,
  openProject,
  projectPathInput,
  selectedDeviceId,
  sessionAccessRoles,
  setActiveProjectPath,
  setProjectPath,
  bindSelectedSession,
}: UseNavigationActionsOptions) {
  const navigate = useNavigate();

  function loadSessionMessages(session: Session, projectId: string) {
    clearSessionIdleNotice(session.id);
    bindSelectedSession(selectedDeviceId, session.id);
    const requestDirectory = session.directory || activeDirectory || projectPathInput.trim();
    void logFrontend("info", "frontend session message load requested", {
      deviceID: selectedDeviceId,
      sessionID: session.id,
      requestDirectory,
      knownAccessRole: sessionAccessRoles[session.id],
    });
    if (projectId) {
      navigate(chatPath(selectedDeviceId, projectId, session.id));
    }
  }

  function handleOpenProject(projectPath: string, projectId: string) {
    openProject(projectPath);
    if (projectId) {
      navigate(sessionListPath(selectedDeviceId, projectId));
    }
  }

  function handleSelectDevice(deviceId: string) {
    navigate(projectListPath(deviceId));
  }

  function openSharedProject(project: ProjectResource) {
    setProjectPath(project.directory);
    setActiveProjectPath(project.directory);
    openProject(project.directory, { deviceId: project.deviceId });
    navigate(sessionListPath(project.deviceId, project.id));
  }

  function openSharedSession(session: SessionResource) {
    if (session.directory) {
      setProjectPath(session.directory);
      setActiveProjectPath(session.directory);
    }
    clearSessionIdleNotice(session.id);
    bindSelectedSession(session.deviceId, session.id);
    const projectId = session.projectId || "";
    navigate(chatPath(session.deviceId, projectId, session.id));
  }

  function goToSessionsList(deviceId: string, projectId: string) {
    navigate(sessionListPath(deviceId, projectId));
  }

  function goToProjectList(deviceId: string) {
    navigate(projectListPath(deviceId));
  }

  return { handleOpenProject, handleSelectDevice, loadSessionMessages, openSharedProject, openSharedSession, goToSessionsList, goToProjectList };
}
