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
  refreshProjectResources: () => Promise<void>;
  refreshSessionResources: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
};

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
  refreshProjectResources,
  refreshSessionResources,
  refreshMyShares,
}: UseRealtimeEventStreamOptions) {
  const refreshSelectedSessionStatusRef = useRef(refreshSelectedSessionStatus);
  const refreshPendingPermissionsRef = useRef(refreshPendingPermissions);
  const refreshPendingQuestionsRef = useRef(refreshPendingQuestions);
  const refreshDevicesRef = useRef(refreshDevices);
  const refreshProjectsRef = useRef(refreshProjects);
  const refreshProjectResourcesRef = useRef(refreshProjectResources);
  const refreshSessionResourcesRef = useRef(refreshSessionResources);
  const refreshMySharesRef = useRef(refreshMyShares);

  refreshSelectedSessionStatusRef.current = refreshSelectedSessionStatus;
  refreshPendingPermissionsRef.current = refreshPendingPermissions;
  refreshPendingQuestionsRef.current = refreshPendingQuestions;
  refreshDevicesRef.current = refreshDevices;
  refreshProjectsRef.current = refreshProjects;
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
    const handleOpencodeEventData = async (data: string) => {
      if (!data) return;
      touchEventStream();
      const earlySessionID = opencodeEventSessionID(data);
      if (earlySessionID) markPendingSessionActivity(earlySessionID);
      const opencodeEvent = await parseOpencodeEvent(data).catch((err) => {
        void logFrontend("warn", "opencode event decode failed", { message: errorMessage(err) });
        return null;
      });
      if (cancelled) return;
      if (!opencodeEvent) return;
      opencodeEvent.deviceId = selectedDeviceId;
      if (opencodeEvent.sessionID && opencodeEvent.sessionID !== earlySessionID) markPendingSessionActivity(opencodeEvent.sessionID);
      if (opencodeEvent.type === "agent_offline" || opencodeEvent.type === "event_subscribe_failed") {
        setEventState("reconnecting");
        void logFrontend("warn", "opencode events agent offline", { deviceId: selectedDeviceIdRef.current, event: opencodeEvent.type });
        return;
      }
      setEventState("live");
      if (opencodeEvent.type === "resource_grants_changed") {
        void logFrontend("info", "resource grants changed from realtime", { deviceId: selectedDeviceIdRef.current });
        void refreshDevicesRef.current({ silent: true });
        void refreshProjectResourcesRef.current();
        void refreshSessionResourcesRef.current();
        void refreshMySharesRef.current();
        return;
      }
      applyOpencodeEvent(opencodeEvent);
      scheduleIdleMessageRefresh(opencodeEvent);
      dispatchSubAgentMessageEvent(subAgentMessageListenersRef.current, selectedDeviceIdRef.current, opencodeEvent);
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
    const startSSE = () => {
      if (cancelled || source) return;
      source = new EventSource(opencodeEventsURL(selectedDeviceId), { withCredentials: true });
      source.onopen = () => {
        touchEventStream();
        setEventState("live");
        refreshRealtimeState("event-open");
      };
      source.onerror = () => {
        setEventState("reconnecting");
        if (sseAuthCheckInFlightRef.current) return;
        sseAuthCheckInFlightRef.current = true;
        void me()
          .catch(() => undefined)
          .finally(() => {
            if (!cancelled) sseAuthCheckInFlightRef.current = false;
          });
      };
      source.addEventListener("opencode", (event) => void handleOpencodeEventData(event.data));
      source.addEventListener("keepalive", touchEventStream);
    };
    const startSSEFallback = () => {
      if (fallbackStarted || cancelled) return;
      fallbackStarted = true;
      void logFrontend("warn", "opencode events websocket fallback to sse", { deviceId: selectedDeviceIdRef.current });
      startSSE();
    };
    if (import.meta.env.MODE !== "test" && typeof WebSocket !== "undefined" && typeof DecompressionStream !== "undefined") {
      socket = new WebSocket(opencodeEventsWSURL(selectedDeviceId));
      socket.binaryType = "arraybuffer";
      socket.onopen = () => {
        touchEventStream();
        setEventState("live");
        refreshRealtimeState("event-open");
      };
      socket.onmessage = (event) => {
        touchEventStream();
        void decodeOpencodeWSMessage(event.data)
          .then(handleOpencodeEventData)
          .catch((err) => {
            void logFrontend("warn", "opencode websocket event decode failed", { message: errorMessage(err) });
            startSSEFallback();
          });
      };
      socket.onerror = () => {
        setEventState("reconnecting");
        startSSEFallback();
      };
      socket.onclose = () => {
        if (!cancelled) {
          setEventState("reconnecting");
          startSSEFallback();
        }
      };
    } else {
      startSSE();
    }
    const staleTimer = window.setInterval(() => {
      if (cancelled || Date.now() - lastEventAt < 60_000) return;
      touchEventStream();
      setEventState("reconnecting");
      void logFrontend("warn", "opencode events heartbeat timeout", { deviceId: selectedDeviceIdRef.current });
      if (socket) {
        socket.close();
        socket = undefined;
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
      socket?.close();
      source?.close();
      setEventState("offline");
    };
  }, [auth, selectedDeviceId]);
}
