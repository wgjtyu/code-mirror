import { useEffect, useRef } from "react";
import { logFrontend } from "./api";
import { useWebStore } from "./store";

// 滚动跟随直接订阅 store，而不是把消息数组作为渲染依赖：流式 token 只更新
// 滚动与订阅逻辑，不会让 App 与整棵控制台树重渲染。
export function useMessageScroll() {
  const messageViewport = useRef<HTMLDivElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const followBottomFrameRef = useRef<number | null>(null);
  const messagePinnedToBottomRef = useRef(true);
  const suppressNextMessageLengthAutoScrollRef = useRef(false);
  const lastMessageAutoScrollSessionIdRef = useRef("");
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedFeedRef = useRef<Element | null>(null);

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
    // 与底部的距离保持不变即可贴住原来的阅读位置。长列表可能使用估算高度，
    // 真实高度会在后续帧里逐步就位，因此连续校正到 scrollHeight 稳定为止。
    const distanceFromBottom = previousScrollHeight - previousScrollTop;
    const startedAt = performance.now();
    const timeoutMs = 500;
    let stableFrames = 0;
    let lastScrollHeight = -1;

    const tick = () => {
      const nextViewport = messageViewport.current;
      if (!nextViewport) {
        scrollFrameRef.current = null;
        return;
      }
      nextViewport.scrollTop = nextViewport.scrollHeight - distanceFromBottom;
      stableFrames = nextViewport.scrollHeight === lastScrollHeight ? stableFrames + 1 : 0;
      lastScrollHeight = nextViewport.scrollHeight;
      if (stableFrames >= 2 || performance.now() - startedAt >= timeoutMs) {
        scrollFrameRef.current = null;
        return;
      }
      scrollFrameRef.current = window.requestAnimationFrame(tick);
    };

    scrollFrameRef.current = window.requestAnimationFrame(tick);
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

  // 同一帧内可能收到多条流式更新。把贴底滚动合并到下一帧执行，
  // 避免每个 token 都在提交阶段同步读取 scrollHeight 触发一次整页布局。
  function scheduleFollowBottom() {
    if (!messagePinnedToBottomRef.current || followBottomFrameRef.current !== null) return;
    followBottomFrameRef.current = window.requestAnimationFrame(() => {
      followBottomFrameRef.current = null;
      if (!messagePinnedToBottomRef.current) return;
      scrollMessagesToEndNow();
    });
  }

  function observeFeedElement() {
    const viewport = messageViewport.current;
    const observer = resizeObserverRef.current;
    if (!viewport || !observer) return;
    observer.observe(viewport);
    const feed = viewport.firstElementChild;
    if (!feed || feed === observedFeedRef.current) return;
    if (observedFeedRef.current) observer.unobserve(observedFeedRef.current);
    observedFeedRef.current = feed;
    observer.observe(feed);
  }

  useEffect(() => () => {
    cancelScrollFrame();
    cancelFollowBottomFrame();
  }, []);

  useEffect(() => {
    // ResizeObserver：视口或消息容器尺寸变化时保持贴底。
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (messagePinnedToBottomRef.current) scrollMessagesToEndNow();
    });
    resizeObserverRef.current = observer;
    observeFeedElement();
    return () => {
      resizeObserverRef.current = null;
      observedFeedRef.current = null;
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const initial = useWebStore.getState();
    if (initial.messages.length > 0) {
      lastMessageAutoScrollSessionIdRef.current = initial.selectedSessionId;
      scrollMessagesToEnd();
    }
    let previousMessages = initial.messages;
    let previousLength = initial.messages.length;
    let previousSessionId = initial.selectedSessionId;
    return useWebStore.subscribe((state) => {
      const sessionChanged = state.selectedSessionId !== previousSessionId;
      const messagesChanged = state.messages !== previousMessages;
      if (!sessionChanged && !messagesChanged) return;
      const lengthChanged = state.messages.length !== previousLength;
      previousMessages = state.messages;
      previousLength = state.messages.length;
      previousSessionId = state.selectedSessionId;
      if (lengthChanged) observeFeedElement();
      if (state.messages.length === 0) return;
      if (sessionChanged) {
        lastMessageAutoScrollSessionIdRef.current = state.selectedSessionId;
        scrollMessagesToEnd();
        return;
      }
      if (lengthChanged) {
        if (suppressNextMessageLengthAutoScrollRef.current) {
          suppressNextMessageLengthAutoScrollRef.current = false;
        } else {
          scrollMessagesToEndIfNearBottom();
        }
      }
      scheduleFollowBottom();
    });
  }, []);

  return {
    isMessagesNearBottom,
    markPinnedToCurrentPosition,
    messageViewport,
    preserveMessagesScrollPosition,
    scrollMessagesToEnd,
    scrollMessagesToEndIfNearBottom,
  };
}
