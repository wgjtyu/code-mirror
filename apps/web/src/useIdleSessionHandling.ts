import { MutableRefObject, useEffect, useRef } from "react";
import { Session, logFrontend } from "./api";
import { isIdleRefreshEvent } from "./appHelpers";
import { useWebStore } from "./store";
import { OpencodeEvent } from "./useOpencodeEvents";

type LoadMessages = (sessionId?: string, options?: { deviceId?: string; requestDirectory?: string; silent?: boolean; scrollToEnd?: boolean; force?: boolean }) => Promise<void>;
type ViewedReason = "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change";

type UseIdleSessionHandlingOptions = {
  activeDirectoryRef: MutableRefObject<string>;
  clearSessionIdleNotice: (sessionID: string) => void;
  loadMessages: LoadMessages;
  markPinnedToCurrentPosition: () => void;
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  sessionsRef: MutableRefObject<Session[]>;
};

export function useIdleSessionHandling({
  activeDirectoryRef,
  clearSessionIdleNotice,
  loadMessages,
  markPinnedToCurrentPosition,
  selectedDeviceIdRef,
  selectedSessionIdRef,
  sessionsRef,
}: UseIdleSessionHandlingOptions) {
  const loadMessagesRef = useRef(loadMessages);
  const idleRefreshTimersRef = useRef<Map<string, number>>(new Map());
  const idleRefreshLastScheduledAtRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    loadMessagesRef.current = loadMessages;
  }, [loadMessages]);

  useEffect(() => {
    return () => {
      for (const timeoutID of idleRefreshTimersRef.current.values()) window.clearTimeout(timeoutID);
      idleRefreshTimersRef.current.clear();
    };
  }, []);

  function scheduleIdleMessageRefresh(event: OpencodeEvent) {
    if (!isIdleRefreshEvent(event)) return;
    const sessionID = event.sessionID || "";
    const deviceID = selectedDeviceIdRef.current;
    if (!deviceID || !sessionID || sessionID !== selectedSessionIdRef.current) return;
    const key = `${deviceID}:${sessionID}`;
    const now = Date.now();
    const lastScheduledAt = idleRefreshLastScheduledAtRef.current.get(key) || 0;
    if (idleRefreshTimersRef.current.has(key) || (lastScheduledAt > 0 && now - lastScheduledAt < 3000)) {
      void logFrontend("info", "frontend session idle refresh messages skipped", {
        deviceID,
        reason: idleRefreshTimersRef.current.has(key) ? "pending" : "debounced",
        sessionID,
        type: event.type,
      });
      return;
    }
    idleRefreshLastScheduledAtRef.current.set(key, now);
    void logFrontend("info", "frontend session idle refresh messages scheduled", { deviceID, sessionID, type: event.type });
    const timeoutID = window.setTimeout(() => {
      idleRefreshTimersRef.current.delete(key);
      if (selectedDeviceIdRef.current !== deviceID || selectedSessionIdRef.current !== sessionID) return;
      const session = sessionsRef.current.find((item) => item.id === sessionID);
      const requestDirectory = session?.directory || activeDirectoryRef.current || useWebStore.getState().projectPath.trim();
      void logFrontend("info", "frontend session idle refresh messages requested", { deviceID, requestDirectory, sessionID, type: event.type });
      void loadMessagesRef.current(sessionID, { deviceId: deviceID, requestDirectory, silent: true, force: true, scrollToEnd: false });
    }, 500);
    idleRefreshTimersRef.current.set(key, timeoutID);
  }

  function clearViewedSessionIdleNotice(reason: ViewedReason) {
    const sessionID = selectedSessionIdRef.current;
    if (!sessionID || !useWebStore.getState().recentIdleSessions[sessionID]) return;
    clearSessionIdleNotice(sessionID);
    void logFrontend("info", "session idle notice cleared from view", { sessionID, reason });
  }

  function handleViewedSelectedSession(reason: ViewedReason) {
    if (reason === "message-scroll") markPinnedToCurrentPosition();
    clearViewedSessionIdleNotice(reason);
  }

  return { handleViewedSelectedSession, scheduleIdleMessageRefresh };
}
