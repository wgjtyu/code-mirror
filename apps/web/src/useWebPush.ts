import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PushConfig, deletePushSubscription, getPushConfig, logFrontend, reportPushActivity, upsertPushSubscription } from "./api";
import { clientID } from "./clientIdentity";
import {
  WEB_PUSH_MESSAGE_EVENT,
  WEB_PUSH_SERVICE_WORKER_URL,
  registerServiceWorker,
  unregisterServiceWorker,
} from "./webPushRegistration";
import {
  PushPayload,
  detectPushSupport,
  serializePushSubscription,
  subscriptionUsesApplicationServerKey,
  urlBase64ToUint8Array,
  validatePushPayload,
} from "./webPush";

export type WebPushState =
  | "unsupported"
  | "not-installed"
  | "disabled"
  | "default"
  | "denied"
  | "subscribing"
  | "subscribed"
  | "error";

export type WebPushStatus = {
  state: WebPushState;
  message?: string;
  reason?: "ios-requires-installed" | "browser-unsupported" | "cloud-disabled" | "permission-denied" | "permission-default";
  subscriptionEndpoint?: string;
};

// PUSH_ACTIVITY_HEARTBEAT_MS 是可见页面上报活动的心跳间隔。
const PUSH_ACTIVITY_HEARTBEAT_MS = 60_000;

type WebNotificationPermission = NotificationPermission | "unsupported";

function getNotificationPermission(): WebNotificationPermission {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return window.Notification.permission;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isPageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

async function rotateSubscriptionKey(
  registration: ServiceWorkerRegistration,
  existing: PushSubscription,
  applicationServerKey: string,
): Promise<PushSubscription> {
  await deletePushSubscription(existing.endpoint).catch(() => undefined);
  await existing.unsubscribe().catch(() => undefined);
  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(applicationServerKey).buffer as ArrayBuffer,
  });
}

export function useWebPush({
  currentUserId,
  onPushMessage,
}: {
  currentUserId: string;
  onPushMessage?: (payload: PushPayload) => void;
}) {
  const [config, setConfig] = useState<PushConfig | null>(null);
  const [permission, setPermission] = useState<WebNotificationPermission>(() => getNotificationPermission());
  const [status, setStatus] = useState<WebPushStatus>(() => {
    const support = detectPushSupport();
    if (support.kind === "unsupported") {
      return { state: "unsupported", reason: "browser-unsupported", message: support.reason };
    }
    if (support.kind === "ios-requires-installed") {
      return { state: "not-installed", reason: "ios-requires-installed" };
    }
    return { state: "default" };
  });
  const [subscription, setSubscription] = useState<PushSubscription | null>(null);
  const [subscriptionEndpoint, setSubscriptionEndpoint] = useState<string | undefined>(undefined);
  const userIdRef = useRef(currentUserId);
  userIdRef.current = currentUserId;
  const permissionRef = useRef<WebNotificationPermission>(permission);
  const configRef = useRef<PushConfig | null>(null);
  const subscriptionRef = useRef<PushSubscription | null>(null);
  configRef.current = config;
  permissionRef.current = permission;
  subscriptionRef.current = subscription;
  const messageHandlerRef = useRef<((payload: PushPayload) => void) | undefined>(onPushMessage);
  messageHandlerRef.current = onPushMessage;

  // Independent foreground activity acknowledgement (ADR-0102), kept separate
  // from the browser subscription lifecycle. It records the last-activity
  // timestamp used for last-device push targeting (ADR-0099). A fresh epoch is
  // entered whenever the current user changes; stale in-flight completions are
  // ignored.
  const epochRef = useRef(0);
  const boundEndpointRef = useRef<string | null>(null);
  const activityGenerationRef = useRef(0);
  const pendingActivityRef = useRef<{ endpoint: string; generation: number } | null>(null);
  const activityAbortRef = useRef<AbortController | null>(null);

  const clearActivityBinding = useCallback(() => {
    activityAbortRef.current?.abort();
    activityAbortRef.current = null;
    pendingActivityRef.current = null;
    boundEndpointRef.current = null;
    activityGenerationRef.current += 1;
  }, []);

  const flushActivity = useCallback(async () => {
    if (activityAbortRef.current) return;
    const pending = pendingActivityRef.current;
    if (!pending) return;
    const epoch = epochRef.current;
    const generation = pending.generation;
    pendingActivityRef.current = null;
    const controller = new AbortController();
    activityAbortRef.current = controller;
    let failed = false;
    try {
      await reportPushActivity(pending.endpoint, { signal: controller.signal, clientID: clientID() });
    } catch (error) {
      if (!isAbortError(error)) failed = true;
    }
    // Only the dispatch that still owns the abort controller and the current
    // epoch may mutate activity state or schedule trailing work. A newer B ACK
    // already in flight owns a different controller, so a late A completion
    // returns without touching B.
    if (epochRef.current !== epoch) return;
    if (activityAbortRef.current !== controller) return;
    activityAbortRef.current = null;
    if (failed && !pendingActivityRef.current) {
      // Restore for retry only when still the current-generation, bound
      // request. An aborted/cleared/replaced ACK never restores.
      if (generation === activityGenerationRef.current && pending.endpoint === boundEndpointRef.current) {
        pendingActivityRef.current = pending;
      }
      return;
    }
    if (pendingActivityRef.current) void flushActivity();
  }, []);

  const requestActivity = useCallback(() => {
    if (!userIdRef.current) return;
    const endpoint = boundEndpointRef.current;
    if (!endpoint || !isPageVisible()) return;
    pendingActivityRef.current = { endpoint, generation: ++activityGenerationRef.current };
    void flushActivity();
  }, [flushActivity]);

  const retryPendingActivity = useCallback(() => {
    const pending = pendingActivityRef.current;
    if (!pending) return;
    if (pending.endpoint !== boundEndpointRef.current) {
      pendingActivityRef.current = null;
      return;
    }
    void flushActivity();
  }, [flushActivity]);

  // Returns a completion that binds the candidate endpoint and requests
  // activity after its upsert resolves, but only while the upsert is still the
  // current one: the same user identity, no clear/replacement/disable/logout in
  // the meantime (the generation is unchanged), and no different endpoint bound.
  const bindUpsertedEndpoint = useCallback(
    (record: { endpoint: string }) => {
      const identity = userIdRef.current;
      const bindingGeneration = activityGenerationRef.current;
      return () => {
        if (
          userIdRef.current === identity &&
          activityGenerationRef.current === bindingGeneration &&
          (boundEndpointRef.current === null || boundEndpointRef.current === record.endpoint)
        ) {
          boundEndpointRef.current = record.endpoint;
          requestActivity();
        }
      };
    },
    [requestActivity],
  );

  const support = useMemo(() => detectPushSupport(), []);

  const handlePushMessage = useCallback((event: MessageEvent) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const message = data as { type?: unknown; payload?: unknown };
    if (message.type !== WEB_PUSH_MESSAGE_EVENT) return;
    const payload = validatePushPayload(message.payload);
    if (!payload) return;
    const handler = messageHandlerRef.current;
    if (handler) handler(payload);
    requestActivity();
  }, [requestActivity]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("online", handleOnline);
    window.addEventListener("pageshow", handlePageshow);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", handlePushMessage);
    }
    // 活动心跳（ADR-0117）。页面可见时定期上报，让 Cloud 知道这个客户端
    // 还活着：连接计数无法覆盖浏览器被强杀的场景，Cloud 用这个时间兜底。
    // 页面切到后台时 requestActivity 不会发请求，心跳自然停摆。
    const heartbeat = window.setInterval(() => {
      if (!isPageVisible()) return;
      requestActivity();
    }, PUSH_ACTIVITY_HEARTBEAT_MS);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("pageshow", handlePageshow);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", handlePushMessage);
      }
      window.clearInterval(heartbeat);
    };
    function handleOnline() {
      void reconcileState();
      if (isPageVisible()) {
        requestActivity();
      } else {
        retryPendingActivity();
      }
    }
    function handlePageshow(event: PageTransitionEvent) {
      if (event.persisted) void reconcileState();
      requestActivity();
    }
    function handleVisibilityChange() {
      if (document.visibilityState === "visible") requestActivity();
    }
  }, []);

  const reconcileState = useCallback(async () => {
    if (!userIdRef.current) return;
    if (support.kind !== "ready") return;
    try {
      const nextConfig = await getPushConfig();
      setConfig(nextConfig);
      configRef.current = nextConfig;
      if (!nextConfig.enabled) {
        setStatus({ state: "disabled", reason: "cloud-disabled", message: "Cloud has disabled Web Push for this deployment." });
        const existing = subscriptionRef.current;
        if (existing) {
          await deletePushSubscription(existing.endpoint).catch(() => undefined);
          await existing.unsubscribe().catch(() => undefined);
          setSubscription(null);
          setSubscriptionEndpoint(undefined);
        }
        clearActivityBinding();
        return;
      }
      const result = await registerServiceWorker();
      if (result.kind === "unsupported") {
        setStatus({ state: "unsupported", reason: "browser-unsupported" });
        return;
      }
      if (result.kind === "failed") {
        setStatus({ state: "error", message: errorMessage(result.error) });
        return;
      }
      const registration = result.registration;
      const existing = await registration.pushManager.getSubscription();
      setSubscription(existing);
      setSubscriptionEndpoint(existing ? serializePushSubscription(existing).endpoint : undefined);
      const permissionNow = getNotificationPermission();
      setPermission(permissionNow);
      if (existing) {
        const applicationServerKey = nextConfig.applicationServerKey;
        let next: PushSubscription;
        if (applicationServerKey && !subscriptionUsesApplicationServerKey(existing, applicationServerKey)) {
          clearActivityBinding();
          next = await rotateSubscriptionKey(registration, existing, applicationServerKey);
        } else {
          next = existing;
        }
        const record = serializePushSubscription(next);
        if (record.endpoint !== boundEndpointRef.current) {
          clearActivityBinding();
        }
        setSubscription(next);
        setSubscriptionEndpoint(record.endpoint);
        setStatus({ state: "subscribed", subscriptionEndpoint: record.endpoint });
        const bind = bindUpsertedEndpoint(record);
        try {
          await upsertPushSubscription(record, clientID());
          bind();
        } catch (error) {
          if (!isAbortError(error)) {
            void logFrontend("warn", "web push subscription rebind failed", { error: errorMessage(error) });
          }
        }
      } else {
        clearActivityBinding();
        if (permissionNow === "denied") {
          setStatus({ state: "denied", reason: "permission-denied" });
        } else {
          setStatus({ state: "default", reason: "permission-default" });
        }
      }
    } catch (error) {
      setStatus({ state: "error", message: errorMessage(error) });
    }
  }, [support.kind, clearActivityBinding, bindUpsertedEndpoint]);

  useEffect(() => {
    void reconcileState();
  }, [reconcileState, currentUserId]);

  useEffect(() => {
    epochRef.current += 1;
    clearActivityBinding();
  }, [clearActivityBinding, currentUserId]);

  useEffect(() => {
    if (!currentUserId) {
      setSubscription(null);
      setSubscriptionEndpoint(undefined);
      if (subscriptionRef.current) {
        void deletePushSubscription(subscriptionRef.current.endpoint).catch(() => undefined);
        void subscriptionRef.current.unsubscribe().catch(() => undefined);
      }
      void unregisterServiceWorker().catch(() => undefined);
      setStatus({ state: "default", reason: "permission-default" });
    }
  }, [currentUserId]);

  const subscribe = useCallback(async () => {
    if (!userIdRef.current) return;
    if (support.kind !== "ready") return;
    const knownConfig = configRef.current;
    if (knownConfig && (!knownConfig.enabled || !knownConfig.applicationServerKey)) {
      setStatus({ state: "disabled", reason: "cloud-disabled" });
      return;
    }
    setStatus({ state: "subscribing" });
    try {
      const permissionNow = await window.Notification.requestPermission();
      setPermission(permissionNow);
      permissionRef.current = permissionNow;
      if (permissionNow === "denied") {
        setStatus({ state: "denied", reason: "permission-denied" });
        return;
      }
      let activeConfig = knownConfig;
      if (!activeConfig) {
        activeConfig = await getPushConfig();
        setConfig(activeConfig);
        configRef.current = activeConfig;
      }
      if (!activeConfig.enabled || !activeConfig.applicationServerKey) {
        setStatus({ state: "disabled", reason: "cloud-disabled" });
        return;
      }
      const result = await registerServiceWorker();
      if (result.kind === "unsupported") {
        setStatus({ state: "unsupported", reason: "browser-unsupported" });
        return;
      }
      if (result.kind === "failed") {
        setStatus({ state: "error", message: errorMessage(result.error) });
        return;
      }
      const registration = result.registration;
      const existing = await registration.pushManager.getSubscription();
      let next: PushSubscription;
      if (existing && !subscriptionUsesApplicationServerKey(existing, activeConfig.applicationServerKey)) {
        clearActivityBinding();
        next = await rotateSubscriptionKey(registration, existing, activeConfig.applicationServerKey);
      } else if (existing) {
        next = existing;
      } else {
        clearActivityBinding();
        next = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(activeConfig.applicationServerKey).buffer as ArrayBuffer,
        });
      }
      setSubscription(next);
      const record = serializePushSubscription(next);
      if (record.endpoint !== boundEndpointRef.current) {
        clearActivityBinding();
      }
      setSubscriptionEndpoint(record.endpoint);
      const bind = bindUpsertedEndpoint(record);
      await upsertPushSubscription(record, clientID());
      bind();
      setStatus({ state: "subscribed", subscriptionEndpoint: record.endpoint });
    } catch (error) {
      setStatus({ state: "error", message: errorMessage(error) });
    }
  }, [support.kind, clearActivityBinding, bindUpsertedEndpoint]);

  const disable = useCallback(async () => {
    clearActivityBinding();
    const existing = subscriptionRef.current;
    if (existing) {
      const record = serializePushSubscription(existing);
      await deletePushSubscription(record.endpoint).catch(() => undefined);
      await existing.unsubscribe().catch(() => undefined);
      setSubscription(null);
      setSubscriptionEndpoint(undefined);
    }
    const activeConfig = configRef.current;
    if (activeConfig && !activeConfig.enabled) {
      setStatus({ state: "disabled", reason: "cloud-disabled" });
    } else {
      setStatus({ state: "default", reason: "permission-default" });
    }
  }, [clearActivityBinding]);

  const isSubscriptionActive = useCallback(async (): Promise<boolean> => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return false;
    try {
      const registration = await navigator.serviceWorker.getRegistration(WEB_PUSH_SERVICE_WORKER_URL);
      if (!registration || typeof registration.pushManager?.getSubscription !== "function") return false;
      const existing = await registration.pushManager.getSubscription();
      return existing !== null;
    } catch {
      return false;
    }
  }, []);

  return {
    status,
    support,
    permission,
    config,
    subscriptionEndpoint,
    subscribe,
    disable,
    reconcile: reconcileState,
    isSubscriptionActive,
  } as const;
}

export function isPushPayload(value: unknown): value is PushPayload {
  return validatePushPayload(value) !== null;
}