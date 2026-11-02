import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useIdleSessionHandling } from "./useIdleSessionHandling";

function renderHandling() {
  const clearSessionIdleNotice = vi.fn();
  const markPinnedToCurrentPosition = vi.fn();
  const selectedSessionIdRef = { current: "ses_scroll_test" };
  const hook = renderHook(() => useIdleSessionHandling({
    clearSessionIdleNotice,
    markPinnedToCurrentPosition,
    selectedSessionIdRef,
  }));
  return { ...hook, clearSessionIdleNotice, markPinnedToCurrentPosition };
}

describe("useIdleSessionHandling", () => {
  it("recomputes the message pin when the viewport scrolls", () => {
    const { result, markPinnedToCurrentPosition } = renderHandling();
    act(() => result.current.handleViewedSelectedSession("message-scroll"));
    expect(markPinnedToCurrentPosition).toHaveBeenCalledTimes(1);
  });

  it("keeps the message pin for prompt view events", () => {
    const { result, markPinnedToCurrentPosition } = renderHandling();
    act(() => result.current.handleViewedSelectedSession("prompt-focus"));
    act(() => result.current.handleViewedSelectedSession("prompt-blur"));
    act(() => result.current.handleViewedSelectedSession("prompt-change"));
    expect(markPinnedToCurrentPosition).not.toHaveBeenCalled();
  });
});
