import { notifications } from "@mantine/notifications";
import { useRef, useState } from "react";
import { CreateCloudNotification, PiThinkingLevel, Session, cancelPiChat, createPiSession, isValidPiSessionId, logFrontend, opencode, piProjectIdFromWorkspaceKey, regeneratePiSessionName, setPiModel } from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage, normalizeCreatedSession } from "./appHelpers";
import { normalizeSession } from "./opencodeEventParser";
import { parseModelKey } from "./modelUtils";
import { SelectedModel, useWebStore } from "./store";

type UseSessionCommandsOptions = {
  activeDirectory: string;
  createNotification?: (notification: CreateCloudNotification) => Promise<void>;
  busyAction: BusyAction | null;
  canCreateSession: boolean;
  currentUserId: string;
  deviceName?: string;
  isMobileConsole: boolean;
  loadSessions: (projectPath?: string, options?: { force?: boolean; throwOnError?: boolean }) => Promise<void>;
  promptWithoutSession: string;
  projectPathInput: string;
  refreshModelLimits: (projectPath: string) => Promise<void>;
  refreshProjectsAndResources: () => Promise<unknown>;
  refreshSelectedSessionStatus: (reason: string) => Promise<void>;
  rememberSessionProjects: (sessions: Session[], projectPath: string) => void;
  selectedDeviceId: string;
  selectedSessionId: string;
  selectedSessionViewOnly: boolean;
  sessionStatus: string;
  sessions: Session[];
  setBusyAction: (action: BusyAction | null) => void;
  setError: (error: string) => void;
  setOlderMessagesAvailable: (sessionID: string, available: boolean) => void;
  setProjectSessionCache: (key: string, sessions: Session[], selectedSessionId: string, hasOlderSessions: boolean) => void;
  setPromptDraft: (sessionID: string, draft: string) => void;
  setPromptWithoutSession: (draft: string) => void;
  bindSelectedSession: (deviceId: string, sessionID: string) => void;
  setSelectedSessionModel: (sessionID: string, model: SelectedModel) => void;
  setSessionStatus: (status: "unknown" | "idle" | "busy" | "retry" | "attention") => void;
  setSessions: (updater: Session[] | ((current: Session[]) => Session[])) => void;
  statusRequestDirectory: () => string;
  onSessionCreated?: (session: Session) => void;
};

export function useSessionCommands({
  activeDirectory,
  createNotification = async () => undefined,
  busyAction,
  canCreateSession,
  currentUserId,
  deviceName,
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
  sessionStatus,
  sessions,
  setBusyAction,
  setError,
  setOlderMessagesAvailable,
  setProjectSessionCache,
  setPromptDraft,
  setPromptWithoutSession,
  bindSelectedSession,
  setSelectedSessionModel,
  setSessionStatus,
  setSessions,
  statusRequestDirectory,
  onSessionCreated,
}: UseSessionCommandsOptions) {
  const identityRef = useRef({ userId: currentUserId, generation: 0 });
  if (identityRef.current.userId !== currentUserId) {
    identityRef.current = { userId: currentUserId, generation: identityRef.current.generation + 1 };
  }
  const selectedIdentity = `${currentUserId}\0${selectedDeviceId}\0${selectedSessionId}`;
  const selectedIdentityRef = useRef({ key: selectedIdentity, generation: 0 });
  if (selectedIdentityRef.current.key !== selectedIdentity) {
    selectedIdentityRef.current = { key: selectedIdentity, generation: selectedIdentityRef.current.generation + 1 };
  }
  const [regeneratingSessionIds, setRegeneratingSessionIds] = useState<Set<string>>(new Set());
  const regeneratingSessionIdsRef = useRef(new Set<string>());
  const [, setPiModelChangesRevision] = useState(0);
  const piModelChangesRef = useRef(new Set<string>());
  async function abortSelectedSession() {
    if (!selectedDeviceId || !selectedSessionId || selectedSessionViewOnly || busyAction === "abortSession") return;
    setBusyAction("abortSession");
    setError("");
    try {
      const piSession = isValidPiSessionId(selectedSessionId);
      if (piSession) {
        await cancelPiChat(selectedDeviceId, selectedSessionId);
      } else {
        await opencode(selectedDeviceId, {
          method: "POST",
          path: `/session/${selectedSessionId}/abort`,
          projectPath: statusRequestDirectory(),
        });
      }
      if (piSession) {
        setSessionStatus("unknown");
      } else {
        await refreshSelectedSessionStatus("abort");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function restartCurrentServe() {
    const deviceId = selectedDeviceId;
    if (!deviceId || busyAction === "restartServe") return;
    setBusyAction("restartServe");
    setError("");
    try {
      await opencode(deviceId, { method: "POST", path: "/cm/restart" });
      void createNotification({ sourceKey: `restart:${deviceId}:${Date.now()}`, kind: "success", title: "opencode serve restarted", message: deviceName || "device", color: "green", target: { deviceId } });
      await refreshProjectsAndResources();
      // The serve restart is device-scoped. Only refresh the current-project
      // sessions and model limits if the user is still viewing the same
      // device/project; otherwise the completion must not touch navigation.
      const requestDirectory = activeDirectory || projectPathInput.trim();
      const store = useWebStore.getState();
      if (requestDirectory && store.selectedDeviceId === deviceId && store.activeProjectPath === requestDirectory) {
        await Promise.all([
          loadSessions(requestDirectory, { force: true }),
          refreshModelLimits(requestDirectory),
        ]);
      }
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "opencode serve restart failed", { deviceID: deviceId, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function createSession() {
    const requestDirectory = activeDirectory || projectPathInput.trim();
    const requestUserId = currentUserId;
    const requestIdentityGeneration = identityRef.current.generation;
    if (!selectedDeviceId || !requestDirectory || !canCreateSession || busyAction === "createSession") return;
    setBusyAction("createSession");
    setError("");
    try {
      const piProjectId = piProjectIdFromWorkspaceKey(requestDirectory);
      const data = piProjectId
        ? {
            ...await createPiSession(selectedDeviceId, piProjectId),
            directory: requestDirectory,
          }
        : await opencode<unknown>(selectedDeviceId, {
            method: "POST",
            path: "/session",
            projectPath: requestDirectory,
            body: { directory: requestDirectory },
          });
      const current = useWebStore.getState();
      if (identityRef.current.userId !== requestUserId || identityRef.current.generation !== requestIdentityGeneration || current.selectedDeviceId !== selectedDeviceId || current.activeProjectPath !== requestDirectory) return;
      const nextSession = normalizeCreatedSession(data, requestDirectory);
      if (!nextSession.id) throw new Error("created session response missing id");
      // This tab created the session and is waiting for the authoritative
      // resource list to acknowledge it. A definitive 404/403 while it
      // propagates must not purge it; a persisted selection never gets this
      // mark, so a now-revoked deep link still purges/tombstones/broadcasts.
      useWebStore.getState().markCreatedSession(selectedDeviceId, nextSession.id);
      rememberSessionProjects([nextSession], requestDirectory);
      const nextSessions = [nextSession, ...sessions.filter((session) => session.id !== nextSession.id)];
      setSessions(nextSessions);
      setProjectSessionCache(`${selectedDeviceId}:${requestDirectory}`, nextSessions, nextSession.id, useWebStore.getState().hasOlderSessionsByProjectKey[`${selectedDeviceId}:${requestDirectory}`] || false);
      bindSelectedSession(selectedDeviceId, nextSession.id);
      setSessionStatus("unknown");
      setOlderMessagesAvailable(nextSession.id, false);
      if (promptWithoutSession.trim()) {
        setPromptDraft(nextSession.id, promptWithoutSession);
        setPromptWithoutSession("");
      }
      void logFrontend("info", "frontend session created", { deviceID: selectedDeviceId, requestDirectory, sessionID: nextSession.id });
      if (onSessionCreated) {
        onSessionCreated(nextSession);
      }
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "frontend session create failed", { deviceID: selectedDeviceId, requestDirectory, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function regenerateSessionTitle(session: Session) {
    if (!selectedDeviceId || !session.id || regeneratingSessionIdsRef.current.has(session.id)) return;
    const requestDirectory = session.directory || activeDirectory || projectPathInput.trim();
    if (!requestDirectory) return;
    const requestDeviceId = selectedDeviceId;
    const requestKey = `${requestDeviceId}:${requestDirectory}`;
    const requestSessions = sessions;
    regeneratingSessionIdsRef.current.add(session.id);
    setRegeneratingSessionIds(new Set(regeneratingSessionIdsRef.current));
    setError("");
    try {
      const piSession = isValidPiSessionId(session.id);
      let nextSession: Session;
      if (piSession) {
        const data = await regeneratePiSessionName(selectedDeviceId, session.id);
        nextSession = { ...data, directory: requestDirectory };
      } else {
        const data = await opencode<unknown>(selectedDeviceId, {
          method: "POST",
          path: `/session/${encodeURIComponent(session.id)}/title/regenerate`,
          projectPath: requestDirectory,
        });
        nextSession = normalizeSession(data as Record<string, unknown>);
      }
      if (!nextSession.id || !nextSession.title) throw new Error("regenerated session response missing id or title");
      rememberSessionProjects([nextSession], requestDirectory);
      const store = useWebStore.getState();
      const currentRequestSessions = store.sessionsByProjectKey[requestKey] || [];
      const fallbackSessions = requestSessions.filter((current) => !current.directory || current.directory === requestDirectory);
      const baseSessions = currentRequestSessions.length > 0 ? currentRequestSessions : (
        store.selectedDeviceId === requestDeviceId && store.activeProjectPath === requestDirectory ? store.sessions : fallbackSessions
      );
      const nextSessions = baseSessions.map((current) => current.id === nextSession.id ? { ...current, ...nextSession } : current);
      const isCurrentRequest = store.selectedDeviceId === requestDeviceId && store.activeProjectPath === requestDirectory;
      if (isCurrentRequest) setSessions((current) => current.map((currentSession) => currentSession.id === nextSession.id ? { ...currentSession, ...nextSession } : currentSession));
      setProjectSessionCache(requestKey, nextSessions, store.selectedSessionIdByProjectKey[requestKey] || selectedSessionId, store.hasOlderSessionsByProjectKey[requestKey] || false);
      notifications.show({ title: "Session name regenerated", message: nextSession.title, color: "green" });
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "session title regeneration failed", { deviceID: selectedDeviceId, sessionID: session.id, error: errorMessage(err) });
    } finally {
      regeneratingSessionIdsRef.current.delete(session.id);
      setRegeneratingSessionIds(new Set(regeneratingSessionIdsRef.current));
    }
  }

  function changeSessionModel(nextModelKey: string | null, thinkingLevel: PiThinkingLevel = "medium") {
    if (!selectedSessionId || !nextModelKey) return;
    const nextModel = parseModelKey(nextModelKey);
    if (!nextModel) return;
    if (isValidPiSessionId(selectedSessionId)) {
      const requestDeviceId = selectedDeviceId;
      const requestSessionId = selectedSessionId;
      const requestUserId = currentUserId;
      const requestGeneration = identityRef.current.generation;
      const requestSelectionGeneration = selectedIdentityRef.current.generation;
      const requestKey = `${requestUserId}\0${requestDeviceId}\0${requestSessionId}`;
      const store = useWebStore.getState();
      if (!requestDeviceId || selectedSessionViewOnly || sessionStatus !== "idle"
        || store.selectedDeviceId !== requestDeviceId || store.selectedSessionId !== requestSessionId
        || piModelChangesRef.current.has(requestKey)) return;

      piModelChangesRef.current.add(requestKey);
      setPiModelChangesRevision((revision) => revision + 1);
      setError("");
      void (async () => {
        try {
          const selected = await setPiModel(
            requestDeviceId,
            requestSessionId,
            nextModel.providerID,
            nextModel.modelID,
            thinkingLevel,
          );
          const current = useWebStore.getState();
          if (identityRef.current.userId !== requestUserId
            || identityRef.current.generation !== requestGeneration
            || selectedIdentityRef.current.key !== requestKey
            || selectedIdentityRef.current.generation !== requestSelectionGeneration
            || current.selectedDeviceId !== requestDeviceId
            || current.selectedSessionId !== requestSessionId) return;
          const authoritativeModel = { providerID: selected.providerId, modelID: selected.modelId, thinkingLevel: selected.thinkingLevel || thinkingLevel };
          setSelectedSessionModel(requestSessionId, authoritativeModel);
          setSessions((sessions) => sessions.map((session) => session.id === requestSessionId
            ? { ...session, model: { ...session.model, providerID: authoritativeModel.providerID, id: authoritativeModel.modelID, variant: session.model?.variant || "default" } }
            : session));
          void logFrontend("info", "Pi session model selected", { sessionID: requestSessionId, modelKey: `${authoritativeModel.providerID}/${authoritativeModel.modelID}` });
        } catch (err) {
          const current = useWebStore.getState();
          if (identityRef.current.userId === requestUserId
            && identityRef.current.generation === requestGeneration
            && selectedIdentityRef.current.key === requestKey
            && selectedIdentityRef.current.generation === requestSelectionGeneration
            && current.selectedDeviceId === requestDeviceId
            && current.selectedSessionId === requestSessionId) setError(errorMessage(err));
        } finally {
          piModelChangesRef.current.delete(requestKey);
          setPiModelChangesRevision((revision) => revision + 1);
        }
      })();
      return;
    }
    setSelectedSessionModel(selectedSessionId, nextModel);
    setSessions((current) => current.map((session) => session.id === selectedSessionId
      ? { ...session, model: { ...session.model, providerID: nextModel.providerID, id: nextModel.modelID, variant: session.model?.variant || "default" } }
      : session));
    void logFrontend("info", "session model selected", { sessionID: selectedSessionId, modelKey: nextModelKey });
  }

  return {
    abortSelectedSession,
    changeSessionModel,
    createSession,
    piModelChangePending: piModelChangesRef.current.has(selectedIdentity),
    regenerateSessionTitle,
    regeneratingSessionIds,
    restartCurrentServe,
  };
}
