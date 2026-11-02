import { MutableRefObject } from "react";
import { logFrontend } from "./api";
import { useWebStore } from "./store";

type ViewedReason = "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change";

type UseIdleSessionHandlingOptions = {
  clearSessionIdleNotice: (sessionID: string) => void;
  markPinnedToCurrentPosition: () => void;
  selectedSessionIdRef: MutableRefObject<string>;
};

export function useIdleSessionHandling({
  clearSessionIdleNotice,
  markPinnedToCurrentPosition,
  selectedSessionIdRef,
}: UseIdleSessionHandlingOptions) {
  function handleViewedSelectedSession(reason: ViewedReason) {
    // 滚动后必须重新计算是否贴近底部，否则推送消息会一直强制滚动到底部。
    if (reason === "message-scroll") markPinnedToCurrentPosition();
    const sessionID = selectedSessionIdRef.current;
    if (!sessionID || !useWebStore.getState().recentIdleSessions[sessionID]) return;
    clearSessionIdleNotice(sessionID);
    void logFrontend("info", "session idle notice cleared from view", { sessionID, reason });
  }
  return { handleViewedSelectedSession };
}
