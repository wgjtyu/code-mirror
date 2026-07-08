import { ProjectResource, ResourceAccessRole, Session, SessionResource, logFrontend } from "./api";

type LoadMessages = (sessionId?: string, options?: { deviceId?: string; requestDirectory?: string; silent?: boolean; scrollToEnd?: boolean; force?: boolean }) => Promise<void>;
type OpenProject = (path: string, options?: { deviceId?: string }) => void;

type UseNavigationActionsOptions = {
  activeDirectory: string;
  clearDeviceWorkspaceState: () => void;
  clearSessionIdleNotice: (sessionID: string) => void;
  isMobileConsole: boolean;
  loadMessages: LoadMessages;
  openProject: OpenProject;
  projectPathInput: string;
  selectedDeviceId: string;
  sessionAccessRoles: Record<string, ResourceAccessRole>;
  setActiveProjectPath: (path: string) => void;
  setMobilePane: (pane: "devices" | "projects" | "sessions" | "messages") => void;
  setProjectPath: (path: string) => void;
  setSelectedDeviceId: (deviceID: string) => void;
};

export function useNavigationActions({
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
}: UseNavigationActionsOptions) {
  function loadSessionMessages(session: Session) {
    clearSessionIdleNotice(session.id);
    void logFrontend("info", "frontend session message load requested", {
      deviceID: selectedDeviceId,
      sessionID: session.id,
      requestDirectory: session.directory || activeDirectory || projectPathInput.trim(),
      knownAccessRole: sessionAccessRoles[session.id],
    });
    if (isMobileConsole) setMobilePane("messages");
    void loadMessages(session.id, { requestDirectory: session.directory || activeDirectory || projectPathInput.trim(), scrollToEnd: true });
  }

  function handleOpenProject(projectPath: string) {
    if (isMobileConsole) setMobilePane("sessions");
    openProject(projectPath);
  }

  function openSharedProject(project: ProjectResource) {
    if (project.deviceId !== selectedDeviceId) {
      clearDeviceWorkspaceState();
      setSelectedDeviceId(project.deviceId);
    }
    if (isMobileConsole) setMobilePane("sessions");
    openProject(project.directory, { deviceId: project.deviceId });
  }

  function openSharedSession(session: SessionResource) {
    if (session.deviceId !== selectedDeviceId) {
      clearDeviceWorkspaceState();
      setSelectedDeviceId(session.deviceId);
    }
    if (session.directory) {
      setProjectPath(session.directory);
      setActiveProjectPath(session.directory);
    }
    clearSessionIdleNotice(session.id);
    if (isMobileConsole) setMobilePane("messages");
    void loadMessages(session.id, { deviceId: session.deviceId, requestDirectory: session.directory || activeDirectory || projectPathInput.trim(), scrollToEnd: true });
  }

  return { handleOpenProject, loadSessionMessages, openSharedProject, openSharedSession };
}
