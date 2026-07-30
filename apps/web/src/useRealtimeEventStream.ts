import { MutableRefObject, useEffect, useRef } from "react";
import { logFrontend, me, opencodeEventsURL, opencodeEventsWSURL } from "./api";
import { decodeOpencodeWSMessage, dispatchSubAgentMessageEvent, errorMessage } from "./appHelpers";
import { opencodeEventSessionID, parseOpencodeEvent } from "./opencodeEventParser";
import { SubAgentMessageListener } from "./messageRendering";
import { OpencodeEvent } from "./useOpencodeEvents";
import { useWebStore } from "./store";

type UseRealtimeEventStreamOptions = {
  auth: string;
  selectedDeviceId: string;
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  activeDirectoryRef: MutableRefObject<string>;
  sseAuthCheckInFlightRef: MutableRefObject<boolean>;
  subAgentMessageListenersRef: MutableRefObject<Map<string, Set<SubAgentMessageListener>>>;
  setEventState: (state: "offline" | "connecting" | "live" | "reconnecting") => void;
  applyOpencodeEvent: (event: OpencodeEvent) => void;
  scheduleIdleMessageRefresh: (event: OpencodeEvent) => void;
  scrollMessagesToEndIfNearBottom: () => void;
  notifyTaskCompleted: (sessionID: string) => void;
  refreshSelectedSessionStatus: (reason: string) => Promise<void>;
  markPendingSessionActivity: (sessionID: string) => void;
  refreshPendingPermissions: () => Promise<boolean>;
  refreshPendingQuestions: (reason?: string) => Promise<boolean>;
  refreshDevices: (options: { silent?: boolean }) => Promise<void>;
  refreshProjects: () => Promise<void>;
  refreshActiveProjectSessions: (deviceId: string, directory: string) => Promise<void>;
  refreshSessionPreferences: (deviceId: string, projectId: string, revision: number) => Promise<void>;
  refreshProjectResources: () => Promise<unknown>;
  refreshSessionResources: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
  navigateHome: () => void;
};

export function createSerializedFrameQueue<T>(
  isCancelled: () => boolean,
  apply: (value: T) => Promise<void> | void,
  onError: (error: unknown) => void,
) {
  let tail = Promise.resolve();
  return function enqueueFrame(decode: () => Promise<T> | T, isCurrent: () => boolean = () => true) {
    tail = tail.then(async () => {
      if (isCancelled() || !isCurrent()) return;
      const value = await decode();
      if (isCancelled() || !isCurrent()) return;
      await apply(value);
    }).catch(onError);
  };
}

export function useRealtimeEventStream({
  auth,
  selectedDeviceId,
  selectedDeviceIdRef,
  selectedSessionIdRef,
  activeDirectoryRef,
  sseAuthCheckInFlightRef,
  subAgentMessageListenersRef,
  setEventState,
  applyOpencodeEvent,
  scheduleIdleMessageRefresh,
  scrollMessagesToEndIfNearBottom,
  notifyTaskCompleted,
  refreshSelectedSessionStatus,
  markPendingSessionActivity,
  refreshPendingPermissions,
  refreshPendingQuestions,
  refreshDevices,
  refreshProjects,
  refreshActiveProjectSessions,
  refreshSessionPreferences,
  refreshProjectResources,
  refreshSessionResources,
  refreshMyShares,
  navigateHome,
}: UseRealtimeEventStreamOptions) {
  const refreshSelectedSessionStatusRef = useRef(refreshSelectedSessionStatus);
  const refreshPendingPermissionsRef = useRef(refreshPendingPermissions);
  const refreshPendingQuestionsRef = useRef(refreshPendingQuestions);
  const refreshDevicesRef = useRef(refreshDevices);
  const refreshProjectsRef = useRef(refreshProjects);
  const refreshActiveProjectSessionsRef = useRef(refreshActiveProjectSessions);
  const refreshSessionPreferencesRef = useRef(refreshSessionPreferences);
  const refreshProjectResourcesRef = useRef(refreshProjectResources);
  const refreshSessionResourcesRef = useRef(refreshSessionResources);
  const refreshMySharesRef = useRef(refreshMyShares);

  refreshSelectedSessionStatusRef.current = refreshSelectedSessionStatus;
  refreshPendingPermissionsRef.current = refreshPendingPermissions;
  refreshPendingQuestionsRef.current = refreshPendingQuestions;
  refreshDevicesRef.current = refreshDevices;
  refreshProjectsRef.current = refreshProjects;
  refreshActiveProjectSessionsRef.current = refreshActiveProjectSessions;
  refreshSessionPreferencesRef.current = refreshSessionPreferences;
  refreshProjectResourcesRef.current = refreshProjectResources;
  refreshSessionResourcesRef.current = refreshSessionResources;
  refreshMySharesRef.current = refreshMyShares;

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) {
      setEventState("offline");
      return;
    }
    setEventState("connecting");
    let cancelled = false;
    let source: EventSource | undefined;
    let socket: WebSocket | undefined;
    let fallbackStarted = false;
    let hasOpened = false;
    let sessionRefreshInFlight: Promise<void> | undefined;
    let lastEventAt = Date.now();
    const touchEventStream = () => {
      lastEventAt = Date.now();
    };
    const refreshRealtimeState = (reason: string) => {
      void refreshSelectedSessionStatusRef.current(reason);
      void refreshPendingPermissionsRef.current();
      void refreshPendingQuestionsRef.current(reason);
      void refreshProjectsRef.current();
    };
    const refreshSessionsAfterReconnect = () => {
      const activeDirectory = activeDirectoryRef.current;
      if (!activeDirectory || sessionRefreshInFlight) return;
      const refresh = Promise.resolve()
        .then(() => refreshActiveProjectSessionsRef.current(selectedDeviceId, activeDirectory))
        .catch((err) => {
          void logFrontend("warn", "active project sessions reconnect refresh failed", {
            deviceId: selectedDeviceId,
            directory: activeDirectory,
            message: errorMessage(err),
          });
        })
        .finally(() => {
          if (sessionRefreshInFlight === refresh) sessionRefreshInFlight = undefined;
        });
      sessionRefreshInFlight = refresh;
    };
    const handleStreamOpen = () => {
      touchEventStream();
      setEventState("live");
      refreshRealtimeState("event-open");
      if (hasOpened) refreshSessionsAfterReconnect();
      hasOpened = true;
    };
    const handleOpencodeEventData = async (data: string) => {
      if (!data) return;
      const earlySessionID = opencodeEventSessionID(data);
      const opencodeEvent = await parseOpencodeEvent(data).catch((err) => {
        void logFrontend("warn", "opencode event decode failed", { deviceId: selectedDeviceId, message: errorMessage(err) });
        return null;
      });
      if (cancelled) return;
      if (!opencodeEvent) return;
      const eventDeviceId = opencodeEvent.deviceId;
      if (earlySessionID) markPendingSessionActivity(earlySessionID);
      opencodeEvent.deviceId ||= selectedDeviceId;
      if (opencodeEvent.sessionID && opencodeEvent.sessionID !== earlySessionID) markPendingSessionActivity(opencodeEvent.sessionID);
      if (opencodeEvent.type === "agent_offline" || opencodeEvent.type === "event_subscribe_failed") {
        setEventState("reconnecting");
        void logFrontend("warn", "opencode events agent offline", { deviceId: selectedDeviceId, event: opencodeEvent.type });
        return;
      }
      setEventState("live");
      if (opencodeEvent.type === "session_preferences_changed") {
        const deviceId = eventDeviceId || selectedDeviceId;
        const projectId = opencodeEvent.projectID || "";
        const revision = opencodeEvent.preferenceRevision;
        if (deviceId !== selectedDeviceId || !projectId || revision === undefined) return;
        void refreshSessionPreferencesRef.current(deviceId, projectId, revision);
        return;
      }
      if (opencodeEvent.type === "resource_grants_changed") {
        const affectedDeviceId = opencodeEvent.deviceId || selectedDeviceId;
        void logFrontend("info", "resource grants changed from realtime", { deviceId: affectedDeviceId, action: opencodeEvent.action });
        if (opencodeEvent.action === "device_delete") {
          const deletedSelectedDevice = affectedDeviceId === selectedDeviceIdRef.current;
          if (deletedSelectedDevice) navigateHome();
          await useWebStore.getState().purgeDeviceData(affectedDeviceId);
          await Promise.all([refreshDevicesRef.current({ silent: true }), refreshMySharesRef.current()]);
          if (deletedSelectedDevice) await Promise.all([refreshProjectResourcesRef.current(), refreshSessionResourcesRef.current()]);
          return;
        }
        void refreshDevicesRef.current({ silent: true });
        void refreshMySharesRef.current();
        if (affectedDeviceId === selectedDeviceIdRef.current) {
          void refreshProjectResourcesRef.current();
          void refreshSessionResourcesRef.current();
        }
        return;
      }
      applyOpencodeEvent(opencodeEvent);
      scheduleIdleMessageRefresh(opencodeEvent);
      dispatchSubAgentMessageEvent(subAgentMessageListenersRef.current, selectedDeviceId, opencodeEvent);
      if (opencodeEvent.completed) {
        const sessionID = opencodeEvent.sessionID || "";
        const store = useWebStore.getState();
        const pendingTask = sessionID ? store.pendingTaskSessions[sessionID] : undefined;
        const isPendingTaskSession = Boolean(sessionID && (pendingTask || store.pendingTaskSessionIds.includes(sessionID)));
        const isSelectedSession = Boolean(sessionID && sessionID === selectedSessionIdRef.current);
        void logFrontend("info", "task completion event observed", {
          activeProjectPath: activeDirectoryRef.current,
          eventProjectPath: opencodeEvent.projectPath || "",
          eventType: opencodeEvent.type,
          isPendingTaskSession,
          isSelectedSession,
          pendingTaskProjectPath: pendingTask?.projectPath || "",
          pendingTaskTitle: pendingTask?.title || "",
          selectedSessionID: selectedSessionIdRef.current,
          sessionID,
        });
        if (!sessionID) {
          void logFrontend("warn", "task realtime notification skipped", { eventType: opencodeEvent.type, reason: "missing_session_id" });
        } else if (!isSelectedSession) {
          void logFrontend("info", "task realtime notification skipped", {
            eventType: opencodeEvent.type,
            isPendingTaskSession,
            pendingTaskProjectPath: pendingTask?.projectPath || "",
            pendingTaskTitle: pendingTask?.title || "",
            reason: "not_selected_session",
            selectedSessionID: selectedSessionIdRef.current,
            sessionID,
          });
        } else if (!isPendingTaskSession) {
          void logFrontend("info", "task realtime notification skipped", {
            eventType: opencodeEvent.type,
            reason: "not_pending_task",
            selectedSessionID: selectedSessionIdRef.current,
            sessionID,
          });
        }
      }
      if (opencodeEvent.completed) {
        const sessionID = opencodeEvent.sessionID || "";
        const store = useWebStore.getState();
        const pendingTask = sessionID ? store.pendingTaskSessions[sessionID] : undefined;
        const isPendingTaskSession = Boolean(sessionID && (pendingTask || store.pendingTaskSessionIds.includes(sessionID)));
        if (!isPendingTaskSession) return;
        void logFrontend("info", "task completed from realtime", {
          activeProjectPath: activeDirectoryRef.current,
          pendingTaskProjectPath: pendingTask?.projectPath || "",
          pendingTaskTitle: pendingTask?.title || "",
          selectedSessionID: selectedSessionIdRef.current,
          sessionID,
          type: opencodeEvent.type,
        });
        notifyTaskCompleted(sessionID);
        if (sessionID === selectedSessionIdRef.current) scrollMessagesToEndIfNearBottom();
      }
    };
    const enqueueFrame = createSerializedFrameQueue(
      () => cancelled,
      handleOpencodeEventData,
      (err) => {
        void logFrontend("warn", "opencode realtime event application failed", { deviceId: selectedDeviceId, message: errorMessage(err) });
      },
    );
    const startSSE = () => {
      if (cancelled || source) return;
      const nextSource = new EventSource(opencodeEventsURL(selectedDeviceId), { withCredentials: true });
      source = nextSource;
      const isCurrentSource = () => source === nextSource;
      nextSource.onopen = () => {
        if (!isCurrentSource()) return;
        handleStreamOpen();
      };
      nextSource.onerror = () => {
        if (!isCurrentSource()) return;
        setEventState("reconnecting");
        if (sseAuthCheckInFlightRef.current) return;
        sseAuthCheckInFlightRef.current = true;
        void me()
          .catch(() => undefined)
          .finally(() => {
            if (!cancelled) sseAuthCheckInFlightRef.current = false;
          });
      };
      nextSource.addEventListener("opencode", (event) => {
        if (!isCurrentSource()) return;
        touchEventStream();
        enqueueFrame(() => event.data, isCurrentSource);
      });
      nextSource.addEventListener("keepalive", () => {
        if (isCurrentSource()) touchEventStream();
      });
    };
    const retireWebSocket = () => {
      const currentSocket = socket;
      if (!currentSocket) return;
      socket = undefined;
      currentSocket.onopen = null;
      currentSocket.onmessage = null;
      currentSocket.onerror = null;
      currentSocket.onclose = null;
      currentSocket.close();
    };
    const startSSEFallback = () => {
      if (fallbackStarted || cancelled) return;
      fallbackStarted = true;
      retireWebSocket();
      void logFrontend("warn", "opencode events websocket fallback to sse", { deviceId: selectedDeviceId });
      startSSE();
    };
    if (import.meta.env.MODE !== "test" && typeof WebSocket !== "undefined" && typeof DecompressionStream !== "undefined") {
      const nextSocket = new WebSocket(opencodeEventsWSURL(selectedDeviceId));
      socket = nextSocket;
      const isCurrentSocket = () => socket === nextSocket;
      nextSocket.binaryType = "arraybuffer";
      nextSocket.onopen = () => {
        if (!isCurrentSocket()) return;
        handleStreamOpen();
      };
      nextSocket.onmessage = (event) => {
        if (!isCurrentSocket()) return;
        touchEventStream();
        enqueueFrame(async () => {
          try {
            return await decodeOpencodeWSMessage(event.data);
          } catch (err) {
            if (!isCurrentSocket()) return "";
            void logFrontend("warn", "opencode websocket event decode failed", { deviceId: selectedDeviceId, message: errorMessage(err) });
            startSSEFallback();
            return "";
          }
        }, isCurrentSocket);
      };
      nextSocket.onerror = () => {
        if (!isCurrentSocket()) return;
        setEventState("reconnecting");
        startSSEFallback();
      };
      nextSocket.onclose = () => {
        if (cancelled || !isCurrentSocket()) return;
        setEventState("reconnecting");
        startSSEFallback();
      };
    } else {
      startSSE();
    }
    const staleTimer = window.setInterval(() => {
      if (cancelled || Date.now() - lastEventAt < 60_000) return;
      touchEventStream();
      setEventState("reconnecting");
      void logFrontend("warn", "opencode events heartbeat timeout", { deviceId: selectedDeviceId });
      if (socket) {
        startSSEFallback();
        return;
      }
      if (source) {
        source.close();
        source = undefined;
      }
      startSSE();
    }, 10_000);
    return () => {
      cancelled = true;
      sseAuthCheckInFlightRef.current = false;
      window.clearInterval(staleTimer);
      retireWebSocket();
      source?.close();
      setEventState("offline");
    };
  }, [auth, selectedDeviceId]);
}
