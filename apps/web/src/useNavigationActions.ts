import { useNavigate } from "react-router";
import { ProjectResource, ResourceAccessRole, Session, SessionResource, logFrontend } from "./api";
import { chatPath, deviceListPath, projectListPath, sessionListPath } from "./routes";

type UseNavigationActionsOptions = {
  activeDirectory: string;
  clearSessionIdleNotice: (sessionID: string) => void;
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
  projectPathInput,
  selectedDeviceId,
  sessionAccessRoles,
  setActiveProjectPath,
  setProjectPath,
  bindSelectedSession,
}: UseNavigationActionsOptions) {
  const navigate = useNavigate();

  function loadSessionMessages(session: Session, projectId: string) {
    const requestDirectory = session.directory || activeDirectory || projectPathInput.trim();
    void logFrontend("info", "frontend session message load requested", {
      deviceID: selectedDeviceId,
      sessionID: session.id,
      requestDirectory,
      knownAccessRole: sessionAccessRoles[session.id],
    });
    if (projectId) {
      clearSessionIdleNotice(session.id);
      bindSelectedSession(selectedDeviceId, session.id);
      navigate(chatPath(selectedDeviceId, projectId, session.id));
    }
  }

  function openProjectSessions(projectId: string) {
    if (projectId) {
      navigate(sessionListPath(selectedDeviceId, projectId));
    }
  }

  function openSharedProject(project: ProjectResource) {
    setProjectPath(project.directory);
    setActiveProjectPath(project.directory);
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

  function openProjectList(deviceId: string) {
    navigate(projectListPath(deviceId));
  }

  function openDeviceList() {
    navigate(deviceListPath);
  }

  return { loadSessionMessages, openDeviceList, openProjectList, openProjectSessions, openSharedProject, openSharedSession };
}
