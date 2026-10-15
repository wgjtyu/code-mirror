export const PUSH_VERSION = 1;
// Idle task completions keep their own prefix because the page treats them
// differently (ADR-0039). Interaction notifications (OpenCode permissions and
// questions, Pi approvals) share the same browser push channel (ADR-0083).
export const IDLE_SOURCE_PREFIX = "task:";
export const SOURCE_PREFIXES = [IDLE_SOURCE_PREFIX, "opencode:", "pi:"] as const;

export function isPushSourceKey(sourceKey: string): boolean {
  return SOURCE_PREFIXES.some((prefix) => sourceKey.startsWith(prefix));
}

export type PushPayload = {
  v: number;
  notificationId: string;
  sourceKey: string;
  title: string;
  body: string;
  url: string;
};

export type PushMessage = {
  type: "code-mirror-push";
  payload: PushPayload;
};

function isTrustedSameOriginPath(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (value.startsWith("/\\")) return false;
  try {
    if (typeof window === "undefined") return true;
    const expectedOrigin = window.location.origin;
    const parsed = new URL(value, expectedOrigin);
    return parsed.origin === expectedOrigin;
  } catch {
    return false;
  }
}

export function sanitizePushNavigationURL(rawURL: unknown, fallbackPath = "/notifications"): string {
  if (typeof rawURL !== "string" || !rawURL) return fallbackPath;
  try {
    const parsed = new URL(rawURL, window.location.origin);
    if (parsed.origin !== window.location.origin) return fallbackPath;
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return fallbackPath;
  }
}

export function validatePushPayload(raw: unknown): PushPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const payload = raw as Record<string, unknown>;
  if (payload.v !== PUSH_VERSION) return null;
  if (typeof payload.notificationId !== "string" || !payload.notificationId) return null;
  if (typeof payload.sourceKey !== "string" || !payload.sourceKey) return null;
  if (!isPushSourceKey(payload.sourceKey)) return null;
  if (typeof payload.title !== "string" || !payload.title) return null;
  if (typeof payload.body !== "string") return null;
  if (!isTrustedSameOriginPath(payload.url || "/notifications")) return null;
  return {
    v: PUSH_VERSION,
    notificationId: payload.notificationId,
    sourceKey: payload.sourceKey,
    title: payload.title.slice(0, 200),
    body: payload.body.slice(0, 400),
    url: sanitizePushNavigationURL(payload.url, "/notifications"),
  };
}

export function serializePushSubscription(
  subscription: PushSubscription,
): {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string };
} {
  const json = subscription.toJSON();
  const endpoint = json.endpoint || "";
  const keys = json.keys || {};
  return {
    endpoint,
    expirationTime: subscription.expirationTime ?? null,
    keys: {
      p256dh: keys.p256dh || "",
      auth: keys.auth || "",
    },
  };
}

export function urlBase64ToUint8Array(value: string): Uint8Array {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function pushBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function decodeApplicationServerKey(value: unknown): Uint8Array | null {
  if (typeof value === "string") {
    try {
      return urlBase64ToUint8Array(value);
    } catch {
      return null;
    }
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

export function subscriptionUsesApplicationServerKey(
  subscription: PushSubscription,
  applicationServerKey: string,
): boolean {
  const configured = decodeApplicationServerKey(applicationServerKey);
  const current = decodeApplicationServerKey(subscription.options?.applicationServerKey);
  if (!configured || !current) return false;
  return pushBytesEqual(configured, current);
}

export type PushSupport =
  | { kind: "unsupported"; reason: "no-service-worker" | "no-push-manager" | "no-notification" }
  | { kind: "ios-requires-installed" }
  | { kind: "ready" };

export function detectIOSDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isIPad = ua.includes("iPad") || (ua.includes("Macintosh") && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1);
  const isIPhone = ua.includes("iPhone");
  const isIOS = isIPad || isIPhone;
  if (!isIOS) return false;
  if (typeof window === "undefined") return true;
  const nav = navigator as Navigator & { standalone?: boolean };
  if (typeof nav.standalone === "boolean") return !nav.standalone;
  return typeof window.matchMedia === "function"
    ? !window.matchMedia("(display-mode: standalone)").matches
    : true;
}

export function detectPushSupport(): PushSupport {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return { kind: "unsupported", reason: "no-service-worker" };
  }
  if (typeof window === "undefined" || !("PushManager" in window)) {
    return { kind: "unsupported", reason: "no-push-manager" };
  }
  if (typeof window === "undefined" || !("Notification" in window)) {
    return { kind: "unsupported", reason: "no-notification" };
  }
  if (detectIOSDevice()) return { kind: "ios-requires-installed" };
  return { kind: "ready" };
}

export function subscriptionFromRegistration(
  registration: ServiceWorkerRegistration,
): Promise<PushSubscription | null> {
  return registration.pushManager.getSubscription().then((subscription) => subscription ?? null);
}