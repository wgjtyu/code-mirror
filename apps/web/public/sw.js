// ADR-0039 push-only service worker. It does not intercept fetches or cache
// resources. It only handles push and notificationclick.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

const PUSH_VERSION = 1;
const SOURCE_PREFIXES = ["task:", "opencode:", "pi:"];

function isVisibleClient(client) {
  if (!client || typeof client !== "object") return false;
  if (client.visibilityState !== "visible") return false;
  if (!client.url || typeof client.url !== "string") return false;
  try {
    const clientURL = new URL(client.url);
    return clientURL.origin === self.location.origin;
  } catch {
    return false;
  }
}

async function findVisibleSameOriginClient() {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of clients) {
    if (isVisibleClient(client)) return client;
  }
  return null;
}

function isTrustedSameOriginPath(value) {
  if (typeof value !== "string" || !value) return false;
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (value.startsWith("/\\")) return false;
  try {
    const parsed = new URL(value, self.location.origin);
    return parsed.origin === self.location.origin && parsed.protocol === self.location.protocol;
  } catch {
    return false;
  }
}

function sanitizeNavigationURL(rawURL, fallbackPath) {
  if (typeof rawURL !== "string" || !rawURL) return fallbackPath;
  try {
    const parsed = new URL(rawURL, self.location.origin);
    if (parsed.origin !== self.location.origin) return fallbackPath;
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return fallbackPath;
  }
}

function validatePushPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const payload = raw;
  if (payload.v !== PUSH_VERSION) return null;
  if (typeof payload.notificationId !== "string" || !payload.notificationId) return null;
  if (typeof payload.sourceKey !== "string" || !payload.sourceKey) return null;
  if (!SOURCE_PREFIXES.some((prefix) => payload.sourceKey.startsWith(prefix))) return null;
  if (typeof payload.title !== "string" || !payload.title) return null;
  if (typeof payload.body !== "string") return null;
  if (!isTrustedSameOriginPath(payload.url || "/notifications")) return null;
  const url = sanitizeNavigationURL(payload.url, "/notifications");
  return {
    v: PUSH_VERSION,
    notificationId: payload.notificationId,
    sourceKey: payload.sourceKey,
    title: payload.title.slice(0, 200),
    body: payload.body.slice(0, 400),
    url,
  };
}

async function deliverToVisibleClient(payload, client) {
  try {
    client.postMessage({
      type: "code-mirror-push",
      payload,
    });
    return true;
  } catch {
    return false;
  }
}

async function showNativeNotification(payload) {
  if (!self.registration || typeof self.registration.showNotification !== "function") return;
  const options = {
    body: payload.body,
    tag: payload.sourceKey,
    renotify: false,
    requireInteraction: false,
    data: { url: payload.url, notificationId: payload.notificationId, sourceKey: payload.sourceKey },
    badge: "/apple-touch-icon.png",
    icon: "/apple-touch-icon.png",
  };
  try {
    await self.registration.showNotification(payload.title, options);
  } catch {
    // Ignore display failures; the push payload is durable in Cloud history.
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    if (!event.data) return;
    let parsed;
    try {
      parsed = event.data.json();
    } catch {
      return;
    }
    const payload = validatePushPayload(parsed);
    if (!payload) return;
    const client = await findVisibleSameOriginClient();
    if (client) {
      await deliverToVisibleClient(payload, client);
      return;
    }
    await showNativeNotification(payload);
  })());
});

async function focusOrNavigateTo(payload) {
  const fallback = payload.url || "/notifications";
  const existing = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of existing) {
    if (!client || typeof client.url !== "string") continue;
    try {
      const parsed = new URL(client.url);
      if (parsed.origin !== self.location.origin) continue;
      if (typeof client.focus === "function") await client.focus();
      if (client.url !== fallback && typeof client.navigate === "function") {
        await client.navigate(fallback).catch(() => undefined);
      }
      return;
    } catch {
      continue;
    }
  }
  if (typeof self.clients.openWindow === "function") {
    await self.clients.openWindow(fallback).catch(() => undefined);
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const raw = event.notification && event.notification.data;
  const fallback = "/notifications";
  let url = fallback;
  if (raw && typeof raw === "object" && typeof raw.url === "string") {
    url = sanitizeNavigationURL(raw.url, fallback);
  }
  const payload = { url };
  event.waitUntil(focusOrNavigateTo(payload));
});