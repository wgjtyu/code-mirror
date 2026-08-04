import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWebStore } from "./store";
import { useWebPush } from "./useWebPush";
import { urlBase64ToUint8Array } from "./webPush";

const { getPushConfig, upsertPushSubscription, deletePushSubscription } = vi.hoisted(() => ({
  getPushConfig: vi.fn(),
  upsertPushSubscription: vi.fn(),
  deletePushSubscription: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  getPushConfig: (...args: unknown[]) => getPushConfig(...args),
  upsertPushSubscription: (...args: unknown[]) => upsertPushSubscription(...args),
  deletePushSubscription: (...args: unknown[]) => deletePushSubscription(...args),
}));

afterEach(() => {
  vi.restoreAllMocks();
  getPushConfig.mockReset();
  upsertPushSubscription.mockReset();
  deletePushSubscription.mockReset();
  useWebStore.setState({
    notificationHistory: [],
    notificationUnreadCount: 0,
  });
});

describe("useWebPush (jsdom has no service worker)", () => {
  beforeEach(() => {
    // jsdom does not provide navigator.serviceWorker; detectPushSupport() must
    // return the unsupported branch and the hook must not call the backend.
    expect("serviceWorker" in navigator).toBe(false);
  });

  it("reports unsupported when neither ServiceWorker nor PushManager is available", async () => {
    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    expect(result.current.status.state).toBe("unsupported");
    expect(result.current.status.reason).toBe("browser-unsupported");
    expect(getPushConfig).not.toHaveBeenCalled();
  });

  it("does not call backend APIs when there is no authenticated user", async () => {
    renderHook(() => useWebPush({ currentUserId: "" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getPushConfig).not.toHaveBeenCalled();
    expect(upsertPushSubscription).not.toHaveBeenCalled();
  });
});

describe("useWebPush with mocked ServiceWorker + PushManager", () => {
  let originalNavigator: Navigator;
  let originalWindow: typeof window;

  beforeEach(() => {
    // Save originals before redefining.
    originalNavigator = globalThis.navigator;
    originalWindow = globalThis.window;
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
  });

  function makeSubscription(endpoint: string, p256dh: string, auth: string, options: { applicationServerKey?: ArrayBuffer | null } = {}) {
    return {
      endpoint,
      expirationTime: null,
      options,
      toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
      unsubscribe: vi.fn(async () => true),
    };
  }

  function installBrowserGlobals(options: { subscriptionOptions?: { applicationServerKey?: ArrayBuffer | null } } = {}) {
    const listeners = new Set<(event: MessageEvent) => void>();
    const subscriptionEndpoint = "https://push.example.test/sub/1";
    // The default fixture represents a subscription created with the default
    // config key "BPsK0SuaPQ"; tests that exercise VAPID rotation override it.
    const subscriptionOptions = options.subscriptionOptions ?? {
      applicationServerKey: urlBase64ToUint8Array("BPsK0SuaPQ").buffer as ArrayBuffer,
    };
    const subscription = {
      endpoint: subscriptionEndpoint,
      expirationTime: null,
      options: subscriptionOptions,
      toJSON: () => ({ endpoint: subscriptionEndpoint, keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: vi.fn(async () => true),
    };
    const getSubscription = vi.fn(async (): Promise<typeof subscription | null> => subscription);
    const registration = {
      pushManager: {
        getSubscription,
        subscribe: vi.fn(async (_options?: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer }) => subscription),
      },
      showNotification: vi.fn(),
      unregister: vi.fn(async () => true),
    };
    const serviceWorker = {
      register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration),
      addEventListener: vi.fn((name: string, listener: (event: MessageEvent) => void) => {
        if (name === "message") listeners.add(listener);
      }),
      removeEventListener: vi.fn((name: string, listener: (event: MessageEvent) => void) => {
        if (name === "message") listeners.delete(listener);
      }),
    };
    const NotificationMock = class {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
      onclick: (() => void) | null = null;
      constructor(readonly title: string, readonly options?: NotificationOptions) {}
      close() {}
    };
    const fakeNavigator = {
      serviceWorker,
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
    } as unknown as Navigator;
    Object.defineProperty(globalThis, "navigator", { value: fakeNavigator, configurable: true, writable: true });
    (globalThis as unknown as { PushManager: unknown }).PushManager = function PushManager() {};
    (globalThis as unknown as { Notification: unknown }).Notification = NotificationMock;
    (globalThis as unknown as {
      navigator: { serviceWorker: { dispatchMessage: (data: unknown) => void } };
    }).navigator.serviceWorker.dispatchMessage = (data: unknown) => {
      const event = { data } as MessageEvent;
      listeners.forEach((listener) => listener(event));
    };
    return { registration, subscription, serviceWorker, NotificationMock };
  }

  it("reconciles an existing subscription and rebinds it to the server on mount", async () => {
    const { registration } = installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });

    const { result } = renderHook(({ user }) => useWebPush({ currentUserId: user }), { initialProps: { user: "u_1" } });

    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
    expect(registration.pushManager.getSubscription).toHaveBeenCalled();
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      endpoint: "https://push.example.test/sub/1",
      expirationTime: null,
      keys: { p256dh: "p", auth: "a" },
    });
    expect(result.current.subscriptionEndpoint).toBe("https://push.example.test/sub/1");
  });

  it("subscribes, upserts the server subscription, and reports subscribed state", async () => {
    installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("default"));
    await act(async () => {
      await result.current.subscribe();
    });
    expect(upsertPushSubscription).toHaveBeenCalled();
    expect(result.current.status.state).toBe("subscribed");
  });

  it("disables by unsubscribing and removing the server-side subscription", async () => {
    const { subscription } = installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    deletePushSubscription.mockResolvedValue({ deleted: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
    await act(async () => {
      await result.current.disable();
    });
    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(deletePushSubscription).toHaveBeenCalledWith("https://push.example.test/sub/1");
    expect(result.current.status.state).toBe("default");
  });

  it("marks state disabled and tears down the local subscription when Cloud disables push", async () => {
    const { subscription } = installBrowserGlobals();
    getPushConfig.mockResolvedValueOnce({ enabled: true, applicationServerKey: "BPsK0SuaPQ" }).mockResolvedValueOnce({ enabled: false });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    deletePushSubscription.mockResolvedValue({ deleted: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
    await act(async () => {
      await result.current.reconcile();
    });
    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(deletePushSubscription).toHaveBeenCalledWith("https://push.example.test/sub/1");
    expect(result.current.status.state).toBe("disabled");
    expect(result.current.status.reason).toBe("cloud-disabled");
  });

  it("does not subscribe without a VAPID applicationServerKey in the config", async () => {
    const { registration } = installBrowserGlobals();
    // Pretend the browser has no current subscription yet.
    registration.pushManager.getSubscription.mockResolvedValueOnce(null);
    getPushConfig.mockResolvedValue({ enabled: true });
    upsertPushSubscription.mockResolvedValue({ ok: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("default"));

    await act(async () => {
      await result.current.subscribe();
    });

    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(upsertPushSubscription).not.toHaveBeenCalled();
    expect(result.current.status.state).toBe("disabled");
  });

  it("forwards service-worker push messages to the supplied handler", async () => {
    const { serviceWorker } = installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    const onPushMessage = vi.fn();
    renderHook(() => useWebPush({ currentUserId: "u_1", onPushMessage }));

    await waitFor(() => expect(serviceWorker.addEventListener).toHaveBeenCalledWith("message", expect.any(Function)));
    // dispatch a valid message
    await act(async () => {
      (navigator.serviceWorker as any).dispatchMessage({
        type: "code-mirror-push",
        payload: {
          v: 1,
          notificationId: "n_1",
          sourceKey: "task:watch_1",
          title: "Task idle",
          body: "",
          url: "/devices/dev_1/projects/p_1/sessions/s_1",
        },
      });
    });
    expect(onPushMessage).toHaveBeenCalledWith(expect.objectContaining({ notificationId: "n_1" }));

    // invalid messages are ignored
    await act(async () => {
      (navigator.serviceWorker as any).dispatchMessage({
        type: "code-mirror-push",
        payload: { v: 1, notificationId: "n_2", sourceKey: "permission:x", title: "t", body: "", url: "/" },
      });
      (navigator.serviceWorker as any).dispatchMessage({
        type: "other",
        payload: {},
      });
    });
    expect(onPushMessage).toHaveBeenCalledTimes(1);
  });

  it("tears down the subscription and service worker on logout", async () => {
    const { subscription, serviceWorker } = installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    deletePushSubscription.mockResolvedValue({ deleted: true });

    const { result, rerender } = renderHook(({ user }) => useWebPush({ currentUserId: user }), { initialProps: { user: "u_1" } });
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));

    await act(async () => {
      rerender({ user: "" });
    });

    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(deletePushSubscription).toHaveBeenCalledWith("https://push.example.test/sub/1");
    expect(serviceWorker.getRegistration).toHaveBeenCalled();
    expect(result.current.status.state).toBe("default");
    expect(result.current.subscriptionEndpoint).toBeUndefined();
  });

  it("re-binds the existing subscription when switching accounts", async () => {
    installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });

    const { result, rerender } = renderHook(({ user }) => useWebPush({ currentUserId: user }), { initialProps: { user: "u_1" } });
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
    expect(upsertPushSubscription).toHaveBeenCalledTimes(1);

    await act(async () => {
      rerender({ user: "u_2" });
    });
    await waitFor(() => expect(upsertPushSubscription).toHaveBeenCalledTimes(2));
    expect(result.current.status.state).toBe("subscribed");
    expect(result.current.subscriptionEndpoint).toBe("https://push.example.test/sub/1");
  });

  it("reports denied when the user refuses the notification permission prompt", async () => {
    const { registration } = installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    // No existing subscription so the initial reconcile has nothing to rebind.
    registration.pushManager.getSubscription.mockResolvedValueOnce(null);
    (window.Notification as unknown as { requestPermission: () => Promise<NotificationPermission> }).requestPermission =
      vi.fn<() => Promise<NotificationPermission>>(async () => "denied");

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("default"));
    await act(async () => {
      await result.current.subscribe();
    });
    expect(result.current.status.state).toBe("denied");
    expect(result.current.status.reason).toBe("permission-denied");
    expect(upsertPushSubscription).not.toHaveBeenCalled();
  });

  it("loads push config during subscribe when the initial reconcile has not finished", async () => {
    const { registration } = installBrowserGlobals();
    upsertPushSubscription.mockResolvedValue({ ok: true });
    // The initial reconcile fetch stays pending so the config has not loaded
    // when the user clicks Enable push.
    const pendingConfig = new Promise<{ enabled: boolean; applicationServerKey: string }>(() => {});
    getPushConfig.mockReturnValueOnce(pendingConfig);
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status.state).toBe("default");
    expect(result.current.config).toBeNull();

    await act(async () => {
      await result.current.subscribe();
    });

    expect(getPushConfig).toHaveBeenCalledTimes(2);
    expect(upsertPushSubscription).toHaveBeenCalled();
    expect(registration.pushManager.getSubscription).toHaveBeenCalled();
    expect(result.current.status.state).toBe("subscribed");
  });

  it("rotates an existing subscription when reconcile sees a new VAPID key", async () => {
    const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
    const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
    const { registration, subscription } = installBrowserGlobals({
      subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
    });
    const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
    registration.pushManager.subscribe.mockResolvedValue(rotated);
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    deletePushSubscription.mockResolvedValue({ deleted: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));

    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(deletePushSubscription).toHaveBeenCalledWith("https://push.example.test/sub/1");
    expect(registration.pushManager.subscribe).toHaveBeenCalledTimes(1);
    const subscribeCall = registration.pushManager.subscribe.mock.calls[0]?.[0];
    expect(new Uint8Array(subscribeCall!.applicationServerKey)).toEqual(urlBase64ToUint8Array(NEW_VAPID_KEY));
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      endpoint: "https://push.example.test/sub/2",
      expirationTime: null,
      keys: { p256dh: "p2", auth: "a2" },
    });
    expect(result.current.subscriptionEndpoint).toBe("https://push.example.test/sub/2");
  });

  it("rotates an existing subscription when the VAPID key changed during explicit subscribe", async () => {
    const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
    const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
    const { registration, subscription } = installBrowserGlobals({
      subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
    });
    const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
    registration.pushManager.subscribe.mockResolvedValue(rotated);
    // Keep the initial reconcile from observing the config so the rotation runs
    // through the explicit subscribe path instead.
    const pendingConfig = new Promise<{ enabled: boolean; applicationServerKey: string }>(() => {});
    getPushConfig.mockReturnValueOnce(pendingConfig);
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    deletePushSubscription.mockResolvedValue({ deleted: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.config).toBeNull();

    await act(async () => {
      await result.current.subscribe();
    });

    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(deletePushSubscription).toHaveBeenCalledWith("https://push.example.test/sub/1");
    expect(registration.pushManager.subscribe).toHaveBeenCalledTimes(1);
    const subscribeCall = registration.pushManager.subscribe.mock.calls[0]?.[0];
    expect(new Uint8Array(subscribeCall!.applicationServerKey)).toEqual(urlBase64ToUint8Array(NEW_VAPID_KEY));
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      endpoint: "https://push.example.test/sub/2",
      expirationTime: null,
      keys: { p256dh: "p2", auth: "a2" },
    });
    expect(result.current.status.state).toBe("subscribed");
  });

  it("recreates an existing subscription on mount when its applicationServerKey is null", async () => {
    const CURRENT_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
    const { registration, subscription } = installBrowserGlobals({
      subscriptionOptions: { applicationServerKey: null },
    });
    const recreated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
    registration.pushManager.subscribe.mockResolvedValue(recreated);
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: CURRENT_VAPID_KEY });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    deletePushSubscription.mockResolvedValue({ deleted: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));

    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(deletePushSubscription).toHaveBeenCalledWith("https://push.example.test/sub/1");
    expect(registration.pushManager.subscribe).toHaveBeenCalledTimes(1);
    const subscribeCall = registration.pushManager.subscribe.mock.calls[0]?.[0];
    expect(new Uint8Array(subscribeCall!.applicationServerKey)).toEqual(urlBase64ToUint8Array(CURRENT_VAPID_KEY));
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      endpoint: "https://push.example.test/sub/2",
      expirationTime: null,
      keys: { p256dh: "p2", auth: "a2" },
    });
    expect(result.current.subscriptionEndpoint).toBe("https://push.example.test/sub/2");
  });

  it("recreates an existing subscription during explicit Enable when its applicationServerKey is null", async () => {
    const CURRENT_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
    const { registration, subscription } = installBrowserGlobals({
      subscriptionOptions: { applicationServerKey: null },
    });
    const recreated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
    registration.pushManager.subscribe.mockResolvedValue(recreated);
    // Keep the initial reconcile from observing the config so the rotation runs
    // through the explicit subscribe path instead.
    const pendingConfig = new Promise<{ enabled: boolean; applicationServerKey: string }>(() => {});
    getPushConfig.mockReturnValueOnce(pendingConfig);
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: CURRENT_VAPID_KEY });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    deletePushSubscription.mockResolvedValue({ deleted: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.config).toBeNull();

    await act(async () => {
      await result.current.subscribe();
    });

    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(deletePushSubscription).toHaveBeenCalledWith("https://push.example.test/sub/1");
    expect(registration.pushManager.subscribe).toHaveBeenCalledTimes(1);
    const subscribeCall = registration.pushManager.subscribe.mock.calls[0]?.[0];
    expect(new Uint8Array(subscribeCall!.applicationServerKey)).toEqual(urlBase64ToUint8Array(CURRENT_VAPID_KEY));
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      endpoint: "https://push.example.test/sub/2",
      expirationTime: null,
      keys: { p256dh: "p2", auth: "a2" },
    });
    expect(result.current.status.state).toBe("subscribed");
  });

  it("keeps an existing subscription when its VAPID key matches the configured key", async () => {
    const VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
    const { registration, subscription } = installBrowserGlobals({
      subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(VAPID_KEY).buffer as ArrayBuffer },
    });
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: VAPID_KEY });
    upsertPushSubscription.mockResolvedValue({ ok: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));

    expect(subscription.unsubscribe).not.toHaveBeenCalled();
    expect(deletePushSubscription).not.toHaveBeenCalled();
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      endpoint: "https://push.example.test/sub/1",
      expirationTime: null,
      keys: { p256dh: "p", auth: "a" },
    });
    expect(result.current.subscriptionEndpoint).toBe("https://push.example.test/sub/1");
  });
});
