import { useEffect, useLayoutEffect, useRef } from "react";
import { MessageBundle, logFrontend } from "./api";

export function useMessageScroll({ messages, selectedSessionId }: { messages: MessageBundle[]; selectedSessionId: string }) {
  const messageViewport = useRef<HTMLDivElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const followBottomFrameRef = useRef<number | null>(null);
  const messagePinnedToBottomRef = useRef(true);
  const suppressNextMessageLengthAutoScrollRef = useRef(false);
  const lastMessageAutoScrollSessionIdRef = useRef("");

  function scrollMessagesToEnd() {
    messagePinnedToBottomRef.current = true;
    cancelScrollFrame();

    const startedAt = performance.now();
    const timeoutMs = 5000;
    let stableFrames = 0;
    let lastScrollHeight = -1;

    const tick = () => {
      const viewport = messageViewport.current;
      if (!viewport) {
        if (performance.now() - startedAt < timeoutMs) {
          scrollFrameRef.current = window.requestAnimationFrame(tick);
          return;
        }
        void logFrontend("warn", "message auto-scroll timed out", { reason: "missing viewport" });
        scrollFrameRef.current = null;
        return;
      }

      scrollMessagesToEndNow(viewport);

      const isHeightStable = viewport.scrollHeight === lastScrollHeight;
      const isAtBottom = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;
      stableFrames = isHeightStable && isAtBottom ? stableFrames + 1 : 0;
      lastScrollHeight = viewport.scrollHeight;

      if (stableFrames >= 2) {
        scrollFrameRef.current = null;
        return;
      }

      if (performance.now() - startedAt >= timeoutMs) {
        void logFrontend("warn", "message auto-scroll timed out", {
          reason: "unstable layout",
          scrollTop: viewport.scrollTop,
          clientHeight: viewport.clientHeight,
          scrollHeight: viewport.scrollHeight,
        });
        scrollFrameRef.current = null;
        return;
      }

      scrollFrameRef.current = window.requestAnimationFrame(tick);
    };

    scrollFrameRef.current = window.requestAnimationFrame(tick);
  }

  function scrollMessagesToEndNow(targetViewport = messageViewport.current) {
    if (!targetViewport) return;
    targetViewport.scrollTop = targetViewport.scrollHeight;
  }

  function isMessagesNearBottom(threshold = 120) {
    const viewport = messageViewport.current;
    if (!viewport) return true;
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= threshold;
  }

  function scrollMessagesToEndIfNearBottom() {
    if (isMessagesNearBottom()) {
      messagePinnedToBottomRef.current = true;
      scrollMessagesToEnd();
    }
  }

  function preserveMessagesScrollPosition() {
    const viewport = messageViewport.current;
    if (!viewport) return;
    messagePinnedToBottomRef.current = false;
    suppressNextMessageLengthAutoScrollRef.current = true;
    cancelScrollFrame();

    const previousScrollHeight = viewport.scrollHeight;
    const previousScrollTop = viewport.scrollTop;

    scrollFrameRef.current = window.requestAnimationFrame(() => {
      const nextViewport = messageViewport.current;
      if (!nextViewport) {
        scrollFrameRef.current = null;
        return;
      }
      nextViewport.scrollTop = nextViewport.scrollHeight - previousScrollHeight + previousScrollTop;
      scrollFrameRef.current = null;
    });
  }

  function markPinnedToCurrentPosition() {
    messagePinnedToBottomRef.current = isMessagesNearBottom();
  }

  function cancelScrollFrame() {
    if (scrollFrameRef.current === null) return;
    window.cancelAnimationFrame(scrollFrameRef.current);
    scrollFrameRef.current = null;
  }

  function cancelFollowBottomFrame() {
    if (followBottomFrameRef.current === null) return;
    window.cancelAnimationFrame(followBottomFrameRef.current);
    followBottomFrameRef.current = null;
  }

  useEffect(() => () => cancelScrollFrame(), []);

  useEffect(() => {
    if (messages.length === 0) return;
    if (suppressNextMessageLengthAutoScrollRef.current) {
      suppressNextMessageLengthAutoScrollRef.current = false;
      return;
    }
    if (lastMessageAutoScrollSessionIdRef.current !== selectedSessionId) {
      lastMessageAutoScrollSessionIdRef.current = selectedSessionId;
      scrollMessagesToEnd();
      return;
    }
    scrollMessagesToEndIfNearBottom();
  }, [messages.length, selectedSessionId]);

  useLayoutEffect(() => {
    if (messages.length === 0 || !messagePinnedToBottomRef.current) return;
    // 同一帧内可能收到多条流式更新。把贴底滚动合并到下一帧执行，
    // 避免每个 token 都在提交阶段同步读取 scrollHeight 触发一次整页布局。
    if (followBottomFrameRef.current !== null) return;
    followBottomFrameRef.current = window.requestAnimationFrame(() => {
      followBottomFrameRef.current = null;
      if (!messagePinnedToBottomRef.current) return;
      scrollMessagesToEndNow();
    });
  }, [messages, selectedSessionId]);

  useEffect(() => () => cancelFollowBottomFrame(), []);

  useLayoutEffect(() => {
    const viewport = messageViewport.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (messagePinnedToBottomRef.current) scrollMessagesToEndNow();
    });
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    return () => observer.disconnect();
  }, [messages.length, selectedSessionId]);

  return {
    isMessagesNearBottom,
    markPinnedToCurrentPosition,
    messageViewport,
    preserveMessagesScrollPosition,
    scrollMessagesToEnd,
    scrollMessagesToEndIfNearBottom,
  };
}
