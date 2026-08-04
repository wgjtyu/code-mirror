import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PushConfig, deletePushSubscription, getPushConfig, logFrontend, upsertPushSubscription } from "./api";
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
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("online", handleOnline);
    window.addEventListener("pageshow", handlePageshow);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", handlePushMessage);
    }
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("pageshow", handlePageshow);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", handlePushMessage);
      }
    };
    function handleOnline() {
      void reconcileState();
    }
    function handlePageshow(event: PageTransitionEvent) {
      if (event.persisted) void reconcileState();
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
          next = await rotateSubscriptionKey(registration, existing, applicationServerKey);
        } else {
          next = existing;
        }
        const record = serializePushSubscription(next);
        setSubscription(next);
        setSubscriptionEndpoint(record.endpoint);
        setStatus({ state: "subscribed", subscriptionEndpoint: record.endpoint });
        try {
          await upsertPushSubscription(record);
        } catch (error) {
          if (!isAbortError(error)) {
            void logFrontend("warn", "web push subscription rebind failed", { error: errorMessage(error) });
          }
        }
      } else if (permissionNow === "denied") {
        setStatus({ state: "denied", reason: "permission-denied" });
      } else {
        setStatus({ state: "default", reason: "permission-default" });
      }
    } catch (error) {
      setStatus({ state: "error", message: errorMessage(error) });
    }
  }, [support.kind]);

  useEffect(() => {
    void reconcileState();
  }, [reconcileState, currentUserId]);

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
        next = await rotateSubscriptionKey(registration, existing, activeConfig.applicationServerKey);
      } else if (existing) {
        next = existing;
      } else {
        next = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(activeConfig.applicationServerKey).buffer as ArrayBuffer,
        });
      }
      setSubscription(next);
      const record = serializePushSubscription(next);
      setSubscriptionEndpoint(record.endpoint);
      await upsertPushSubscription(record);
      setStatus({ state: "subscribed", subscriptionEndpoint: record.endpoint });
    } catch (error) {
      setStatus({ state: "error", message: errorMessage(error) });
    }
  }, [support.kind]);

  const disable = useCallback(async () => {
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
  }, []);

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