import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWebStore } from "./store";
import { useNotifications } from "./useNotifications";

const showNotification = vi.fn();

vi.mock("@mantine/notifications", () => ({
  notifications: { show: (...args: unknown[]) => showNotification(...args) },
}));

afterEach(() => {
  vi.restoreAllMocks();
  showNotification.mockClear();
  localStorage.clear();
  useWebStore.setState({
    pendingTaskSessionIds: [],
    pendingTaskSessions: {},
    recentIdleSessions: {},
    notificationHistory: [],
    notificationUnreadCount: 0,
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: false,
    soundAlertsEnabled: false,
  });
});

describe("useNotifications", () => {
  it("uses pending task metadata for completion titles", () => {
    useWebStore.setState({ soundAlertsEnabled: false });
    useWebStore.getState().addPendingTaskSession("ses_1", { title: "Build checkout flow", projectPath: "/workspace/app" });
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveSessionTitle: () => "Fallback title",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyTaskCompleted("ses_1");

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: "Build checkout flow is idle." }));
    expect(useWebStore.getState().pendingTaskSessionIds).toEqual([]);
    expect(useWebStore.getState().pendingTaskSessions).toEqual({});
    expect(useWebStore.getState().recentIdleSessions.ses_1).toMatchObject({
      projectPath: "/workspace/app",
      sessionID: "ses_1",
      title: "Build checkout flow",
    });
    expect(useWebStore.getState().notificationHistory[0]).toMatchObject({
      title: "opencode task completed",
      message: "Build checkout flow is idle.",
      color: "green",
    });
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("falls back to a specific session id instead of Current session", () => {
    useWebStore.setState({ soundAlertsEnabled: false });
    useWebStore.getState().addPendingTaskSession("ses_1234567890abcdef");
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveSessionTitle: () => "",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyTaskCompleted("ses_1234567890abcdef");

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: "Session ses_1234...cdef is idle." }));
  });
});
