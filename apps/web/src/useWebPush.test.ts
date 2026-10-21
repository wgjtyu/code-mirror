import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWebStore } from "./store";
import { useWebPush } from "./useWebPush";
import { urlBase64ToUint8Array } from "./webPush";
import { clientID as clientIdentity } from "./clientIdentity";

const { getPushConfig, upsertPushSubscription, deletePushSubscription, reportPushActivity, logFrontend } = vi.hoisted(() => ({
  getPushConfig: vi.fn(),
  upsertPushSubscription: vi.fn(),
  deletePushSubscription: vi.fn(),
  reportPushActivity: vi.fn(),
  logFrontend: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  getPushConfig: (...args: unknown[]) => getPushConfig(...args),
  upsertPushSubscription: (...args: unknown[]) => upsertPushSubscription(...args),
  deletePushSubscription: (...args: unknown[]) => deletePushSubscription(...args),
  reportPushActivity: (...args: unknown[]) => reportPushActivity(...args),
  logFrontend: (...args: unknown[]) => logFrontend(...args),
}));

afterEach(() => {
  vi.restoreAllMocks();
  getPushConfig.mockReset();
  upsertPushSubscription.mockReset();
  deletePushSubscription.mockReset();
  reportPushActivity.mockReset();
  logFrontend.mockReset();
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
    setVisibility("visible");
  });

  function setVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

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
    }, expect.any(String));
    expect(result.current.subscriptionEndpoint).toBe("https://push.example.test/sub/1");
  });

  it("sends the browser client id with the subscription and the activity ack", async () => {
    installBrowserGlobals();
    getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    upsertPushSubscription.mockResolvedValue({ ok: true });
    reportPushActivity.mockResolvedValue({ ok: true });

    const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.status.state).toBe("subscribed"));

    const clientID = clientIdentity();
    expect(clientID).not.toBe("");
    expect(upsertPushSubscription).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/1" }), clientID);
    await waitFor(() => expect(reportPushActivity).toHaveBeenCalled());
    expect(reportPushActivity).toHaveBeenCalledWith("https://push.example.test/sub/1", expect.objectContaining({ clientID }));
  });

  it("reports activity on the heartbeat while the page is visible", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalled());
      const before = reportPushActivity.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(reportPushActivity.mock.calls.length).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report activity on the heartbeat while the page is hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });
      setVisibility("hidden");

      renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(upsertPushSubscription).toHaveBeenCalled());
      const before = reportPushActivity.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(reportPushActivity.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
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
    }, expect.any(String));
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
    }, expect.any(String));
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
    }, expect.any(String));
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
    }, expect.any(String));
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
    }, expect.any(String));
    expect(result.current.subscriptionEndpoint).toBe("https://push.example.test/sub/1");
  });

  describe("foreground activity acknowledgement", () => {
    function expectAck(endpoint: string) {
      expect(reportPushActivity).toHaveBeenCalledWith(endpoint, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    }

    it("acknowledges activity with the bound endpoint after a visible mount reconcile", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      expectAck("https://push.example.test/sub/1");
    });

    it("binds on a hidden mount but does not acknowledge until the page becomes visible", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });
      setVisibility("hidden");

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      expect(reportPushActivity).not.toHaveBeenCalled();

      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");
    });

    it("acknowledges on an ordinary visible pageshow without re-reconciling", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      getPushConfig.mockClear();
      reportPushActivity.mockClear();

      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");
      expect(getPushConfig).not.toHaveBeenCalled();
    });

    it("keeps baseline reconcile on persisted pageshow and acknowledges activity", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      getPushConfig.mockClear();
      reportPushActivity.mockClear();

      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      await waitFor(() => expect(getPushConfig).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalled());
      expectAck("https://push.example.test/sub/1");
    });

    it("acknowledges only when the page transitions from hidden to visible", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      reportPushActivity.mockClear();

      setVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(reportPushActivity).not.toHaveBeenCalled();

      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");
    });

    it("acknowledges after a valid SW message while visible", async () => {
      const { serviceWorker } = installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });
      const onPushMessage = vi.fn();

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1", onPushMessage }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      reportPushActivity.mockClear();
      onPushMessage.mockClear();

      await act(async () => {
        (navigator.serviceWorker as any).dispatchMessage({
          type: "code-mirror-push",
          payload: { v: 1, notificationId: "n_1", sourceKey: "task:watch_1", title: "t", body: "", url: "/notifications" },
        });
      });
      expect(onPushMessage).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");
    });

    it("does not acknowledge a valid SW message while hidden", async () => {
      const { serviceWorker } = installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });
      const onPushMessage = vi.fn();

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1", onPushMessage }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      setVisibility("hidden");
      reportPushActivity.mockClear();

      await act(async () => {
        (navigator.serviceWorker as any).dispatchMessage({
          type: "code-mirror-push",
          payload: { v: 1, notificationId: "n_1", sourceKey: "task:watch_1", title: "t", body: "", url: "/notifications" },
        });
      });
      expect(onPushMessage).toHaveBeenCalledTimes(1);
      expect(reportPushActivity).not.toHaveBeenCalled();
    });

    it("acknowledges on a visible online event", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      reportPushActivity.mockClear();

      window.dispatchEvent(new Event("online"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalled());
      expectAck("https://push.example.test/sub/1");
    });

    it("retries a pending failed visible ACK on a hidden online event without self-looping", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockRejectedValueOnce(new Error("network")).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      setVisibility("hidden");
      window.dispatchEvent(new Event("online"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(2));
      expectAck("https://push.example.test/sub/1");
    });

    it("sends exactly one trailing ACK after an in-flight ACK succeeds", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      const first = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      // A newer genuine activity arrives while the first ACK is still in flight.
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      await act(async () => {
        first.resolve({ ok: true });
      });
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(2));
      expectAck("https://push.example.test/sub/1");
    });

    it("sends exactly one trailing ACK after an in-flight ACK fails", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      const first = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      await act(async () => {
        first.reject(new Error("network"));
      });
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(2));
      expectAck("https://push.example.test/sub/1");
    });

    it("trails with the current bound endpoint when it changed from A to B mid-flight", async () => {
      const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
      const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
      const { registration, subscription } = installBrowserGlobals({
        subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
      });
      const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
      registration.pushManager.subscribe.mockResolvedValue(rotated);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: OLD_VAPID_KEY });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      const first = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");

      // Rotate to B while the first ACK (A) is still in flight.
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
      await act(async () => {
        await result.current.reconcile();
      });
      expect(upsertPushSubscription).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/2" }), expect.any(String));

      await act(async () => {
        first.resolve({ ok: true });
      });
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(2));
      expectAck("https://push.example.test/sub/2");
    });

    it("does not bind or acknowledge when the mount upsert fails", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockRejectedValue(new Error("boom"));
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(upsertPushSubscription).toHaveBeenCalled());
      expect(reportPushActivity).not.toHaveBeenCalled();

      // A later visible trigger still must not acknowledge an unbound endpoint.
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      expect(reportPushActivity).not.toHaveBeenCalled();
    });

    it("aborts and ignores in-flight activity when the account switches", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      const first = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });

      const { result, rerender } = renderHook(({ user }) => useWebPush({ currentUserId: user }), { initialProps: { user: "u_1" } });
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      await act(async () => {
        rerender({ user: "u_2" });
      });
      // The new identity reconciles and binds its own endpoint.
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(2));
      expectAck("https://push.example.test/sub/1");

      // Resolving the stale u_1 completion must not send another ACK.
      await act(async () => {
        first.resolve({ ok: true });
      });
      expect(reportPushActivity).toHaveBeenCalledTimes(2);
    });

    it("aborts and ignores in-flight activity on logout", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      const first = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });

      const { result, rerender } = renderHook(({ user }) => useWebPush({ currentUserId: user }), { initialProps: { user: "u_1" } });
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      await act(async () => {
        rerender({ user: "" });
      });
      expect(result.current.status.state).toBe("default");
      expect(reportPushActivity).toHaveBeenCalledTimes(1);

      await act(async () => {
        first.resolve({ ok: true });
      });
      expect(reportPushActivity).toHaveBeenCalledTimes(1);
    });

    it("acknowledges after an explicit Enable upsert succeeds", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      reportPushActivity.mockClear();

      await act(async () => {
        await result.current.subscribe();
      });
      expect(result.current.status.state).toBe("subscribed");
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");
    });

    it("does not acknowledge the old endpoint after the browser subscription disappears", async () => {
      const { registration } = installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      reportPushActivity.mockClear();

      // The browser subscription disappears (e.g. cleared in another tab).
      registration.pushManager.getSubscription.mockResolvedValue(null);
      await act(async () => {
        await result.current.reconcile();
      });
      expect(result.current.status.state).toBe("default");

      // A visible trigger must not acknowledge the unbound endpoint.
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      expect(reportPushActivity).not.toHaveBeenCalled();
    });

    it("does not acknowledge A or B when the replacement endpoint upsert fails", async () => {
      const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
      const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
      const { registration } = installBrowserGlobals({
        subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
      });
      const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
      registration.pushManager.subscribe.mockResolvedValue(rotated);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: OLD_VAPID_KEY });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      reportPushActivity.mockClear();

      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
      upsertPushSubscription.mockRejectedValue(new Error("boom"));
      await act(async () => {
        await result.current.reconcile();
      });
      expect(upsertPushSubscription).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/2" }), expect.any(String));

      // A later visible trigger must not acknowledge the failed replacement.
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      expect(reportPushActivity).not.toHaveBeenCalled();
    });

    it("clears a retained failed ACK when disabled", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      reportPushActivity.mockRejectedValueOnce(new Error("network")).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      await act(async () => {
        await result.current.disable();
      });
      expect(result.current.status.state).toBe("default");

      // A later visible trigger must not resurrect the cleared pending ACK.
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      expect(reportPushActivity).toHaveBeenCalledTimes(1);
    });

    it("clears a retained failed ACK when Cloud disables push", async () => {
      installBrowserGlobals();
      getPushConfig.mockResolvedValueOnce({ enabled: true, applicationServerKey: "BPsK0SuaPQ" }).mockResolvedValueOnce({ enabled: false });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      reportPushActivity.mockRejectedValueOnce(new Error("network")).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("subscribed"));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      await act(async () => {
        await result.current.reconcile();
      });
      expect(result.current.status.state).toBe("disabled");

      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      expect(reportPushActivity).toHaveBeenCalledTimes(1);
    });

    it("does not retry a retained ACK on hidden online when nothing is bound", async () => {
      const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
      const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
      const { registration } = installBrowserGlobals({
        subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
      });
      const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
      registration.pushManager.subscribe.mockResolvedValue(rotated);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: OLD_VAPID_KEY });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      const first = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      // Rotate to a replacement that fails to upsert while hidden, leaving no binding.
      setVisibility("hidden");
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
      upsertPushSubscription.mockRejectedValue(new Error("boom"));
      await act(async () => {
        await result.current.reconcile();
      });

      // The in-flight A ACK then fails, retaining A as pending against a null binding.
      await act(async () => {
        first.reject(new Error("network"));
      });

      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(reportPushActivity).toHaveBeenCalledTimes(1);
    });

    it("does not retry a retained ACK on hidden online after rotating to B", async () => {
      const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
      const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
      const { registration } = installBrowserGlobals({
        subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
      });
      const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
      registration.pushManager.subscribe.mockResolvedValue(rotated);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: OLD_VAPID_KEY });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      const first = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));

      // Rotate to B while hidden; B binds but no visible event queues an ACK.
      setVisibility("hidden");
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
      await act(async () => {
        await result.current.reconcile();
      });
      expect(upsertPushSubscription).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/2" }), expect.any(String));

      // The in-flight A ACK then fails, retaining A as pending against the B binding.
      await act(async () => {
        first.reject(new Error("network"));
      });

      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(reportPushActivity).toHaveBeenCalledTimes(1);
    });

    it("never restores or retries stale A once B replaced it and B's ACK is in flight", async () => {
      const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
      const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
      const { registration } = installBrowserGlobals({
        subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
      });
      const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
      registration.pushManager.subscribe.mockResolvedValue(rotated);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: OLD_VAPID_KEY });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      const aAck = deferred<{ ok: true }>();
      const bAck = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(aAck.promise).mockReturnValueOnce(bAck.promise);

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");

      // Replace A with B while A's ACK is still in flight; B's ACK starts.
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
      await act(async () => {
        await result.current.reconcile();
      });
      expect(upsertPushSubscription).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/2" }), expect.any(String));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(2));
      expectAck("https://push.example.test/sub/2");

      // A rejects with a non-AbortError; it must not restore itself as pending.
      await act(async () => {
        aAck.reject(new Error("network"));
      });
      // B resolves; its trailing must not flush a stale A retry.
      await act(async () => {
        bAck.resolve({ ok: true });
      });
      expect(reportPushActivity).toHaveBeenCalledTimes(2);
      expect(reportPushActivity.mock.calls.map(([endpoint]) => endpoint)).toEqual([
        "https://push.example.test/sub/1",
        "https://push.example.test/sub/2",
      ]);
    });

    it("never restores stale A for a hidden online when the replacement B is bound but never ACKs", async () => {
      const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
      const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
      const { registration } = installBrowserGlobals({
        subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
      });
      const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
      registration.pushManager.subscribe.mockResolvedValue(rotated);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: OLD_VAPID_KEY });
      upsertPushSubscription.mockResolvedValue({ ok: true });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      const aAck = deferred<{ ok: true }>();
      reportPushActivity.mockReturnValueOnce(aAck.promise).mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/1");

      // Replace A with B while hidden: B binds but no visible event queues a B ACK.
      setVisibility("hidden");
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
      await act(async () => {
        await result.current.reconcile();
      });
      expect(upsertPushSubscription).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/2" }), expect.any(String));
      expect(reportPushActivity).toHaveBeenCalledTimes(1);

      // A rejects with a non-AbortError after the replace.
      await act(async () => {
        aAck.reject(new Error("network"));
      });

      // A hidden online must not retry the stale A.
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(reportPushActivity).toHaveBeenCalledTimes(1);
      expect(reportPushActivity.mock.calls.map(([endpoint]) => endpoint)).toEqual(["https://push.example.test/sub/1"]);
    });

    it("never ACKs a stale A when B replaces it mid-upsert; B binds and ACKs on its own resolution", async () => {
      const OLD_VAPID_KEY = "AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAAbbbbccccdddd1111AAAA";
      const NEW_VAPID_KEY = "BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBBccccdddd2222BBBB";
      const { registration } = installBrowserGlobals({
        subscriptionOptions: { applicationServerKey: urlBase64ToUint8Array(OLD_VAPID_KEY).buffer as ArrayBuffer },
      });
      const rotated = makeSubscription("https://push.example.test/sub/2", "p2", "a2");
      registration.pushManager.subscribe.mockResolvedValue(rotated);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: OLD_VAPID_KEY });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const aUpsert = deferred<{ ok: true }>();
      const bUpsert = deferred<{ ok: true }>();
      upsertPushSubscription.mockReturnValueOnce(aUpsert.promise).mockReturnValueOnce(bUpsert.promise);

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      // A's mount upsert is in flight and nothing is bound yet.
      await waitFor(() => expect(upsertPushSubscription).toHaveBeenCalledTimes(1));
      expect(upsertPushSubscription).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/1" }), expect.any(String));
      expect(reportPushActivity).not.toHaveBeenCalled();

      // B replaces A while A's upsert is still pending; B's upsert stays in flight.
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: NEW_VAPID_KEY });
      await act(async () => {
        void result.current.reconcile();
      });
      await waitFor(() => expect(upsertPushSubscription).toHaveBeenCalledTimes(2));
      expect(upsertPushSubscription).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/2" }), expect.any(String));

      // Visible triggers while both upserts are pending must never ACK A.
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(reportPushActivity).not.toHaveBeenCalled();

      // A resolves late: the stale completion must not bind or ACK A.
      await act(async () => {
        aUpsert.resolve({ ok: true });
      });
      expect(reportPushActivity).not.toHaveBeenCalled();

      // B resolves: it binds and ACKs its own endpoint.
      await act(async () => {
        bUpsert.resolve({ ok: true });
      });
      await waitFor(() => expect(reportPushActivity).toHaveBeenCalledTimes(1));
      expectAck("https://push.example.test/sub/2");
    });

    it("does not restore the binding after Disable while the explicit subscribe upsert is pending", async () => {
      const { registration, subscription } = installBrowserGlobals();
      // No existing browser subscription so the initial reconcile stays default.
      registration.pushManager.getSubscription.mockResolvedValueOnce(null);
      getPushConfig.mockResolvedValue({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
      deletePushSubscription.mockResolvedValue({ deleted: true });
      reportPushActivity.mockResolvedValue({ ok: true });

      const upsert = deferred<{ ok: true }>();
      upsertPushSubscription.mockReturnValueOnce(upsert.promise);

      const { result } = renderHook(() => useWebPush({ currentUserId: "u_1" }));
      await waitFor(() => expect(result.current.status.state).toBe("default"));

      let subscribePromise!: Promise<void>;
      await act(async () => {
        subscribePromise = result.current.subscribe();
      });
      await waitFor(() => expect(upsertPushSubscription).toHaveBeenCalledTimes(1));
      expect(upsertPushSubscription).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://push.example.test/sub/1" }), expect.any(String));
      expect(reportPushActivity).not.toHaveBeenCalled();

      // Disable while the subscribe upsert is in flight clears the candidate.
      await act(async () => {
        await result.current.disable();
      });
      expect(result.current.status.state).toBe("default");

      // The late subscribe completion must not bind or ACK the stale endpoint.
      await act(async () => {
        upsert.resolve({ ok: true });
        await subscribePromise.catch(() => undefined);
      });
      expect(reportPushActivity).not.toHaveBeenCalled();

      // Visible triggers after the late completion must not ACK either.
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(reportPushActivity).not.toHaveBeenCalled();
    });
  });
});
