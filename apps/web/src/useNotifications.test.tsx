import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWebStore } from "./store";
import { notificationSourceKey, useNotifications } from "./useNotifications";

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
  it("keeps valid source keys and hashes normalized collisions", () => {
    expect(notificationSourceKey("task", "dev_1", "ses_1")).toBe("task:dev_1:ses_1");
    const punctuationA = notificationSourceKey("permission", "a/b");
    const punctuationB = notificationSourceKey("permission", "a?b");
    const longA = notificationSourceKey("task", "x".repeat(140), "a");
    const longB = notificationSourceKey("task", "x".repeat(140), "b");
    expect(punctuationA).not.toBe(punctuationB);
    expect(longA).not.toBe(longB);
    for (const key of [punctuationA, punctuationB, longA, longB]) {
      expect(key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    }
  });

  it("uses pending task metadata for completion titles", () => {
    useWebStore.setState({ soundAlertsEnabled: false });
    useWebStore.getState().addPendingTaskSession("ses_1", { title: "Build checkout flow", projectPath: "/workspace/app" });
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveNotificationContext: () => ({ projectName: "app", sessionName: "Build checkout flow" }),
      resolveSessionTitle: () => "Fallback title",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyTaskCompleted("ses_1");

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ title: "app / Build checkout flow is idle", message: "" }));
    expect(useWebStore.getState().pendingTaskSessionIds).toEqual([]);
    expect(useWebStore.getState().pendingTaskSessions).toEqual({});
    expect(useWebStore.getState().recentIdleSessions.ses_1).toMatchObject({
      projectPath: "/workspace/app",
      sessionID: "ses_1",
      title: "Build checkout flow",
    });
    expect(useWebStore.getState().notificationHistory[0]).toMatchObject({
      title: "app / Build checkout flow is idle",
      message: "",
      color: "green",
      target: { projectPath: "/workspace/app", sessionID: "ses_1" },
    });
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("falls back to a specific session id instead of Current session", () => {
    useWebStore.setState({ soundAlertsEnabled: false });
    useWebStore.getState().addPendingTaskSession("ses_1234567890abcdef");
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveNotificationContext: () => ({}),
      resolveSessionTitle: () => "",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyTaskCompleted("ses_1234567890abcdef");

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ title: "Session ses_1234...cdef is idle", message: "" }));
  });

  it("routes task completions to cloud notifications when provided", () => {
    const createNotification = vi.fn().mockResolvedValue(undefined);
    useWebStore.getState().addPendingTaskSession("ses_1", { title: "Build checkout flow", projectPath: "/workspace/app", deviceId: "dev_1" });
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      createNotification,
      resolveNotificationContext: () => ({ projectName: "app" }),
      resolveSessionTitle: () => "Fallback title",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyTaskCompleted("ses_1");

    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({
      sourceKey: expect.stringMatching(/^task:dev_1:ses_1:/),
      title: "app / Build checkout flow is idle",
      target: { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1" },
    }));
    expect(useWebStore.getState().notificationHistory).toEqual([]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
  });

  it("includes project and session context in permission notifications", () => {
    const openNotificationTarget = vi.fn();
    const createNotification = vi.fn().mockResolvedValue(undefined);
    const existingNotification = { id: "n_existing", title: "Existing task notice", message: "", color: "green", createdAt: 1 };
    useWebStore.setState({ notificationHistory: [existingNotification], notificationUnreadCount: 1 });
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      createNotification,
      openNotificationTarget,
      resolveNotificationContext: () => ({ projectName: "app", sessionName: "Deploy session" }),
      resolveSessionTitle: () => "Deploy session",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyPermissionRequested({ id: "per_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1", title: "Approve deploy", createdAt: 1 });

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: "app / Deploy session: Approve deploy needs approval." }));
    expect(createNotification).not.toHaveBeenCalled();
    const toastOptions = showNotification.mock.calls[0]?.[0] as { onClick?: () => void };
    toastOptions.onClick?.();
    expect(openNotificationTarget).toHaveBeenCalledWith({ deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" });
    expect(useWebStore.getState().notificationHistory).toEqual([existingNotification]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("toast close button stops propagation and does not open target", () => {
    const openNotificationTarget = vi.fn();
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      openNotificationTarget,
      resolveNotificationContext: () => ({ projectName: "app", sessionName: "Deploy session" }),
      resolveSessionTitle: () => "Deploy session",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyPermissionRequested({ id: "per_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1", title: "Approve deploy", createdAt: 1 });

    const toastOptions = showNotification.mock.calls[0]?.[0] as {
      onClick?: () => void;
      closeButtonProps?: {
        className?: string;
        "aria-label"?: string;
        onClick?: (event: { stopPropagation: () => void }) => void;
      };
    };

    expect(toastOptions.closeButtonProps).toBeDefined();
    expect(toastOptions.closeButtonProps?.className).toBe("toast-notification-close");
    expect(toastOptions.closeButtonProps?.["aria-label"]).toBe("Close notification");

    const stopPropagation = vi.fn();
    toastOptions.closeButtonProps?.onClick?.({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(openNotificationTarget).not.toHaveBeenCalled();

    toastOptions.onClick?.();
    expect(openNotificationTarget).toHaveBeenCalledTimes(1);
  });

  it("includes project and session context in question notifications", () => {
    const createNotification = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      createNotification,
      resolveNotificationContext: () => ({ projectName: "app", sessionName: "Deploy session" }),
      resolveSessionTitle: () => "Deploy session",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyQuestionRequested({
      id: "q_1",
      deviceId: "dev_1",
      projectPath: "/workspace/app",
      sessionID: "ses_1",
      tool: { messageID: "msg_2" },
      questions: [{ question: "Pick one", header: "Choice", options: [] }],
      createdAt: 1,
    });

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: "app / Deploy session: Choice needs your input." }));
    expect(createNotification).not.toHaveBeenCalled();
    expect(useWebStore.getState().notificationHistory).toEqual([]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
  });
});
