import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PUSH_VERSION, detectIOSDevice, detectPushSupport, sanitizePushNavigationURL, subscriptionUsesApplicationServerKey, urlBase64ToUint8Array, validatePushPayload } from "./webPush";

describe("validatePushPayload", () => {
  it("accepts a well-formed task payload and clamps long fields", () => {
    const longTitle = "t".repeat(220);
    const longBody = "b".repeat(420);
    const payload = validatePushPayload({
      v: PUSH_VERSION,
      notificationId: "n_1",
      sourceKey: "task:watch_1",
      title: longTitle,
      body: longBody,
      url: "/devices/dev_1/projects/proj_1/sessions/ses_1",
    });
    expect(payload).toMatchObject({
      v: PUSH_VERSION,
      notificationId: "n_1",
      sourceKey: "task:watch_1",
      title: "t".repeat(200),
      body: "b".repeat(400),
      url: "/devices/dev_1/projects/proj_1/sessions/ses_1",
    });
  });

  it("rejects unknown versions", () => {
    expect(validatePushPayload({ v: 99, notificationId: "n", sourceKey: "task:x", title: "t", body: "", url: "/" })).toBeNull();
  });

  it("rejects payloads with untrusted source keys", () => {
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "permission:x", title: "t", body: "", url: "/" })).toBeNull();
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "share:x", title: "t", body: "", url: "/" })).toBeNull();
  });

  it("accepts interaction source keys (ADR-0083)", () => {
    for (const sourceKey of ["opencode:dev_1:ses_1:permission:per_1", "pi:dev_1:pi-approval:appr_1"]) {
      expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey, title: "t", body: "", url: "/" })).toMatchObject({ sourceKey });
    }
  });

  it("rejects payloads with empty title or notificationId", () => {
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "", sourceKey: "task:x", title: "t", body: "", url: "/" })).toBeNull();
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "task:x", title: "", body: "", url: "/" })).toBeNull();
  });

  it("rejects payloads with non-string URL or external URLs", () => {
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "task:x", title: "t", body: "", url: "https://evil.test/" })).toBeNull();
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "task:x", title: "t", body: "", url: "//evil.test/" })).toBeNull();
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "task:x", title: "t", body: "", url: 42 })).toBeNull();
  });

  it("accepts a missing or empty URL and falls back to /notifications", () => {
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "task:x", title: "t", body: "" })).toMatchObject({ url: "/notifications" });
    expect(validatePushPayload({ v: PUSH_VERSION, notificationId: "n", sourceKey: "task:x", title: "t", body: "", url: "" })).toMatchObject({ url: "/notifications" });
  });

  it("rejects null, primitives, and missing fields", () => {
    expect(validatePushPayload(null)).toBeNull();
    expect(validatePushPayload("not an object")).toBeNull();
    expect(validatePushPayload({})).toBeNull();
  });
});

describe("sanitizePushNavigationURL", () => {
  it("falls back to /notifications when the URL is missing or unsafe", () => {
    expect(sanitizePushNavigationURL(undefined)).toBe("/notifications");
    expect(sanitizePushNavigationURL("")).toBe("/notifications");
    expect(sanitizePushNavigationURL("https://evil.test/path")).toBe("/notifications");
    expect(sanitizePushNavigationURL("//evil.test/path")).toBe("/notifications");
  });

  it("preserves same-origin paths and search/hash", () => {
    expect(sanitizePushNavigationURL("/devices/dev_1/projects/p_1/sessions/s_1?foo=bar#frag")).toBe("/devices/dev_1/projects/p_1/sessions/s_1?foo=bar#frag");
  });
});

describe("subscriptionUsesApplicationServerKey", () => {
  const key = "BPsK0SuaPQ";
  const keyBytes = urlBase64ToUint8Array(key);

  function subscriptionWithKey(applicationServerKey: unknown) {
    return { options: { applicationServerKey } } as unknown as PushSubscription;
  }

  it("matches an ArrayBuffer key equal to the configured public key", () => {
    expect(subscriptionUsesApplicationServerKey(subscriptionWithKey(keyBytes.buffer as ArrayBuffer), key)).toBe(true);
  });

  it("matches typed-array and DOMString representations", () => {
    expect(subscriptionUsesApplicationServerKey(subscriptionWithKey(keyBytes), key)).toBe(true);
    expect(subscriptionUsesApplicationServerKey(subscriptionWithKey(key), key)).toBe(true);
  });

  it("returns false when the keys differ", () => {
    const other = urlBase64ToUint8Array("BPsK0SuaPQx");
    expect(subscriptionUsesApplicationServerKey(subscriptionWithKey(other.buffer as ArrayBuffer), key)).toBe(false);
  });

  it("returns false when a representation cannot be decoded", () => {
    expect(subscriptionUsesApplicationServerKey(subscriptionWithKey(keyBytes.buffer as ArrayBuffer), "!!not-base64!!")).toBe(false);
    expect(subscriptionUsesApplicationServerKey(subscriptionWithKey(42), key)).toBe(false);
  });

  it("returns false when options or the current key are missing", () => {
    expect(subscriptionUsesApplicationServerKey({} as PushSubscription, key)).toBe(false);
    expect(subscriptionUsesApplicationServerKey(subscriptionWithKey(null), key)).toBe(false);
  });
});

describe("detectIOSDevice / detectPushSupport (iOS 16.4+ home-screen requirement)", () => {
  let originalNavigator: Navigator;
  let originalPushManager: unknown;
  let originalNotification: unknown;

  beforeEach(() => {
    originalNavigator = globalThis.navigator;
    originalPushManager = (globalThis as { PushManager?: unknown }).PushManager;
    originalNotification = (globalThis as { Notification?: unknown }).Notification;
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true, writable: true });
    if (originalPushManager === undefined) {
      delete (globalThis as { PushManager?: unknown }).PushManager;
    } else {
      (globalThis as { PushManager?: unknown }).PushManager = originalPushManager;
    }
    if (originalNotification === undefined) {
      delete (globalThis as { Notification?: unknown }).Notification;
    } else {
      (globalThis as { Notification?: unknown }).Notification = originalNotification;
    }
  });

  function installNavigator(ua: string, extras: { standalone?: boolean; maxTouchPoints?: number; serviceWorker?: boolean } = {}) {
    const { standalone, maxTouchPoints, serviceWorker = true } = extras;
    const fakeNavigator: Record<string, unknown> = { userAgent: ua };
    if (serviceWorker) fakeNavigator.serviceWorker = {};
    if (standalone !== undefined) fakeNavigator.standalone = standalone;
    if (maxTouchPoints !== undefined) fakeNavigator.maxTouchPoints = maxTouchPoints;
    Object.defineProperty(globalThis, "navigator", { value: fakeNavigator, configurable: true, writable: true });
  }

  function installPushAPIs() {
    Object.defineProperty(globalThis, "PushManager", { value: function PushManager() {}, configurable: true, writable: true });
    (globalThis as { Notification?: unknown }).Notification = window.Notification;
  }

  it("reports unsupported when service workers are unavailable", () => {
    installNavigator("Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36", { serviceWorker: false });
    expect(detectPushSupport()).toEqual({ kind: "unsupported", reason: "no-service-worker" });
  });

  it("reports ready on a non-iOS browser with the push APIs", () => {
    installNavigator("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36");
    installPushAPIs();
    expect(detectPushSupport()).toEqual({ kind: "ready" });
    expect(detectIOSDevice()).toBe(false);
  });

  it("requires a Home Screen install on iPhone before push is offered", () => {
    installNavigator("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", { standalone: false });
    installPushAPIs();
    expect(detectIOSDevice()).toBe(true);
    expect(detectPushSupport()).toEqual({ kind: "ios-requires-installed" });
  });

  it("offers push on an installed iPhone Home Screen app", () => {
    installNavigator("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", { standalone: true });
    installPushAPIs();
    expect(detectIOSDevice()).toBe(false);
    expect(detectPushSupport()).toEqual({ kind: "ready" });
  });

  it("detects an iPad on a Macintosh user agent only when it has touch points", () => {
    installNavigator("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", { standalone: false, maxTouchPoints: 5 });
    installPushAPIs();
    expect(detectIOSDevice()).toBe(true);
    expect(detectPushSupport()).toEqual({ kind: "ios-requires-installed" });

    installNavigator("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", { standalone: true, maxTouchPoints: 5 });
    installPushAPIs();
    expect(detectIOSDevice()).toBe(false);
    expect(detectPushSupport()).toEqual({ kind: "ready" });
  });

  it("reports unsupported on iOS when the push manager is missing", () => {
    installNavigator("Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15", { standalone: true });
    expect(detectPushSupport()).toEqual({ kind: "unsupported", reason: "no-push-manager" });
  });
});