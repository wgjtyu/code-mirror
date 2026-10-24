import { act, renderHook } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWebStore } from "./store";
import { useNotifications } from "./useNotifications";

type Shown = { title: string; options: NotificationOptions & { renotify?: boolean } };

const shown: Shown[] = [];

class NotificationMock {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
  onclick: (() => void) | null = null;
  constructor(readonly title: string, readonly options?: NotificationOptions & { renotify?: boolean }) {
    shown.push({ title, options: options ?? {} });
  }
  close() {}
}

function renderNotifications(overrides: { isPushSubscriptionActive?: () => Promise<boolean> } = {}) {
  return renderHook(() =>
    useNotifications({
      notifiedPermissionIdsRef: { current: new Set<string>() },
      resolveNotificationContext: () => ({}),
      resolveSessionTitle: () => "",
      scrollMessagesToEnd: () => {},
      sessionsRef: { current: [] },
      isPushSubscriptionActive: overrides.isPushSubscriptionActive,
    }),
  );
}

beforeEach(() => {
  shown.length = 0;
  (globalThis as unknown as { Notification: unknown }).Notification = NotificationMock;
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  useWebStore.setState({
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: true,
    soundAlertsEnabled: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useNotifications in-app toast", () => {
  it("skips the floating toast for a Pi approval handled by the Inbox dialog", async () => {
    const show = vi.spyOn(notifications, "show");
    const { result } = renderNotifications({ isPushSubscriptionActive: async () => true });

    await act(async () => {
      await result.current.presentNotification({
        title: "Pi needs approval",
        message: "app: Pi needs tool approval.",
        sourceKey: "pi:dev_1:proj:native_1:pi-approval:pia_1",
      });
    });

    expect(show).not.toHaveBeenCalled();
  });

  it("keeps the floating toast for other notification kinds", async () => {
    const show = vi.spyOn(notifications, "show");
    const { result } = renderNotifications({ isPushSubscriptionActive: async () => true });

    await act(async () => {
      await result.current.presentNotification({
        title: "Session is idle",
        message: "",
        sourceKey: "task:pi-notify:dev_1:native_1:epoch:7",
        directDelivery: true,
      });
    });

    expect(show).toHaveBeenCalledTimes(1);
  });
});

describe("useNotifications native presentation", () => {
  it("tags a Pi completion with its source key so the push can merge with it", async () => {
    const { result } = renderNotifications();

    await act(async () => {
      await result.current.presentNotification({
        title: "Session is idle",
        message: "",
        sourceKey: "task:pi-notify:dev_1:native_1:epoch:7",
        directDelivery: true,
      });
    });

    expect(shown).toHaveLength(1);
    expect(shown[0].options.tag).toBe("task:pi-notify:dev_1:native_1:epoch:7");
    expect(shown[0].options.renotify).toBe(false);
  });

  it("leaves the native notification to the service worker when a push subscription is active", async () => {
    const { result } = renderNotifications({ isPushSubscriptionActive: async () => true });

    await act(async () => {
      await result.current.presentNotification({
        title: "Pi needs approval",
        message: "",
        sourceKey: "pi:dev_1:proj:native_1:pi-approval:pia_1",
      });
    });

    expect(shown).toHaveLength(0);
  });

  it("tags the interaction notification when no push subscription is active", async () => {
    const { result } = renderNotifications({ isPushSubscriptionActive: async () => false });

    await act(async () => {
      await result.current.presentNotification({
        title: "Pi needs approval",
        message: "",
        sourceKey: "pi:dev_1:proj:native_1:pi-approval:pia_1",
      });
    });

    expect(shown).toHaveLength(1);
    expect(shown[0].options.tag).toBe("pi:dev_1:proj:native_1:pi-approval:pia_1");
  });
});
