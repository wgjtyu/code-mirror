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

  it("clears pending OpenCode task state without presenting a client-produced notification", () => {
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

    expect(showNotification).not.toHaveBeenCalled();
    expect(useWebStore.getState().pendingTaskSessionIds).toEqual([]);
    expect(useWebStore.getState().pendingTaskSessions).toEqual({});
    expect(useWebStore.getState().recentIdleSessions.ses_1).toMatchObject({
      projectPath: "/workspace/app",
      sessionID: "ses_1",
      title: "Build checkout flow",
    });
    // ADR-0039: Cloud is sole task-idle history producer. Local history stays empty.
    expect(useWebStore.getState().notificationHistory).toEqual([]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
  });

  it("presents Pi completion locally and records it without Cloud push", () => {
    useWebStore.setState({ toastNotificationsEnabled: true, desktopNotificationsEnabled: false, soundAlertsEnabled: false });
    useWebStore.getState().addPendingTaskSession("pis_1", {
      title: "Build checkout flow",
      projectPath: "pi-project:proj_1",
      deviceId: "dev_1",
    });
    const createCloudNotification = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveNotificationContext: () => ({ projectName: "app", sessionName: "Build checkout flow" }),
      resolveSessionTitle: () => "Fallback title",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
      createCloudNotification,
    }));

    result.current.notifyTaskCompleted("pis_1");

    expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("pis_1");
    expect(useWebStore.getState().recentIdleSessions.pis_1).toMatchObject({
      sessionID: "pis_1",
      title: "Build checkout flow",
      projectPath: "pi-project:proj_1",
    });
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0]?.[0]).toMatchObject({
      title: "app / Build checkout flow is idle",
      color: "green",
    });
    expect(createCloudNotification).toHaveBeenCalledTimes(1);
    expect(createCloudNotification.mock.calls[0]?.[0]).toMatchObject({
      sourceKey: expect.stringMatching(/^task:pi-notify:dev_1:pis_1:/),
      kind: "success",
      target: { deviceId: "dev_1", projectPath: "pi-project:proj_1", sessionID: "pis_1" },
    });
    expect(createCloudNotification.mock.calls[0]?.[1]).toEqual({ suppressPresent: true });
    // 本地只做提示，持久历史由 Cloud 行承担。
    expect(useWebStore.getState().notificationHistory).toEqual([]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
  });

  it("dedupes the same Pi completion across direct and Cloud notification paths", async () => {
    useWebStore.setState({ toastNotificationsEnabled: true, desktopNotificationsEnabled: false, soundAlertsEnabled: false });
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveNotificationContext: () => ({ projectName: "app" }),
      resolveSessionTitle: () => "Fallback title",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));
    const payload = {
      sourceKey: "task:pi-notify:dev_1:pis_1:epoch_1:7",
      kind: "success",
      title: "app / Build checkout flow is idle",
      message: "",
      color: "green",
      target: { deviceId: "dev_1", projectPath: "pi-project:proj_1", sessionID: "pis_1" },
    };

    await result.current.presentNotification({ ...payload, directDelivery: true });
    await result.current.presentNotification(payload);

    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it("uses a specific session id for the recent-idle marker", () => {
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

    expect(showNotification).not.toHaveBeenCalled();
    expect(useWebStore.getState().recentIdleSessions.ses_1234567890abcdef?.title).toBe("Session ses_1234...cdef");
  });

  it("does not post or create a cloud notification for task completion (ADR-0039)", () => {
    useWebStore.getState().addPendingTaskSession("ses_1", { title: "Build checkout flow", projectPath: "/workspace/app", deviceId: "dev_1" });
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveNotificationContext: () => ({ projectName: "app" }),
      resolveSessionTitle: () => "Fallback title",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));

    result.current.notifyTaskCompleted("ses_1");

    expect(useWebStore.getState().pendingTaskSessionIds).toEqual([]);
    expect(useWebStore.getState().pendingTaskSessions).toEqual({});
    expect(useWebStore.getState().recentIdleSessions.ses_1).toMatchObject({
      sessionID: "ses_1",
      title: "Build checkout flow",
      projectPath: "/workspace/app",
    });
  });

  it("does not double-show a task native notification when the actual PushManager has an active subscription during startup", async () => {
    useWebStore.setState({ desktopNotificationsEnabled: true, soundAlertsEnabled: false });
    const NotificationMock = window.Notification as unknown as { instances: Array<{ title: string; options?: NotificationOptions }>; permission: NotificationPermission };
    const originalPermission = NotificationMock.permission;
    NotificationMock.instances = [];
    NotificationMock.permission = "granted";
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const { result } = renderHook(() => useNotifications({
        notifiedPermissionIdsRef: { current: new Set() },
        notifiedQuestionIdsRef: { current: new Set() },
        resolveNotificationContext: () => ({ projectName: "app" }),
        resolveSessionTitle: () => "Fallback title",
        scrollMessagesToEnd: vi.fn(),
        sessionsRef: { current: [] },
        isPushSubscriptionActive: async () => true,
      }));

      await result.current.presentNotification({ sourceKey: "task:watch_1", kind: "success", title: "app / Build checkout flow is idle", message: "" });

      expect(NotificationMock.instances).toEqual([]);
      expect(showNotification).toHaveBeenCalled();
    } finally {
      NotificationMock.permission = originalPermission;
    }
  });

  it("shows a Pi completion natively even when a push subscription is active", async () => {
    useWebStore.setState({ desktopNotificationsEnabled: true, soundAlertsEnabled: false });
    const NotificationMock = window.Notification as unknown as { instances: Array<{ title: string; options?: NotificationOptions }>; permission: NotificationPermission };
    const originalPermission = NotificationMock.permission;
    NotificationMock.instances = [];
    NotificationMock.permission = "granted";
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const { result } = renderHook(() => useNotifications({
        notifiedPermissionIdsRef: { current: new Set() },
        notifiedQuestionIdsRef: { current: new Set() },
        resolveNotificationContext: () => ({ projectName: "app" }),
        resolveSessionTitle: () => "Fallback title",
        scrollMessagesToEnd: vi.fn(),
        sessionsRef: { current: [] },
        isPushSubscriptionActive: async () => true,
      }));

      await result.current.presentNotification({
        sourceKey: "task:pi-notify:dev_1:pis_1:epoch_1:7",
        kind: "success",
        title: "app / Build checkout flow is idle",
        message: "",
      });

      expect(NotificationMock.instances).toHaveLength(1);
    } finally {
      NotificationMock.permission = originalPermission;
    }
  });

  it("shows a page-context task native notification with the stable task tag when push is not active", async () => {
    useWebStore.setState({ desktopNotificationsEnabled: true, soundAlertsEnabled: false });
    const NotificationMock = window.Notification as unknown as {
      instances: Array<{ title: string; options?: NotificationOptions & { renotify?: boolean } }>;
      permission: NotificationPermission;
    };
    const originalPermission = NotificationMock.permission;
    NotificationMock.instances = [];
    NotificationMock.permission = "granted";
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const { result } = renderHook(() => useNotifications({
        notifiedPermissionIdsRef: { current: new Set() },
        notifiedQuestionIdsRef: { current: new Set() },
        resolveNotificationContext: () => ({ projectName: "app" }),
        resolveSessionTitle: () => "Fallback title",
        scrollMessagesToEnd: vi.fn(),
        sessionsRef: { current: [] },
        isPushSubscriptionActive: async () => false,
      }));

      await result.current.presentNotification({ sourceKey: "task:watch_1", kind: "success", title: "app / Build checkout flow is idle", message: "" });

      expect(NotificationMock.instances).toHaveLength(1);
      expect(NotificationMock.instances[0]?.title).toContain("Build checkout flow is idle");
      expect(NotificationMock.instances[0]?.options?.tag).toBe("task:watch_1");
      expect(NotificationMock.instances[0]?.options?.renotify).toBe(false);
    } finally {
      NotificationMock.permission = originalPermission;
    }
  });

  it("preserves non-task native notifications even when an active push subscription exists", async () => {
    useWebStore.setState({ desktopNotificationsEnabled: true, soundAlertsEnabled: false });
    const NotificationMock = window.Notification as unknown as { instances: Array<{ title: string; options?: NotificationOptions }>; permission: NotificationPermission };
    const originalPermission = NotificationMock.permission;
    NotificationMock.instances = [];
    NotificationMock.permission = "granted";
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const { result } = renderHook(() => useNotifications({
        notifiedPermissionIdsRef: { current: new Set() },
        notifiedQuestionIdsRef: { current: new Set() },
        resolveNotificationContext: () => ({ projectName: "app" }),
        resolveSessionTitle: () => "Fallback title",
        scrollMessagesToEnd: vi.fn(),
        sessionsRef: { current: [] },
        isPushSubscriptionActive: async () => true,
      }));

      await result.current.presentNotification({ sourceKey: "permission:dev_1:perm_1", kind: "warning", title: "opencode needs approval", message: "app: Approve deploy needs approval." });

      expect(NotificationMock.instances).toHaveLength(1);
      expect(NotificationMock.instances[0]?.options?.tag).toBeUndefined();
    } finally {
      NotificationMock.permission = originalPermission;
    }
  });

  it("shows an interaction native notification with the stable source key tag when push is not active", async () => {
    useWebStore.setState({ desktopNotificationsEnabled: true, soundAlertsEnabled: false });
    const NotificationMock = window.Notification as unknown as {
      instances: Array<{ title: string; options?: NotificationOptions & { renotify?: boolean } }>;
      permission: NotificationPermission;
    };
    const originalPermission = NotificationMock.permission;
    NotificationMock.instances = [];
    NotificationMock.permission = "granted";
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const { result } = renderHook(() => useNotifications({
        notifiedPermissionIdsRef: { current: new Set() },
        notifiedQuestionIdsRef: { current: new Set() },
        resolveNotificationContext: () => ({ projectName: "app" }),
        resolveSessionTitle: () => "Fallback title",
        scrollMessagesToEnd: vi.fn(),
        sessionsRef: { current: [] },
        isPushSubscriptionActive: async () => false,
      }));

      await result.current.presentNotification({ sourceKey: "opencode:dev_1:ses_1:permission:per_1", kind: "warning", title: "opencode needs approval", message: "app: Approve deploy needs approval." });

      expect(NotificationMock.instances).toHaveLength(1);
      expect(NotificationMock.instances[0]?.options?.tag).toBe("opencode:dev_1:ses_1:permission:per_1");
      expect(NotificationMock.instances[0]?.options?.renotify).toBe(false);
    } finally {
      NotificationMock.permission = originalPermission;
    }
  });

  it("suppresses the interaction native notification while an active push subscription exists (ADR-0083)", async () => {
    useWebStore.setState({ desktopNotificationsEnabled: true, soundAlertsEnabled: false });
    const NotificationMock = window.Notification as unknown as { instances: Array<{ title: string; options?: NotificationOptions }>; permission: NotificationPermission };
    const originalPermission = NotificationMock.permission;
    NotificationMock.instances = [];
    NotificationMock.permission = "granted";
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const { result } = renderHook(() => useNotifications({
        notifiedPermissionIdsRef: { current: new Set() },
        notifiedQuestionIdsRef: { current: new Set() },
        resolveNotificationContext: () => ({ projectName: "app" }),
        resolveSessionTitle: () => "Fallback title",
        scrollMessagesToEnd: vi.fn(),
        sessionsRef: { current: [] },
        isPushSubscriptionActive: async () => true,
      }));

      await result.current.presentNotification({ sourceKey: "pi:dev_1:pi-approval:appr_1", kind: "warning", title: "Pi needs approval", message: "app: Pi wants to edit README.md." });

      // The service worker owns the native notification; the page still shows
      // its toast.
      expect(NotificationMock.instances).toEqual([]);
      expect(showNotification).toHaveBeenCalled();
    } finally {
      NotificationMock.permission = originalPermission;
    }
  });

  it("includes project and session context in permission notifications", () => {
    const openNotificationTarget = vi.fn();
    const existingNotification = { id: "n_existing", title: "Existing task notice", message: "", color: "green", createdAt: 1 };
    useWebStore.setState({ notificationHistory: [existingNotification], notificationUnreadCount: 1 });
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

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: "app / Deploy session: Approve deploy needs approval." }));
    const toastOptions = showNotification.mock.calls[0]?.[0] as { onClick?: () => void };
    toastOptions.onClick?.();
    expect(openNotificationTarget).toHaveBeenCalledWith({ deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" });
    expect(useWebStore.getState().notificationHistory).toEqual([existingNotification]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("keeps Pi path and command details out of generic notifications and history", () => {
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
      resolveNotificationContext: () => ({ projectName: "Pi project", sessionName: "Refactor" }),
      resolveSessionTitle: () => "Refactor",
      scrollMessagesToEnd: vi.fn(),
      sessionsRef: { current: [] },
    }));
    result.current.notifyPiApprovalRequested({
      id: "pia_1",
      deviceId: "dev_1",
      projectPath: "pi-project:pip_1",
      sessionId: "pis_1",
      tool: "bash",
      command: "printf private-command",
      reviewerFeedback: "The command might expose a private credential.",
      createdAt: "2026-08-21T09:00:00Z",
      expiresAt: "2026-08-21T09:05:00Z",
    });
    result.current.notifyPiApprovalRequested({
      id: "pia_2",
      deviceId: "dev_1",
      projectPath: "pi-project:pip_1",
      sessionId: "pis_1",
      tool: "write",
      path: "/Users/alice/private/file.ts",
      createdAt: "2026-08-21T09:00:00Z",
      expiresAt: "2026-08-21T09:05:00Z",
    });

    const notification = JSON.stringify(showNotification.mock.calls);
    expect(notification).toContain("Pi needs tool approval");
    expect(notification).not.toContain("printf private-command");
    expect(notification).not.toContain("The command might expose a private credential.");
    expect(notification).not.toContain("/Users/alice/private/file.ts");
    expect(useWebStore.getState().notificationHistory).toEqual([]);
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
    const { result } = renderHook(() => useNotifications({
      notifiedPermissionIdsRef: { current: new Set() },
      notifiedQuestionIdsRef: { current: new Set() },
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
    expect(useWebStore.getState().notificationHistory).toEqual([]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
  });
});
