import { MutableRefObject, useEffect, useRef } from "react";
import type { BackendKind } from "./api";
import { isValidPiSessionId, logFrontend, me, opencodeControlEventsWSURL, opencodeEventsURL, opencodeEventsWSURL, supportsOpenCode, supportsPi } from "./api";
import { closeDirectTransport, subscribeDirectEventStream } from "./directTransport";
import { decodeOpencodeWSMessage, dispatchSubAgentMessageEvent, errorMessage } from "./appHelpers";
import { opencodeEventSessionID, parseOpencodeEvent } from "./opencodeEventParser";
import { SubAgentMessageListener } from "./messageRendering";
import { OpencodeEvent } from "./useOpencodeEvents";
import { type PendingPiApproval, useWebStore } from "./store";
import { usePiBackgroundApprovalStreams } from "./usePiBackgroundApprovalStreams";
import { usePiRealtimeEventStream } from "./usePiRealtimeEventStream";
import { accountInteractionCovers } from "./accountInteractionCoverage";

type UseRealtimeEventStreamOptions = {
  auth: string;
  backendKind?: BackendKind;
  selectedDeviceId: string;
  selectedSessionId: string;
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  activeDirectoryRef: MutableRefObject<string>;
  sseAuthCheckInFlightRef: MutableRefObject<boolean>;
  subAgentMessageListenersRef: MutableRefObject<Map<string, Set<SubAgentMessageListener>>>;
  setEventState: (state: "offline" | "connecting" | "live" | "reconnecting") => void;
  setSessionStatus: (status: "unknown" | "idle" | "busy" | "retry" | "attention") => void;
  applyOpencodeEvent: (event: OpencodeEvent) => boolean;
  scheduleIdleMessageRefresh: (event: OpencodeEvent) => void;
  scrollMessagesToEndIfNearBottom: () => void;
  notifyTaskCompleted: (sessionID: string) => void;
  refreshSelectedSessionStatus: (reason: string) => Promise<void>;
  refreshSelectedSessionSnapshot: () => Promise<EventCursor>;
  markPendingSessionActivity: (sessionID: string) => void;
  refreshPendingPermissions: () => Promise<boolean>;
  refreshPendingQuestions: (reason?: string) => Promise<boolean>;
  refreshDevices: (options: { silent?: boolean }) => Promise<void>;
  refreshProjects: () => Promise<void>;
  refreshActiveProjectSessions: (deviceId: string, directory: string) => Promise<void>;
  refreshSessionPreferences: (deviceId: string, projectId: string, revision: string | number) => Promise<void>;
  refreshProjectResources: () => Promise<unknown>;
  refreshSessionResources: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
  purgeSessionData: (deviceId: string, sessionId: string) => Promise<void>;
  onSessionsDeleted: (deviceId: string, sessionIds: string[]) => void;
  navigateHome: () => void;
  onPiApprovalDiscovered?: (approval: PendingPiApproval) => void;
};

const DIRECT_HANDOFF_MAX_EVENTS = 256;
const DIRECT_HANDOFF_MAX_BYTES = 1 << 20;

type EventCursor = { epoch: string; sequence: number; status?: "busy" | "idle" };
type BufferedEvent = { data: string; cursor: EventCursor };

export function normalizeSnapshotReplay(data: string): string {
  try {
    const frame = JSON.parse(data) as { body?: unknown };
    const body = frame.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return data;
    const payload = (body as { payload?: unknown }).payload;
    const event = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : body as Record<string, unknown>;
    if (event.type !== "message.part.updated") return data;
    const properties = event.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties) || !("part" in properties)) return data;
    const copy = JSON.parse(data) as { body: Record<string, unknown> };
    const target = copy.body.payload && typeof copy.body.payload === "object" ? copy.body.payload as Record<string, unknown> : copy.body;
    const targetProperties = target.properties as Record<string, unknown>;
    delete targetProperties.delta;
    return JSON.stringify(copy);
  } catch {
    return data;
  }
}

function opencodeEventCursor(data: string): EventCursor | undefined {
  try {
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { epoch, sequence } = value as { epoch?: unknown; sequence?: unknown };
    const valid = typeof epoch === "string"
      && /^[A-Za-z0-9_-]{16,128}$/.test(epoch)
      && typeof sequence === "number"
      && Number.isSafeInteger(sequence)
      && sequence > 0;
    return valid ? { epoch, sequence } : undefined;
  } catch {
    return undefined;
  }
}

export function createSerializedFrameQueue<T>(
  isCancelled: () => boolean,
  apply: (value: T, isCurrent: () => boolean) => Promise<void> | void,
  onError: (error: unknown) => void,
) {
  let tail = Promise.resolve();
  return function enqueueFrame(decode: () => Promise<T> | T, isCurrent: () => boolean = () => true) {
    tail = tail
      .then(async () => {
        if (isCancelled() || !isCurrent()) return;
        const value = await decode();
        if (isCancelled() || !isCurrent()) return;
        await apply(value, isCurrent);
      })
      .catch(onError);
  };
}

export function useRealtimeEventStream({
  auth,
  backendKind,
  selectedDeviceId,
  selectedSessionId,
  selectedDeviceIdRef,
  selectedSessionIdRef,
  activeDirectoryRef,
  sseAuthCheckInFlightRef,
  subAgentMessageListenersRef,
  setEventState,
  setSessionStatus,
  applyOpencodeEvent,
  scheduleIdleMessageRefresh,
  scrollMessagesToEndIfNearBottom,
  notifyTaskCompleted,
  refreshSelectedSessionStatus,
  refreshSelectedSessionSnapshot,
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
  purgeSessionData,
  onSessionsDeleted,
  navigateHome,
  onPiApprovalDiscovered,
}: UseRealtimeEventStreamOptions) {
  const refreshSelectedSessionStatusRef = useRef(refreshSelectedSessionStatus);
  const refreshSelectedSessionSnapshotRef = useRef(refreshSelectedSessionSnapshot);
  const refreshPendingPermissionsRef = useRef(refreshPendingPermissions);
  const refreshPendingQuestionsRef = useRef(refreshPendingQuestions);
  const refreshDevicesRef = useRef(refreshDevices);
  const refreshProjectsRef = useRef(refreshProjects);
  const refreshActiveProjectSessionsRef = useRef(refreshActiveProjectSessions);
  const refreshSessionPreferencesRef = useRef(refreshSessionPreferences);
  const refreshProjectResourcesRef = useRef(refreshProjectResources);
  const refreshSessionResourcesRef = useRef(refreshSessionResources);
  const refreshMySharesRef = useRef(refreshMyShares);
  const purgeSessionDataRef = useRef(purgeSessionData);
  const onSessionsDeletedRef = useRef(onSessionsDeleted);
  const applyOpencodeEventRef = useRef(applyOpencodeEvent);

  refreshSelectedSessionStatusRef.current = refreshSelectedSessionStatus;
  refreshSelectedSessionSnapshotRef.current = refreshSelectedSessionSnapshot;
  refreshPendingPermissionsRef.current = refreshPendingPermissions;
  refreshPendingQuestionsRef.current = refreshPendingQuestions;
  refreshDevicesRef.current = refreshDevices;
  refreshProjectsRef.current = refreshProjects;
  refreshActiveProjectSessionsRef.current = refreshActiveProjectSessions;
  refreshSessionPreferencesRef.current = refreshSessionPreferences;
  refreshProjectResourcesRef.current = refreshProjectResources;
  refreshSessionResourcesRef.current = refreshSessionResources;
  refreshMySharesRef.current = refreshMyShares;
  purgeSessionDataRef.current = purgeSessionData;
  onSessionsDeletedRef.current = onSessionsDeleted;
  applyOpencodeEventRef.current = applyOpencodeEvent;

  usePiRealtimeEventStream({
    auth,
    backendKind,
    selectedDeviceId,
    selectedSessionId,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    activeProjectPathRef: activeDirectoryRef,
    setEventState,
    setSessionStatus,
    refreshSnapshot: refreshSelectedSessionSnapshot,
    scrollMessagesToEndIfNearBottom,
    notifyTaskCompleted,
    onApprovalDiscovered: onPiApprovalDiscovered,
  });
  usePiBackgroundApprovalStreams({
    auth,
    selectedDeviceId,
    selectedSessionId,
    notifyTaskCompleted,
    onApprovalDiscovered: onPiApprovalDiscovered,
  });

  const usesPiRealtime = isValidPiSessionId(selectedSessionId) && supportsPi(backendKind);
  useEffect(() => {
    // Pi sessions use their own relay even on a hybrid device. Never bootstrap
    // OpenCode events or direct transport for a canonical Pi session ID.
    if (usesPiRealtime) return;
    if (auth !== "authenticated" || !selectedDeviceId || !supportsOpenCode(backendKind)) {
      setEventState("offline");
      return;
    }
    let cancelled = false;
    let source: EventSource | undefined;
    let socket: WebSocket | undefined;
    let controlSocket: WebSocket | undefined;
    let fallbackStarted = false;
    let hasOpened = false;
    let activeSource: "direct" | "relay" | undefined;
    let transportGeneration = 0;
    let directGeneration = 0;
    let relayGeneration = 0;
    let handoff: "toDirect" | "toRelay" | undefined;
    let directBuffer: BufferedEvent[] = [];
    let directBufferBytes = 0;
    let currentEpoch: string | undefined;
    let highestSequence = 0;
    let relaySnapshotInFlight = false;
    let latestRelaySnapshotGeneration = 0;
    const trustedDeviceId = selectedDeviceId;
    let sessionRefreshInFlight: Promise<void> | undefined;
    let sessionRefreshQueued = false;
    let sessionRefreshTimer: number | undefined;
    let lastEventAt = Date.now();
    let currentEventState: "offline" | "connecting" | "live" | "reconnecting" = "offline";
    const transitionToNonLive = (nextState: "offline" | "connecting" | "reconnecting") => {
      if (currentEventState === nextState) return;
      useWebStore.getState().clearDeviceRuntimeStatus(trustedDeviceId, true);
      currentEventState = nextState;
      setEventState(nextState);
    };
    const transitionToLive = () => {
      if (currentEventState === "live") return;
      useWebStore.getState().clearDeviceRuntimeStatus(trustedDeviceId, true);
      currentEventState = "live";
      setEventState("live");
    };
    transitionToNonLive("connecting");
    const touchEventStream = () => {
      lastEventAt = Date.now();
    };
    const activateSource = (next: "direct" | "relay") => {
      if (activeSource !== next) transportGeneration++;
      activeSource = next;
      return transportGeneration;
    };
    const refreshRealtimeState = (reason: string) => {
      void refreshSelectedSessionStatusRef.current(reason);
      void refreshPendingPermissionsRef.current();
      void refreshPendingQuestionsRef.current(reason);
      void refreshProjectsRef.current();
    };
    const scheduleActiveProjectCatalogRefresh = (reason: string, event?: OpencodeEvent) => {
      const directory = activeDirectoryRef.current;
      const eventDirectory = event?.projectPath;
      if (!directory || (eventDirectory && eventDirectory !== directory) || (event && !event.sessionID && !event.session?.id)) return;
      sessionRefreshQueued = true;
      if (sessionRefreshTimer !== undefined) window.clearTimeout(sessionRefreshTimer);
      sessionRefreshTimer = window.setTimeout(() => {
        sessionRefreshTimer = undefined;
        if (sessionRefreshInFlight) return;
        sessionRefreshQueued = false;
        const requestDeviceId = selectedDeviceIdRef.current;
        const requestDirectory = activeDirectoryRef.current;
        if (!requestDeviceId || !requestDirectory || requestDirectory !== directory) return;
        const refresh = Promise.resolve()
        .then(() => refreshActiveProjectSessionsRef.current(requestDeviceId, requestDirectory))
        .catch((err) => {
          void logFrontend("warn", "active project catalog activity refresh failed", {
            deviceId: requestDeviceId,
            directory: requestDirectory,
            reason,
            message: errorMessage(err),
          });
        })
        .finally(() => {
          if (sessionRefreshInFlight === refresh) {
            sessionRefreshInFlight = undefined;
            if (sessionRefreshQueued && !cancelled) scheduleActiveProjectCatalogRefresh("queued");
          }
        });
      sessionRefreshInFlight = refresh;
      }, reason === "message.part.updated" ? 100 : 0);
    };
    const refreshSessionsAfterReconnect = () => {
      const activeDirectory = activeDirectoryRef.current;
      if (!activeDirectory || sessionRefreshInFlight) return;
      const refresh = Promise.resolve()
        .then(() => refreshActiveProjectSessionsRef.current(selectedDeviceId, activeDirectory))
        .catch((err) => {
          void logFrontend("warn", "active project catalog activity refresh failed", {
            deviceId: selectedDeviceId,
            directory: activeDirectory,
            reason: "reconnect",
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
      transitionToLive();
      refreshRealtimeState("event-open");
      if (hasOpened) refreshSessionsAfterReconnect();
      hasOpened = true;
    };
    const handleOpencodeEventData = async (data: string, isCurrent: () => boolean) => {
      if (!data) return;
      const cursor = opencodeEventCursor(data);
      // Live OpenCode events always come from an established Agent epoch. An
      // epoch change is reconciled through a fresh snapshot, never guessed.
      if (cursor && currentEpoch && cursor.epoch !== currentEpoch) {
        reconcileEventStream();
        return;
      }
      if (cursor && cursor.sequence <= highestSequence) return;
      if (cursor && currentEpoch === cursor.epoch && cursor.sequence > highestSequence + 1) {
        reconcileEventStream();
        return;
      }
      const earlySessionID = opencodeEventSessionID(data);
      const opencodeEvent = await parseOpencodeEvent(data).catch((err) => {
        void logFrontend("warn", "opencode event decode failed", { deviceId: selectedDeviceId, message: errorMessage(err) });
        return null;
      });
      if (cancelled || !isCurrent()) return;
      if (!opencodeEvent) return;
      if (cursor) {
        currentEpoch ||= cursor.epoch;
        highestSequence = cursor.sequence;
      }
      const eventDeviceId = opencodeEvent.deviceId;
      const isControl = opencodeEvent.type === "resource_grants_changed" || opencodeEvent.type === "session_preferences_changed" || opencodeEvent.type === "session_deleted";
      const isCloudControl = opencodeEvent.cloudOrigin === true && isControl;
      if (isControl && !isCloudControl) return;
      if (!isCloudControl && eventDeviceId && eventDeviceId !== trustedDeviceId) return;
      if (!isCloudControl) opencodeEvent.deviceId = trustedDeviceId;
      opencodeEvent.deviceId ||= selectedDeviceId;
      if (isOpencodeInteractionEvent(opencodeEvent.type) && accountInteractionCovers("opencode", trustedDeviceId)) return;
      if (opencodeEvent.type === "agent_offline" || opencodeEvent.type === "event_subscribe_failed") {
        transitionToNonLive("reconnecting");
        void logFrontend("warn", "opencode events agent offline", { deviceId: selectedDeviceId, event: opencodeEvent.type });
        return;
      }
      if (!isControl && handoff !== "toRelay") {
        transitionToLive();
      }
      if (["session.updated", "message.updated", "message.part.updated", "session.status", "session.idle", "permission.asked", "permission.updated", "question.asked", "question.updated"].includes(opencodeEvent.type)) {
        scheduleActiveProjectCatalogRefresh(opencodeEvent.type, opencodeEvent);
      }
      if (opencodeEvent.type === "session_preferences_changed") {
        const deviceId = eventDeviceId || trustedDeviceId;
        const projectId = opencodeEvent.projectID || "";
        const revision = opencodeEvent.preferenceRevision;
         if (deviceId !== selectedDeviceId) return;
         void refreshSessionResourcesRef.current();
         if (projectId && revision !== undefined) void refreshSessionPreferencesRef.current(deviceId, projectId, revision);
        return;
      }
      if (opencodeEvent.type === "session_deleted") {
        const deviceId = eventDeviceId || trustedDeviceId;
        const deletedIds = (opencodeEvent.deletedSessionIDs || []).filter(Boolean);
        if (deletedIds.length === 0) return;
        void logFrontend("info", "session_deleted event from realtime", {
          deviceId,
          deletedCount: deletedIds.length,
        });
        // Purge each session locally (allSettled so one failure does not
        // prevent navigation/refresh), then notify and refresh.
        await Promise.allSettled(
          deletedIds.map((id) => purgeSessionDataRef.current(deviceId, id)),
        );
        // Notify even if a purge rejects so navigation can still occur.
        onSessionsDeletedRef.current(deviceId, deletedIds);
        const refreshJobs: Array<Promise<unknown>> = [
          refreshSessionResourcesRef.current(),
          refreshProjectResourcesRef.current(),
          refreshMySharesRef.current(),
        ];
        // Only revalidate the active project for this device; do not feed an
        // unrelated active directory into a different event device.
        if (deviceId === selectedDeviceId && activeDirectoryRef.current) {
          refreshJobs.push(
            refreshActiveProjectSessionsRef.current(
              deviceId,
              activeDirectoryRef.current,
            ),
          );
        }
        void Promise.allSettled(refreshJobs);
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
          if (opencodeEvent.resourceType === "project" && opencodeEvent.action === "delete") {
            // 项目删除事件需要同时刷新原始项目列表；单独刷新资源列表不会
            // 移除 projectsByDeviceId 里已经缓存的卡片。
            void refreshProjectsRef.current();
          }
        }
        return;
      }
      const applied = applyOpencodeEventRef.current(opencodeEvent);
      if (applied === true && opencodeEvent.sessionID && [
        "message.updated", "message.removed", "message.part.updated", "message.part.removed",
        "session.updated", "session.status", "session.idle",
      ].includes(opencodeEvent.type)) {
        if (earlySessionID) markPendingSessionActivity(earlySessionID);
        if (opencodeEvent.sessionID !== earlySessionID) markPendingSessionActivity(opencodeEvent.sessionID);
        useWebStore.getState().markObservedSessionActivity(trustedDeviceId, opencodeEvent.sessionID, Date.now());
      }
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
    const isControlFrame = (data: string) => {
      try {
        const event = JSON.parse(data) as { event?: unknown };
        return ["connected", "keepalive", "agent_offline", "event_subscribe_failed", "resource_grants_changed", "session_preferences_changed", "session_deleted"].includes(String(event.event));
      } catch {
        return false;
      }
    };
    const isConnectedControlFrame = (data: string) => {
      try {
        return JSON.parse(data).event === "connected";
      } catch {
        return false;
      }
    };
    const bufferHandoffEvent = (data: string) => {
      const cursor = opencodeEventCursor(data);
      if (!cursor || directBuffer.length >= DIRECT_HANDOFF_MAX_EVENTS || directBufferBytes + data.length > DIRECT_HANDOFF_MAX_BYTES) return false;
      directBuffer.push({ data, cursor });
      directBufferBytes += data.length;
      return true;
    };
    const startSSE = () => {
      if (cancelled || source) return;
      const nextSource = new EventSource(opencodeEventsURL(selectedDeviceId), { withCredentials: true });
      const generation = ++relayGeneration;
      source = nextSource;
      // Native EventSource auto-reconnect reuses the same source object: a
      // "connected" frame from the already-active source is only a genuine
      // reconnect (and must take the normal stream-open/reconnect path) when
      // the previous connection errored first. A duplicate connected frame
      // without an intervening error must never double-refresh the connection.
      let reconnectPending = false;
      const isCurrentSource = () => source === nextSource && (activeSource === "relay" || handoff !== undefined);
       nextSource.onopen = () => {
         if (!isCurrentSource()) return;
         touchEventStream();
         if (hasOpened && activeSource === "relay") scheduleActiveProjectCatalogRefresh("relay-reconnect");
       };
      nextSource.onerror = () => {
        if (!isCurrentSource()) return;
        reconnectPending = true;
        transitionToNonLive("reconnecting");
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
        if (isConnectedControlFrame(event.data)) {
          if (handoff === "toRelay") {
            reconnectPending = false;
            void completeRelayHandoff(generation);
            return;
          }
          // An authenticated/provenanced "connected" frame from the current
          // active source without a manual handoff means the browser
          // re-established this EventSource on its own. Reconcile a fresh
          // snapshot/event-sequence boundary first so any message missed while
          // disconnected is recovered before the stream goes live; the live
          // transition then drives the reconnect refresh and Recent discovery
          // acceleration.
          if (activeSource === "relay" && reconnectPending) {
            reconnectPending = false;
            beginRelayReconcile();
            void completeRelayHandoff(generation);
          }
          return;
        }
        if (handoff && !isControlFrame(event.data)) {
          if (!bufferHandoffEvent(event.data)) invalidateDirect();
          return;
        }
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
    const retireControlSocket = () => {
      const currentSocket = controlSocket;
      if (!currentSocket) return;
      controlSocket = undefined;
      currentSocket.onopen = null;
      currentSocket.onmessage = null;
      currentSocket.onerror = null;
      currentSocket.onclose = null;
      currentSocket.close();
    };
    const retireSSE = () => {
      const currentSource = source;
      if (!currentSource) return;
      source = undefined;
      currentSource.onopen = null;
      currentSource.onerror = null;
      currentSource.close();
    };
    // Every relay re-entry (manual WebSocket fallback, native EventSource
    // reconnect, or watchdog replacement) must reconcile a fresh snapshot
    // boundary before the stream goes live again. Establish the shared
    // handoff state and clear any predecessor buffer so the next "connected"
    // frame flows through completeRelayHandoff.
    const beginRelayReconcile = () => {
      handoff = "toRelay";
      directBuffer = [];
      directBufferBytes = 0;
    };
    const startSSEFallback = () => {
      if (fallbackStarted || cancelled) return;
      fallbackStarted = true;
      retireWebSocket();
      if (handoff === "toDirect") {
        directGeneration++;
        retireControlSocket();
        closeDirectTransport(selectedDeviceId);
      }
      // WebSocket-to-SSE has an unsubscribed interval. Treat the SSE stream as
      // a fresh candidate instead of continuing with its first frame.
      beginRelayReconcile();
      void logFrontend("warn", "opencode events websocket fallback to sse", { deviceId: selectedDeviceId });
      startSSE();
    };
    const startRelay = () => {
      if (cancelled || fallbackStarted || socket || source) return;
      if (!activeSource && !handoff) handoff = "toRelay";
      if (import.meta.env.MODE !== "test" && typeof WebSocket !== "undefined" && typeof DecompressionStream !== "undefined") {
        const nextSocket = new WebSocket(opencodeEventsWSURL(selectedDeviceId));
        const generation = ++relayGeneration;
        socket = nextSocket;
        const isCurrentSocket = () => socket === nextSocket && generation === relayGeneration && (activeSource === "relay" || handoff !== undefined);
        nextSocket.binaryType = "arraybuffer";
        nextSocket.onopen = () => {
          if (!isCurrentSocket()) return;
          touchEventStream();
        };
        nextSocket.onmessage = (event) => {
          if (!isCurrentSocket()) return;
          touchEventStream();
          if (handoff && typeof event.data === "string" && isConnectedControlFrame(event.data)) {
            void completeRelayHandoff(generation);
            return;
          }
          if (handoff) {
            void decodeOpencodeWSMessage(event.data).then((data) => {
              if (!isCurrentSocket() || !handoff) return;
              if (isConnectedControlFrame(data)) {
                void completeRelayHandoff(generation);
              } else if (isControlFrame(data)) {
                enqueueFrame(() => data, isCurrentSocket);
              } else if (!bufferHandoffEvent(data)) {
                invalidateDirect();
              }
            }).catch((err) => {
              if (!isCurrentSocket()) return;
              void logFrontend("warn", "opencode websocket event decode failed", { deviceId: selectedDeviceId, message: errorMessage(err) });
              startSSEFallback();
            });
            return;
          }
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
          transitionToNonLive("reconnecting");
          startSSEFallback();
        };
        nextSocket.onclose = () => {
          if (cancelled || !isCurrentSocket()) return;
          transitionToNonLive("reconnecting");
          startSSEFallback();
        };
      } else {
        startSSE();
      }
    };
    const refreshDirectBaseline = async () => {
      const directory = activeDirectoryRef.current;
      const snapshot = Promise.resolve().then(() => refreshSelectedSessionSnapshotRef.current());
      await Promise.allSettled([
        Promise.resolve().then(() => refreshSelectedSessionStatusRef.current("direct-handoff")),
        Promise.resolve().then(() => refreshPendingPermissionsRef.current()),
        Promise.resolve().then(() => refreshPendingQuestionsRef.current("direct-handoff")),
        Promise.resolve().then(() => refreshProjectsRef.current()),
        directory ? Promise.resolve().then(() => refreshActiveProjectSessionsRef.current(selectedDeviceId, directory)) : Promise.resolve(),
      ]);
      return snapshot;
    };
    const replayBufferedEvents = (boundary: EventCursor, isCurrent: () => boolean) => {
      const buffered = directBuffer;
      directBuffer = [];
      directBufferBytes = 0;
      for (const frame of buffered.sort((left, right) => left.cursor.sequence - right.cursor.sequence)) {
        if (frame.cursor.epoch !== boundary.epoch || frame.cursor.sequence <= boundary.sequence) continue;
        enqueueFrame(() => normalizeSnapshotReplay(frame.data), isCurrent);
      }
    };
    const invalidateDirect = () => {
      directGeneration++;
      handoff = activeSource === "direct" ? "toRelay" : undefined;
      directBuffer = [];
      directBufferBytes = 0;
      retireControlSocket();
      if (activeSource === "direct") {
        transportGeneration++;
        activeSource = undefined;
      }
      closeDirectTransport(selectedDeviceId);
      startRelay();
    };
    const completeRelayHandoff = async (generation = relayGeneration) => {
      if (handoff !== "toRelay") return;
      latestRelaySnapshotGeneration = Math.max(latestRelaySnapshotGeneration, generation);
      if (relaySnapshotInFlight) return;
      relaySnapshotInFlight = true;
      const snapshotGeneration = latestRelaySnapshotGeneration;
      try {
        const boundary = await refreshSelectedSessionSnapshotRef.current();
        if (cancelled || handoff !== "toRelay" || snapshotGeneration !== relayGeneration || snapshotGeneration !== latestRelaySnapshotGeneration) return;
        currentEpoch = boundary.epoch;
        highestSequence = boundary.sequence;
        activateSource("relay");
        handoff = undefined;
        handleStreamOpen();
        replayBufferedEvents(boundary, () => !cancelled && activeSource === "relay");
      } catch {
        transitionToNonLive("reconnecting");
        if (handoff === "toRelay" && snapshotGeneration === relayGeneration && snapshotGeneration === latestRelaySnapshotGeneration) {
          retireWebSocket();
          retireSSE();
          fallbackStarted = false;
          // Re-arm the relay handoff so the restarted source reconciles its own
          // snapshot boundary instead of being stranded in "reconnecting".
          beginRelayReconcile();
          window.setTimeout(() => startRelay(), 200);
        }
      } finally {
        relaySnapshotInFlight = false;
        if (handoff === "toRelay" && latestRelaySnapshotGeneration > snapshotGeneration) {
          void completeRelayHandoff();
        }
      }
    };
    const reconcileEventStream = () => {
      if (activeSource === "direct") {
        invalidateDirect();
        return;
      }
      if (handoff === "toRelay") return;
      beginRelayReconcile();
      void completeRelayHandoff();
    };
    const directCleanup = subscribeDirectEventStream(selectedDeviceId, {
      onOpen: () => {
        if (cancelled) return;
        retireControlSocket();
        const generation = ++directGeneration;
        handoff = "toDirect";
        directBuffer = [];
        directBufferBytes = 0;
        const nextControlSocket = new WebSocket(opencodeControlEventsWSURL(selectedDeviceId));
        controlSocket = nextControlSocket;
        // Relay must stay live until the snapshot establishes the direct baseline.
        startRelay();
        const isCurrentControlSocket = () => !cancelled && controlSocket === nextControlSocket && generation === directGeneration;
        const failControl = () => {
          if (!isCurrentControlSocket()) return;
          invalidateDirect();
        };
        nextControlSocket.binaryType = "arraybuffer";
        nextControlSocket.onopen = () => {
          if (!isCurrentControlSocket()) return;
          void refreshDirectBaseline().then((boundary) => {
            if (!isCurrentControlSocket() || handoff !== "toDirect") return;
            retireWebSocket();
            retireSSE();
            fallbackStarted = false;
            activateSource("direct");
            handoff = undefined;
            handleStreamOpen();
            currentEpoch = boundary.epoch;
            highestSequence = boundary.sequence;
            const activeGeneration = transportGeneration;
            replayBufferedEvents(boundary, () => isCurrentControlSocket() && activeSource === "direct" && activeGeneration === transportGeneration && generation === directGeneration);
          }).catch(() => {
            if (isCurrentControlSocket()) invalidateDirect();
          });
        };
        nextControlSocket.onmessage = (event) => {
          if (!isCurrentControlSocket()) return;
          const activeGeneration = transportGeneration;
          touchEventStream();
          void decodeOpencodeWSMessage(event.data).then((data) => {
            if (!isCurrentControlSocket()) return;
            // The relay remains the only control authority until direct activates.
            if (handoff === "toDirect") return;
            if (activeSource === "direct") enqueueFrame(() => data, () =>
              isCurrentControlSocket() && activeSource === "direct" && activeGeneration === transportGeneration,
            );
          }).catch((err) => {
            void logFrontend("warn", "opencode control event decode failed", { deviceId: selectedDeviceId, message: errorMessage(err) });
            failControl();
          });
        };
        nextControlSocket.onerror = failControl;
        nextControlSocket.onclose = failControl;
      },
      onEvent: (data) => {
        if (cancelled) return;
        if (handoff === "toDirect") {
          // A predecessor Agent cannot prove overlap ordering; fail closed.
          if (!bufferHandoffEvent(data)) {
            invalidateDirect();
            return;
          }
          return;
        }
        if (activeSource !== "direct") return;
        const generation = transportGeneration;
        const activeDirectGeneration = directGeneration;
        touchEventStream();
        enqueueFrame(() => data, () => !cancelled && activeSource === "direct" && generation === transportGeneration && activeDirectGeneration === directGeneration);
      },
      onUnavailable: () => {
        if (cancelled) return;
        directGeneration++;
        handoff = activeSource === "direct" ? "toRelay" : undefined;
        directBuffer = [];
        directBufferBytes = 0;
        retireControlSocket();
        if (activeSource === "direct") {
          transportGeneration++;
          activeSource = undefined;
        }
        transitionToNonLive("reconnecting");
        startRelay();
      },
      onActivity: () => {
        if (controlSocket) touchEventStream();
      },
    });
    // The relay is the initial candidate. Do not leave an event-sized gap
    // while WebRTC is still warming up.
    startRelay();
    const staleTimer = window.setInterval(() => {
      if (cancelled || Date.now() - lastEventAt < 60_000) return;
      touchEventStream();
      transitionToNonLive("reconnecting");
      void logFrontend("warn", "opencode events heartbeat timeout", { deviceId: selectedDeviceId });
      if (activeSource === "direct") {
        invalidateDirect();
        return;
      }
      if (socket) {
        startSSEFallback();
        return;
      }
      if (source) {
        source.close();
        source = undefined;
        // The replacement source must reconcile a fresh boundary: its
        // "connected" frame completes the handoff and transitions live.
        beginRelayReconcile();
      }
      startSSE();
    }, 10_000);
    return () => {
      cancelled = true;
      handoff = undefined;
      directBuffer = [];
      directCleanup();
      sseAuthCheckInFlightRef.current = false;
      window.clearInterval(staleTimer);
      if (sessionRefreshTimer !== undefined) window.clearTimeout(sessionRefreshTimer);
      retireWebSocket();
      retireControlSocket();
      retireSSE();
      transitionToNonLive("offline");
    };
  }, [auth, selectedDeviceId, backendKind, usesPiRealtime]);
}

function isOpencodeInteractionEvent(type: string) {
  return [
    "permission.asked", "permission.updated", "permission.replied",
    "question.asked", "question.updated", "question.replied", "question.rejected",
  ].includes(type);
}
