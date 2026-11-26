import { notifications } from "@mantine/notifications";
import { useRef, useState } from "react";
import { CreateCloudNotification, PiThinkingLevel, Session, cancelPiChat, clonePiSession, compactPiChat, createPiSession, forkPiSession, isValidPiSessionId, logFrontend, piProjectIdFromWorkspaceKey, regeneratePiSessionName, setPiModel } from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage, normalizeCreatedSession } from "./appHelpers";
import { parseModelKey } from "./modelUtils";
import { commitPiChatHistoryResult, fetchPiChatHistoryDelta } from "./piChatCache";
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
      await cancelPiChat(selectedDeviceId, selectedSessionId);
      setSessionStatus("unknown");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function createSession(backend: string = "pi", title: string = "") {
    const requestDirectory = activeDirectory || projectPathInput.trim();
    const requestUserId = currentUserId;
    const requestIdentityGeneration = identityRef.current.generation;
    if (!selectedDeviceId || !requestDirectory || !canCreateSession || busyAction === "createSession") return;
    setBusyAction("createSession");
    setError("");
    try {
      const piProjectId = piProjectIdFromWorkspaceKey(requestDirectory);
      if (!piProjectId) throw new Error("Select a Pi project before creating a session");
      const data = {
        ...await createPiSession(selectedDeviceId, piProjectId, title || undefined, backend),
        directory: requestDirectory,
      };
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

  // adoptBranchedSession 把 fork/clone 返回的新会话加入当前缓存并选中它。
  // 调用方必须先确认用户、设备和项目仍与请求发起时一致。
  function adoptBranchedSession(nextSession: Session, requestDeviceId: string, requestDirectory: string, promptText?: string) {
    if (!nextSession.id) return;
    const store = useWebStore.getState();
    // 新会话可能还没出现在权威资源列表里，先标记为已创建，避免 404 清理。
    store.markCreatedSession(requestDeviceId, nextSession.id);
    rememberSessionProjects([nextSession], requestDirectory);
    const nextSessions = [nextSession, ...sessions.filter((session) => session.id !== nextSession.id)];
    setSessions(nextSessions);
    setProjectSessionCache(
      `${requestDeviceId}:${requestDirectory}`,
      nextSessions,
      nextSession.id,
      store.hasOlderSessionsByProjectKey[`${requestDeviceId}:${requestDirectory}`] || false,
    );
    bindSelectedSession(requestDeviceId, nextSession.id);
    setSessionStatus("unknown");
    setOlderMessagesAvailable(nextSession.id, false);
    if (promptText !== undefined) setPromptDraft(nextSession.id, promptText);
    onSessionCreated?.(nextSession);
  }

  async function forkSession(messageId: string) {
    const requestDeviceId = selectedDeviceId;
    const requestSessionId = selectedSessionId;
    const requestUserId = currentUserId;
    const requestGeneration = identityRef.current.generation;
    const requestDirectory = sessions.find((session) => session.id === requestSessionId)?.directory || activeDirectory || projectPathInput.trim();
    if (!requestDeviceId || !isValidPiSessionId(requestSessionId) || !requestDirectory || !messageId || selectedSessionViewOnly || busyAction !== null) return;
    setBusyAction("forkSession");
    setError("");
    try {
      const data = await forkPiSession(requestDeviceId, requestSessionId, messageId);
      const current = useWebStore.getState();
      if (identityRef.current.userId !== requestUserId
        || identityRef.current.generation !== requestGeneration
        || current.selectedDeviceId !== requestDeviceId
        || current.selectedSessionId !== requestSessionId
        || current.activeProjectPath !== requestDirectory) return;
      const nextSession = normalizeCreatedSession(data, requestDirectory);
      if (!nextSession.id) throw new Error("forked session response missing id");
      adoptBranchedSession(nextSession, requestDeviceId, requestDirectory, data.text);
      notifications.show({ title: "Session forked", message: nextSession.title || "New session created", color: "green" });
      void logFrontend("info", "frontend Pi session forked", { deviceID: requestDeviceId, sessionID: requestSessionId, newSessionID: nextSession.id });
    } catch (err) {
      const current = useWebStore.getState();
      if (identityRef.current.userId === requestUserId
        && identityRef.current.generation === requestGeneration
        && current.selectedDeviceId === requestDeviceId
        && current.selectedSessionId === requestSessionId) setError(errorMessage(err));
      void logFrontend("warn", "frontend Pi session fork failed", { deviceID: requestDeviceId, sessionID: requestSessionId, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function cloneSession() {
    const requestDeviceId = selectedDeviceId;
    const requestSessionId = selectedSessionId;
    const requestUserId = currentUserId;
    const requestGeneration = identityRef.current.generation;
    const requestDirectory = sessions.find((session) => session.id === requestSessionId)?.directory || activeDirectory || projectPathInput.trim();
    if (!requestDeviceId || !isValidPiSessionId(requestSessionId) || !requestDirectory || selectedSessionViewOnly || busyAction !== null) return;
    setBusyAction("cloneSession");
    setError("");
    try {
      const data = await clonePiSession(requestDeviceId, requestSessionId);
      const current = useWebStore.getState();
      if (identityRef.current.userId !== requestUserId
        || identityRef.current.generation !== requestGeneration
        || current.selectedDeviceId !== requestDeviceId
        || current.selectedSessionId !== requestSessionId
        || current.activeProjectPath !== requestDirectory) return;
      const nextSession = normalizeCreatedSession(data, requestDirectory);
      if (!nextSession.id) throw new Error("cloned session response missing id");
      adoptBranchedSession(nextSession, requestDeviceId, requestDirectory);
      notifications.show({ title: "Session cloned", message: nextSession.title || "New session created", color: "green" });
      void logFrontend("info", "frontend Pi session cloned", { deviceID: requestDeviceId, sessionID: requestSessionId, newSessionID: nextSession.id });
    } catch (err) {
      const current = useWebStore.getState();
      if (identityRef.current.userId === requestUserId
        && identityRef.current.generation === requestGeneration
        && current.selectedDeviceId === requestDeviceId
        && current.selectedSessionId === requestSessionId) setError(errorMessage(err));
      void logFrontend("warn", "frontend Pi session clone failed", { deviceID: requestDeviceId, sessionID: requestSessionId, error: errorMessage(err) });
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
      const data = await regeneratePiSessionName(selectedDeviceId, session.id);
      const nextSession: Session = { ...data, directory: requestDirectory };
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

  async function compactSelectedSession() {
    const requestDeviceId = selectedDeviceId;
    const requestSessionId = selectedSessionId;
    const requestUserId = currentUserId;
    const requestGeneration = identityRef.current.generation;
    const requestSelectionGeneration = selectedIdentityRef.current.generation;
    const requestSelectionKey = `${requestUserId}\0${requestDeviceId}\0${requestSessionId}`;
    if (!requestDeviceId || !isValidPiSessionId(requestSessionId) || selectedSessionViewOnly
      || sessionStatus !== "idle" || busyAction !== null) return;
    const store = useWebStore.getState();
    if (store.selectedDeviceId !== requestDeviceId || store.selectedSessionId !== requestSessionId) return;
    setBusyAction("compactSession");
    setError("");
    try {
      await compactPiChat(requestDeviceId, requestSessionId);
      const current = useWebStore.getState();
      if (identityRef.current.userId === requestUserId
        && identityRef.current.generation === requestGeneration
        && selectedIdentityRef.current.key === requestSelectionKey
        && selectedIdentityRef.current.generation === requestSelectionGeneration
        && current.selectedDeviceId === requestDeviceId
        && current.selectedSessionId === requestSessionId) {
        // 摘要完成后主动补齐历史，避免漏掉事件时上下文徽标停留在旧值。
        void fetchPiChatHistoryDelta(requestUserId, requestDeviceId, requestSessionId).then((loaded) => {
          if (loaded) commitPiChatHistoryResult(requestUserId, requestDeviceId, requestSessionId, loaded, { select: true });
        }).catch(() => undefined);
        notifications.show({ title: "Context compacted", message: "Older context was summarized.", color: "green" });
      }
    } catch (err) {
      const current = useWebStore.getState();
      if (identityRef.current.userId === requestUserId
        && identityRef.current.generation === requestGeneration
        && selectedIdentityRef.current.key === requestSelectionKey
        && selectedIdentityRef.current.generation === requestSelectionGeneration
        && current.selectedDeviceId === requestDeviceId
        && current.selectedSessionId === requestSessionId) setError(errorMessage(err));
      void logFrontend("warn", "frontend Pi context compaction failed", { deviceID: requestDeviceId, sessionID: requestSessionId, error: errorMessage(err) });
    } finally {
      setBusyAction(null);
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
  }

  return {
    abortSelectedSession,
    changeSessionModel,
    cloneSession,
    compactSelectedSession,
    createSession,
    forkSession,
    piModelChangePending: piModelChangesRef.current.has(selectedIdentity),
    regenerateSessionTitle,
    regeneratingSessionIds,
  };
}
