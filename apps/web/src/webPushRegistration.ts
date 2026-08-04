export const WEB_PUSH_SERVICE_WORKER_URL = "/sw.js";
export const WEB_PUSH_MESSAGE_EVENT = "code-mirror-push";

export type PushMessageEvent = {
  type: typeof WEB_PUSH_MESSAGE_EVENT;
  payload: unknown;
};

export type PushMessageListener = (message: PushMessageEvent) => void;

export type RegisterServiceWorkerResult =
  | { kind: "registered"; registration: ServiceWorkerRegistration }
  | { kind: "unsupported" }
  | { kind: "failed"; error: Error };

export async function registerServiceWorker(): Promise<RegisterServiceWorkerResult> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return { kind: "unsupported" };
  }
  try {
    const registration = await navigator.serviceWorker.register(WEB_PUSH_SERVICE_WORKER_URL, {
      scope: "/",
    });
    return { kind: "registered", registration };
  } catch (error) {
    return { kind: "failed", error: error instanceof Error ? error : new Error("service worker registration failed") };
  }
}

export async function unregisterServiceWorker(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration(WEB_PUSH_SERVICE_WORKER_URL).catch(() => null);
  if (registration && typeof registration.unregister === "function") {
    await registration.unregister().catch(() => undefined);
  }
}