import { notifications } from "@mantine/notifications";
import { Session, logFrontend, opencode } from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage, normalizeCreatedSession, projectName } from "./appHelpers";
import { parseModelKey } from "./modelUtils";
import { SelectedModel, useWebStore } from "./store";

type UseSessionCommandsOptions = {
  activeDirectory: string;
  addNotificationHistory: (notification: { title: string; message: string; color?: string }) => void;
  busyAction: BusyAction | null;
  canCreateSession: boolean;
  isMobileConsole: boolean;
  loadSessions: (projectPath?: string, options?: { force?: boolean }) => Promise<void>;
  promptWithoutSession: string;
  projectPathInput: string;
  refreshModelLimits: (projectPath: string) => Promise<void>;
  refreshProjectsAndResources: () => Promise<void>;
  refreshSelectedSessionStatus: (reason: string) => Promise<void>;
  rememberSessionProjects: (sessions: Session[], projectPath: string) => void;
  selectedDeviceId: string;
  selectedSessionId: string;
  selectedSessionViewOnly: boolean;
  sessions: Session[];
  setBusyAction: (action: BusyAction | null) => void;
  setError: (error: string) => void;
  setMessages: (messages: []) => void;
  setMobilePane: (pane: "devices" | "projects" | "sessions" | "messages") => void;
  setOlderMessagesAvailable: (sessionID: string, available: boolean) => void;
  setProjectSessionCache: (key: string, sessions: Session[], selectedSessionId: string, hasOlderSessions: boolean) => void;
  setPromptDraft: (sessionID: string, draft: string) => void;
  setPromptWithoutSession: (draft: string) => void;
  setSelectedSessionId: (sessionID: string) => void;
  setSelectedSessionModel: (sessionID: string, model: SelectedModel) => void;
  setSessionStatus: (status: "unknown" | "idle" | "busy" | "retry" | "attention") => void;
  setSessions: (updater: Session[] | ((current: Session[]) => Session[])) => void;
  statusRequestDirectory: () => string;
};

export function useSessionCommands({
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
}: UseSessionCommandsOptions) {
  async function abortSelectedSession() {
    if (!selectedDeviceId || !selectedSessionId || selectedSessionViewOnly || busyAction === "abortSession") return;
    setBusyAction("abortSession");
    setError("");
    try {
      await opencode(selectedDeviceId, {
        method: "POST",
        path: `/session/${selectedSessionId}/abort`,
        projectPath: statusRequestDirectory(),
      });
      await refreshSelectedSessionStatus("abort");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function restartCurrentServe() {
    const requestDirectory = activeDirectory || projectPathInput.trim();
    if (!selectedDeviceId || !requestDirectory || busyAction === "restartServe") return;
    setBusyAction("restartServe");
    setError("");
    try {
      await opencode(selectedDeviceId, {
        method: "POST",
        path: "/cm/restart",
        projectPath: requestDirectory,
      });
      addNotificationHistory({ title: "opencode serve restarted", message: projectName(requestDirectory), color: "green" });
      notifications.show({ title: "opencode serve restarted", message: projectName(requestDirectory), color: "green" });
      await Promise.all([
        loadSessions(requestDirectory, { force: true }),
        refreshProjectsAndResources(),
        refreshModelLimits(requestDirectory),
      ]);
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "opencode serve restart failed", { deviceID: selectedDeviceId, requestDirectory, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function createSession() {
    const requestDirectory = activeDirectory || projectPathInput.trim();
    if (!selectedDeviceId || !requestDirectory || !canCreateSession || busyAction === "createSession") return;
    setBusyAction("createSession");
    setError("");
    try {
      const data = await opencode<unknown>(selectedDeviceId, {
        method: "POST",
        path: "/session",
        projectPath: requestDirectory,
        body: { directory: requestDirectory },
      });
      const nextSession = normalizeCreatedSession(data, requestDirectory);
      if (!nextSession.id) throw new Error("created session response missing id");
      rememberSessionProjects([nextSession], requestDirectory);
      const nextSessions = [nextSession, ...sessions.filter((session) => session.id !== nextSession.id)];
      setSessions(nextSessions);
      setProjectSessionCache(`${selectedDeviceId}:${requestDirectory}`, nextSessions, nextSession.id, useWebStore.getState().hasOlderSessionsByProjectKey[`${selectedDeviceId}:${requestDirectory}`] || false);
      setSelectedSessionId(nextSession.id);
      if (isMobileConsole) setMobilePane("messages");
      setMessages([]);
      setSessionStatus("unknown");
      setOlderMessagesAvailable(nextSession.id, false);
      if (promptWithoutSession.trim()) {
        setPromptDraft(nextSession.id, promptWithoutSession);
        setPromptWithoutSession("");
      }
      void logFrontend("info", "frontend session created", { deviceID: selectedDeviceId, requestDirectory, sessionID: nextSession.id });
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "frontend session create failed", { deviceID: selectedDeviceId, requestDirectory, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  function changeSessionModel(nextModelKey: string | null) {
    if (!selectedSessionId || !nextModelKey) return;
    const nextModel = parseModelKey(nextModelKey);
    if (!nextModel) return;
    setSelectedSessionModel(selectedSessionId, nextModel);
    setSessions((current) => current.map((session) => session.id === selectedSessionId
      ? { ...session, model: { ...session.model, providerID: nextModel.providerID, id: nextModel.modelID, variant: session.model?.variant || "default" } }
      : session));
    void logFrontend("info", "session model selected", { sessionID: selectedSessionId, modelKey: nextModelKey });
  }

  return { abortSelectedSession, changeSessionModel, createSession, restartCurrentServe };
}
