import { describe, expect, it } from "vitest";
import { SW_SOURCE } from "./swSource";

describe("apps/web/public/sw.js", () => {
  it("is a push-only worker that does not intercept fetches", () => {
    expect(SW_SOURCE).not.toMatch(/addEventListener\(\s*['"]fetch['"]/);
    expect(SW_SOURCE).not.toMatch(/caches\.open/);
    expect(SW_SOURCE).not.toMatch(/cache\.add/);
  });

  it("handles push and notificationclick", () => {
    expect(SW_SOURCE).toMatch(/addEventListener\(\s*['"]push['"]/);
    expect(SW_SOURCE).toMatch(/addEventListener\(\s*['"]notificationclick['"]/);
  });

  it("strictly validates the push payload shape and only displays for trusted source key prefixes", () => {
    expect(SW_SOURCE).toMatch(/SOURCE_PREFIXES\.some\(\(prefix\)\s*=>\s*payload\.sourceKey\.startsWith\(prefix\)\)/);
    expect(SW_SOURCE).toMatch(/const SOURCE_PREFIXES = \["task:", "opencode:", "pi:"\]/);
    expect(SW_SOURCE).toMatch(/payload\.v\s*!==\s*PUSH_VERSION/);
    expect(SW_SOURCE).toMatch(/typeof payload\.notificationId\s*!==\s*["']string["']/);
    expect(SW_SOURCE).toMatch(/typeof payload\.title\s*!==\s*["']string["']/);
  });

  it("routes a payload to a visible same-origin window client and skips the native notification", () => {
    expect(SW_SOURCE).toMatch(/findVisibleSameOriginClient/);
    expect(SW_SOURCE).toMatch(/client\.postMessage/);
    expect(SW_SOURCE).toMatch(/type:\s*['"]code-mirror-push['"]/);
    expect(SW_SOURCE).toMatch(/return\s*;[\s\S]*showNativeNotification/);
  });

  it("uses the source key as the notification tag with renotify disabled", () => {
    expect(SW_SOURCE).toMatch(/tag:\s*payload\.sourceKey/);
    expect(SW_SOURCE).toMatch(/renotify:\s*false/);
  });

  it("falls back to /notifications when the push payload has no safe URL", () => {
    expect(SW_SOURCE).toMatch(/isTrustedSameOriginPath\(payload\.url\s*\|\|\s*["']\/notifications["']\)/);
    expect(SW_SOURCE).toMatch(/sanitizeNavigationURL\(payload\.url,\s*["']\/notifications["']\)/);
  });

  it("opens /notifications when a clicked notification has no exact target", () => {
    expect(SW_SOURCE).toMatch(/const fallback = ["']\/notifications["']/);
    expect(SW_SOURCE).toMatch(/payload\.url\s*\|\|\s*["']\/notifications["']/);
  });

  it("only opens same-origin paths on notificationclick", () => {
    expect(SW_SOURCE).toMatch(/sanitizeNavigationURL/);
    expect(SW_SOURCE).toMatch(/clients\.openWindow/);
  });

  it("focuses an existing window client and navigates it to the session path when available", () => {
    expect(SW_SOURCE).toMatch(/client\.focus/);
    expect(SW_SOURCE).toMatch(/client\.navigate\(fallback\)/);
    expect(SW_SOURCE).toMatch(/clients\.matchAll\(\{ type:\s*['"]window['"]/);
  });

  it("only shows the native notification when no visible same-origin client exists", () => {
    expect(SW_SOURCE).toMatch(/findVisibleSameOriginClient\(\)/);
    expect(SW_SOURCE).toMatch(/visibilityState\s*!==\s*['"]visible['"]/);
  });
});