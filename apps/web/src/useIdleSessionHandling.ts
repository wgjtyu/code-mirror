import { MutableRefObject } from "react";
import { logFrontend } from "./api";
import { useWebStore } from "./store";

type ViewedReason = "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change";

type UseIdleSessionHandlingOptions = {
  clearSessionIdleNotice: (sessionID: string) => void;
  selectedSessionIdRef: MutableRefObject<string>;
};

export function useIdleSessionHandling({
  clearSessionIdleNotice,
  selectedSessionIdRef,
}: UseIdleSessionHandlingOptions) {
  function handleViewedSelectedSession(reason: ViewedReason) {
    const sessionID = selectedSessionIdRef.current;
    if (!sessionID || !useWebStore.getState().recentIdleSessions[sessionID]) return;
    clearSessionIdleNotice(sessionID);
    void logFrontend("info", "session idle notice cleared from view", { sessionID, reason });
  }
  return { handleViewedSelectedSession };
}
