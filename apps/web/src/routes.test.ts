import { describe, it, expect } from "vitest";
import {
  parseRoute,
  routeToPath,
  parentRoute,
  mobileBackRoute,
    trustedReturnToForRecent,
    trustedRecentReturnToForChat,
  routeTitle,
  projectDirectoryName,
  projectListPath,
  sessionListPath,
  chatPath,
  todosPath,
  toolDetailPath,
  thinkingDetailPath,
  subAgentPath,
  deviceListPath,
  deviceListDevicesPath,
  isDeviceListDevicesSearch,
  parseLegacySessionSuffix,
  canonicalPathFromLegacySession,
  isTrustedReturnTo,
  isUtilityRoute,
  inboxInteractionPath,
} from "./routes";

describe("route codecs", () => {
  it("builds device list path", () => {
    expect(deviceListPath).toBe("/");
    expect(deviceListDevicesPath).toBe("/?view=devices");
  });

  it("detects the Devices view on the device list", () => {
    expect(isDeviceListDevicesSearch("?view=devices")).toBe(true);
    expect(isDeviceListDevicesSearch("?view=recent")).toBe(false);
    expect(isDeviceListDevicesSearch("")).toBe(false);
  });

  it("builds project list path", () => {
    expect(projectListPath("dev_123")).toBe("/devices/dev_123/projects");
  });

  it("builds session list path", () => {
    expect(sessionListPath("dev_123", "proj_456")).toBe("/devices/dev_123/projects/proj_456/sessions");
  });

  it("builds chat path", () => {
    expect(chatPath("dev_123", "proj_456", "ses_789")).toBe("/devices/dev_123/projects/proj_456/sessions/ses_789");
  });

  it("builds todos path", () => {
    expect(todosPath("dev_123", "proj_456", "ses_789")).toBe("/devices/dev_123/projects/proj_456/sessions/ses_789/todos");
  });

  it("builds tool detail path", () => {
    expect(toolDetailPath("dev_123", "proj_456", "ses_789", "msg_1", "part_2")).toBe(
      "/devices/dev_123/projects/proj_456/sessions/ses_789/tools/msg_1/part_2"
    );
  });

  it("builds thinking detail path", () => {
    expect(thinkingDetailPath("dev_123", "proj_456", "ses_789", "msg_1", "part_2")).toBe(
      "/devices/dev_123/projects/proj_456/sessions/ses_789/thinking/msg_1/part_2"
    );
  });

  it("builds subagent path", () => {
    expect(subAgentPath("dev_123", "proj_456", "ses_789", "ses_child")).toBe(
      "/devices/dev_123/projects/proj_456/sessions/ses_789/subagents/ses_child"
    );
  });

  it("parses root path", () => {
    expect(parseRoute("/")).toEqual({ name: "devices" });
  });

  it("parses project list path", () => {
    expect(parseRoute("/devices/dev_123/projects")).toEqual({ name: "projects", deviceId: "dev_123" });
  });

  it("parses session list path", () => {
    expect(parseRoute("/devices/dev_123/projects/proj_456/sessions")).toEqual({
      name: "sessions",
      deviceId: "dev_123",
      projectId: "proj_456",
    });
  });

  it("parses chat path", () => {
    expect(parseRoute("/devices/dev_123/projects/proj_456/sessions/ses_789")).toEqual({
      name: "chat",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
    });
  });

  it("parses todos path", () => {
    expect(parseRoute("/devices/dev_123/projects/proj_456/sessions/ses_789/todos")).toEqual({
      name: "todos",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
    });
  });

  it("parses tool detail path", () => {
    expect(parseRoute("/devices/dev_123/projects/proj_456/sessions/ses_789/tools/msg_1/part_2")).toEqual({
      name: "toolDetail",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
      messageId: "msg_1",
      partId: "part_2",
    });
  });

  it("parses thinking detail path", () => {
    expect(parseRoute("/devices/dev_123/projects/proj_456/sessions/ses_789/thinking/msg_1/part_2")).toEqual({
      name: "thinkingDetail",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
      messageId: "msg_1",
      partId: "part_2",
    });
  });

  it("parses subagent path", () => {
    expect(parseRoute("/devices/dev_123/projects/proj_456/sessions/ses_789/subagents/ses_child")).toEqual({
      name: "subAgent",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
      subAgentSessionId: "ses_child",
    });
  });

  it("parses utility routes", () => {
    expect(parseRoute("/inbox")).toEqual({ name: "inbox" });
    expect(parseRoute("/shares")).toEqual({ name: "shares" });
    expect(parseRoute("/notifications")).toEqual({ name: "notifications" });
    expect(parseRoute("/admin")).toEqual({ name: "admin" });
  });

  it("returns null for invalid paths", () => {
    expect(parseRoute("/invalid/path")).toBeNull();
    expect(parseRoute("/devices/dev_123")).toBeNull();
  });

  it("round-trips all route types", () => {
    const routes = [
      { name: "devices" as const },
      { name: "projects" as const, deviceId: "dev_123" },
      { name: "sessions" as const, deviceId: "dev_123", projectId: "proj_456" },
      { name: "chat" as const, deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" },
      { name: "todos" as const, deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" },
      { name: "toolDetail" as const, deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "msg_1", partId: "part_2" },
      { name: "thinkingDetail" as const, deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "msg_1", partId: "part_2" },
      { name: "subAgent" as const, deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", subAgentSessionId: "ses_child" },
      { name: "inbox" as const },
      { name: "inboxInteraction" as const, deviceId: "dev_123", kind: "permission" as const, interactionId: "perm_1" },
      { name: "inboxInteraction" as const, deviceId: "dev_123", kind: "question" as const, interactionId: "q_1" },
      { name: "shares" as const },
      { name: "notifications" as const },
    ];

    for (const route of routes) {
      const path = routeToPath(route);
      const parsed = parseRoute(path);
      expect(parsed).toEqual(route);
    }
  });

  it("returns correct parent routes", () => {
    expect(parentRoute({ name: "projects", deviceId: "dev_123" })).toEqual({ name: "devices" });
    expect(parentRoute({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" })).toEqual({
      name: "projects",
      deviceId: "dev_123",
    });
    expect(parentRoute({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" })).toEqual({
      name: "sessions",
      deviceId: "dev_123",
      projectId: "proj_456",
    });
    expect(parentRoute({ name: "todos", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" })).toEqual({
      name: "chat",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
    });
    expect(parentRoute({ name: "toolDetail", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "msg_1", partId: "part_2" })).toEqual({
      name: "chat",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
    });
    expect(parentRoute({ name: "thinkingDetail", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "msg_1", partId: "part_2" })).toEqual({
      name: "chat",
      deviceId: "dev_123",
      projectId: "proj_456",
      sessionId: "ses_789",
    });
  });

  it("generates correct titles", () => {
    expect(routeTitle({ name: "devices" })).toBe("Code Mirror");
    expect(routeTitle({ name: "projects", deviceId: "dev_123" }, "My Device")).toBe("My Device");
    expect(routeTitle({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" }, "My Device", "my-project")).toBe("My Device / my-project");
    expect(routeTitle({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" }, undefined, "my-project")).toBe("my-project");
    expect(routeTitle({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" }, undefined, undefined, "My Session")).toBe("My Session");
    expect(routeTitle({ name: "todos", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" }, undefined, undefined, "Build app")).toBe("Todos · Build app");
    expect(routeTitle({ name: "todos", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" })).toBe("Todos");
    expect(routeTitle({ name: "toolDetail", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "m", partId: "p" }, undefined, undefined, "Build app")).toBe("Tool details · Build app");
    expect(routeTitle({ name: "thinkingDetail", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "m", partId: "p" }, undefined, undefined, "Build app")).toBe("Thinking · Build app");
    expect(routeTitle({ name: "thinkingDetail", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "m", partId: "p" })).toBe("Thinking");
    expect(routeTitle({ name: "subAgent", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", subAgentSessionId: "s" }, undefined, undefined, "Build app")).toBe("Sub-agent · Build app");
    expect(routeTitle({ name: "shares" })).toBe("Shares");
    expect(routeTitle({ name: "inbox" })).toBe("Inbox");
    expect(routeTitle({ name: "notifications" })).toBe("Notifications");
  });

  it("returns correct mobile back routes", () => {
    expect(mobileBackRoute({ name: "devices" })).toBeNull();
    expect(mobileBackRoute({ name: "projects", deviceId: "dev_123" })).toEqual({ name: "devices" });
    expect(mobileBackRoute({ name: "projects", deviceId: "dev_123" }, 1)).toBeNull();
    expect(mobileBackRoute({ name: "projects", deviceId: "dev_123" }, 2)).toEqual({ name: "devices" });
    expect(mobileBackRoute({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" })).toEqual({ name: "projects", deviceId: "dev_123" });
    expect(mobileBackRoute({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" }, 1)).toBeNull();
    expect(mobileBackRoute({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" }, 2)).toEqual({ name: "projects", deviceId: "dev_123" });
    expect(mobileBackRoute({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" })).toEqual({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" });
    expect(mobileBackRoute({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" }, 1)).toEqual({ name: "sessions", deviceId: "dev_123", projectId: "proj_456" });
    expect(mobileBackRoute({ name: "todos", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" })).toEqual({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" });
    expect(mobileBackRoute({ name: "toolDetail", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "m", partId: "p" })).toEqual({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" });
    expect(mobileBackRoute({ name: "thinkingDetail", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", messageId: "m", partId: "p" })).toEqual({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" });
    expect(mobileBackRoute({ name: "subAgent", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789", subAgentSessionId: "s" })).toEqual({ name: "chat", deviceId: "dev_123", projectId: "proj_456", sessionId: "ses_789" });
    expect(mobileBackRoute({ name: "inbox" })).toEqual({ name: "devices" });
    expect(mobileBackRoute({ name: "shares" })).toEqual({ name: "devices" });
    expect(mobileBackRoute({ name: "notifications" })).toEqual({ name: "devices" });
    expect(mobileBackRoute({ name: "admin" })).toBeNull();
  });

  it("extracts project directory name", () => {
    expect(projectDirectoryName("/home/user/projects/my-app")).toBe("my-app");
    expect(projectDirectoryName("/")).toBe("project");
    expect(projectDirectoryName("")).toBe("project");
  });

    it("returns Recent to its trusted origin regardless of device count", () => {
        const route = { name: "recentSessions" as const, deviceId: "dev_1" };
        for (const count of [1, 2]) {
            expect(mobileBackRoute(route, count, "/")).toEqual({ name: "devices" });
            expect(mobileBackRoute(route, count, "/devices/dev_1/projects")).toEqual({ name: "projects", deviceId: "dev_1" });
        }
        expect(mobileBackRoute(route, 1)).toBeNull();
        expect(mobileBackRoute(route, 2)).toEqual({ name: "devices" });
    });

    it("accepts only device list and same-device Recent hosts as chat return targets", () => {
        const route = { name: "chat" as const, deviceId: "dev_1", projectId: "proj_1", sessionId: "ses_1" };
        for (const path of ["/", "/devices/dev_1/projects", "/devices/dev_1/recent"]) {
            expect(trustedRecentReturnToForChat(route, path)).toBe(path);
        }
        for (const value of [undefined, null, {}, "//evil.test", "https://evil.test", "/devices/dev_2/projects", "/devices/dev_2/recent", "/inbox", "/devices/dev_1/projects/proj_1/sessions"]) {
            expect(trustedRecentReturnToForChat(route, value)).toBeNull();
        }
    });

    it("preserves the device list tab view when returning from chat", () => {
        expect(trustedReturnToForRecent("dev_1", "/")).toBe("/");
        expect(trustedReturnToForRecent("dev_1", "/?view=devices")).toBe("/?view=devices");
        expect(trustedRecentReturnToForChat({ name: "chat", deviceId: "dev_1", projectId: "proj_1", sessionId: "ses_1" }, "/?view=devices")).toBe("/?view=devices");
        expect(mobileBackRoute({ name: "recentSessions", deviceId: "dev_1" }, 2, "/?view=devices")).toEqual({ name: "devices" });
    });

    it.each([undefined, null, {}, "//evil.test", "https://evil.test", "/devices/dev_2/projects", "/devices/dev_1/recent", "/inbox"])("rejects an invalid Recent origin: %s", (origin) => {
        expect(trustedReturnToForRecent("dev_1", origin)).toBeNull();
        expect(mobileBackRoute({ name: "recentSessions", deviceId: "dev_1" }, 1, origin)).toBeNull();
    });

  describe("legacy session suffix parsing", () => {
    it("parses empty suffix as chat", () => {
      expect(parseLegacySessionSuffix(undefined)).toEqual({ kind: "chat" });
      expect(parseLegacySessionSuffix("")).toEqual({ kind: "chat" });
      expect(parseLegacySessionSuffix("/")).toEqual({ kind: "chat" });
    });

    it("parses todos suffix", () => {
      expect(parseLegacySessionSuffix("todos")).toEqual({ kind: "todos" });
      expect(parseLegacySessionSuffix("/todos")).toEqual({ kind: "todos" });
      expect(parseLegacySessionSuffix("todos/")).toEqual({ kind: "todos" });
    });

    it("parses tool detail suffix", () => {
      expect(parseLegacySessionSuffix("tools/msg_1/part_2")).toEqual({
        kind: "toolDetail",
        messageId: "msg_1",
        partId: "part_2",
      });
    });

    it("parses thinking detail suffix", () => {
      expect(parseLegacySessionSuffix("thinking/msg_1/part_2")).toEqual({
        kind: "thinkingDetail",
        messageId: "msg_1",
        partId: "part_2",
      });
    });

    it("parses subagent suffix", () => {
      expect(parseLegacySessionSuffix("subagents/ses_child")).toEqual({
        kind: "subAgent",
        subAgentSessionId: "ses_child",
      });
    });

    it("falls back to chat for unknown suffix", () => {
      expect(parseLegacySessionSuffix("unknown")).toEqual({ kind: "chat" });
    });
  });

  describe("canonical path from legacy session", () => {
    it("redirects legacy chat to canonical chat", () => {
      expect(canonicalPathFromLegacySession("dev_1", "proj_1", "ses_1", { kind: "chat" }))
        .toBe("/devices/dev_1/projects/proj_1/sessions/ses_1");
    });

    it("redirects legacy todos to canonical todos", () => {
      expect(canonicalPathFromLegacySession("dev_1", "proj_1", "ses_1", { kind: "todos" }))
        .toBe("/devices/dev_1/projects/proj_1/sessions/ses_1/todos");
    });

    it("redirects legacy tool detail to canonical tool detail", () => {
      expect(canonicalPathFromLegacySession("dev_1", "proj_1", "ses_1", { kind: "toolDetail", messageId: "msg_1", partId: "part_2" }))
        .toBe("/devices/dev_1/projects/proj_1/sessions/ses_1/tools/msg_1/part_2");
    });

    it("redirects legacy thinking detail to canonical thinking detail", () => {
      expect(canonicalPathFromLegacySession("dev_1", "proj_1", "ses_1", { kind: "thinkingDetail", messageId: "msg_1", partId: "part_2" }))
        .toBe("/devices/dev_1/projects/proj_1/sessions/ses_1/thinking/msg_1/part_2");
    });

    it("redirects legacy subagent to canonical subagent", () => {
      expect(canonicalPathFromLegacySession("dev_1", "proj_1", "ses_1", { kind: "subAgent", subAgentSessionId: "ses_child" }))
        .toBe("/devices/dev_1/projects/proj_1/sessions/ses_1/subagents/ses_child");
    });
  });

  describe("isUtilityRoute", () => {
    it("returns true for inbox, shares, notifications", () => {
      expect(isUtilityRoute({ name: "inbox" })).toBe(true);
      expect(isUtilityRoute({ name: "shares" })).toBe(true);
      expect(isUtilityRoute({ name: "notifications" })).toBe(true);
    });

    it("returns false for workspace and admin routes", () => {
      expect(isUtilityRoute({ name: "devices" })).toBe(false);
      expect(isUtilityRoute({ name: "projects", deviceId: "d" })).toBe(false);
      expect(isUtilityRoute({ name: "chat", deviceId: "d", projectId: "p", sessionId: "s" })).toBe(false);
      expect(isUtilityRoute({ name: "todos", deviceId: "d", projectId: "p", sessionId: "s" })).toBe(false);
      expect(isUtilityRoute({ name: "admin" })).toBe(false);
      expect(isUtilityRoute(null)).toBe(false);
    });
  });

  describe("isTrustedReturnTo", () => {
    it("accepts absolute internal paths parseable by parseRoute", () => {
      expect(isTrustedReturnTo("/")).toBe(true);
      expect(isTrustedReturnTo("/inbox")).toBe(true);
      expect(isTrustedReturnTo("/shares")).toBe(true);
      expect(isTrustedReturnTo("/notifications")).toBe(true);
      expect(isTrustedReturnTo("/devices/dev_1/projects")).toBe(true);
      expect(isTrustedReturnTo("/devices/dev_1/projects/proj_1/sessions/ses_1")).toBe(true);
      expect(isTrustedReturnTo("/devices/dev_1/projects/proj_1/sessions/ses_1/todos")).toBe(true);
      expect(isTrustedReturnTo("/devices/dev_1/projects/proj_1/sessions/ses_1/thinking/msg_1/part_2")).toBe(true);
    });

    it("accepts paths with query string or hash as long as path portion is parseable", () => {
      expect(isTrustedReturnTo("/devices/dev_1/projects/proj_1/sessions/ses_1?foo=bar")).toBe(true);
      expect(isTrustedReturnTo("/inbox?q=1")).toBe(true);
      expect(isTrustedReturnTo("/#section")).toBe(true);
    });

    it("rejects non-string values", () => {
      expect(isTrustedReturnTo(undefined)).toBe(false);
      expect(isTrustedReturnTo(null)).toBe(false);
      expect(isTrustedReturnTo(123)).toBe(false);
      expect(isTrustedReturnTo({})).toBe(false);
    });

    it("rejects empty string and relative paths", () => {
      expect(isTrustedReturnTo("")).toBe(false);
      expect(isTrustedReturnTo("inbox")).toBe(false);
      expect(isTrustedReturnTo("path/to")).toBe(false);
    });

    it("rejects protocol-relative URLs starting with //", () => {
      expect(isTrustedReturnTo("//evil.com")).toBe(false);
      expect(isTrustedReturnTo("//example.com/inbox")).toBe(false);
    });

    it("rejects full URLs with scheme", () => {
      expect(isTrustedReturnTo("https://evil.com")).toBe(false);
      expect(isTrustedReturnTo("http://example.com/inbox")).toBe(false);
      expect(isTrustedReturnTo("javascript:alert(1)")).toBe(false);
    });

  it("rejects paths unparseable by parseRoute", () => {
    expect(isTrustedReturnTo("/unknown")).toBe(false);
    expect(isTrustedReturnTo("/devices/dev_1")).toBe(false);
    expect(isTrustedReturnTo("/devices/dev_1/projects/proj_1")).toBe(false);
  });
});

describe("inbox interaction route codec", () => {
  it("builds inbox interaction path", () => {
    expect(inboxInteractionPath("dev_1", "permission", "perm_1")).toBe("/inbox/dev_1/permission/perm_1");
    expect(inboxInteractionPath("dev_1", "question", "q_1")).toBe("/inbox/dev_1/question/q_1");
    expect(inboxInteractionPath("dev_1", "permission", "p_1", "/workspace/app")).toBe("/inbox/dev_1/permission/p_1?projectPath=%2Fworkspace%2Fapp");
    expect(inboxInteractionPath("dev_1", "permission", "p_1", "/workspace/app", "ses_1")).toBe("/inbox/dev_1/permission/p_1?projectPath=%2Fworkspace%2Fapp&sessionId=ses_1");
  });

  it("parses inbox interaction paths for permissions and questions", () => {
    expect(parseRoute("/inbox/dev_1/permission/perm_1")).toEqual({
      name: "inboxInteraction",
      deviceId: "dev_1",
      kind: "permission",
      interactionId: "perm_1",
    });
    expect(parseRoute("/inbox/dev_1/question/q_1")).toEqual({
      name: "inboxInteraction",
      deviceId: "dev_1",
      kind: "question",
      interactionId: "q_1",
    });
  });

  it("round-trips the distinct Pi approval inbox route", () => {
    expect(inboxInteractionPath("dev_1", "pi-approval", "pia_1")).toBe("/inbox/dev_1/pi-approval/pia_1");
    expect(inboxInteractionPath("dev_1", "pi-approval", "pia_1", "pi-project:pip_1", "native_1")).toBe(
      "/inbox/dev_1/pi-approval/pia_1?projectPath=pi-project%3Apip_1&sessionId=native_1",
    );
    expect(parseRoute("/inbox/dev_1/pi-approval/pia_1")).toEqual({
      name: "inboxInteraction",
      deviceId: "dev_1",
      kind: "pi-approval",
      interactionId: "pia_1",
    });
  });

  it("returns null for inbox interaction paths with unknown kinds or extra segments", () => {
    expect(parseRoute("/inbox/dev_1/other/q_1")).toBeNull();
    expect(parseRoute("/inbox/dev_1/permission/perm_1/extra")).toBeNull();
  });

  it("round-trips inbox interaction routes", () => {
    const routes = [
      { name: "inboxInteraction" as const, deviceId: "dev_1", kind: "permission" as const, interactionId: "perm_1" },
      { name: "inboxInteraction" as const, deviceId: "dev_1", kind: "question" as const, interactionId: "q_1" },
    ];
    for (const route of routes) {
      const path = routeToPath(route);
      expect(parseRoute(path)).toEqual(route);
    }
  });

  it("uses dedicated inbox interaction titles", () => {
    expect(routeTitle({ name: "inboxInteraction", deviceId: "d", kind: "permission", interactionId: "p" })).toBe("Permission request");
    expect(routeTitle({ name: "inboxInteraction", deviceId: "d", kind: "question", interactionId: "q" })).toBe("Input needed");
  });

  it("uses devices as the mobile back route for inbox interaction", () => {
    expect(mobileBackRoute({ name: "inboxInteraction", deviceId: "dev_1", kind: "permission", interactionId: "perm_1" })).toEqual({ name: "devices" });
    expect(mobileBackRoute({ name: "inboxInteraction", deviceId: "dev_1", kind: "question", interactionId: "q_1" }, 2)).toEqual({ name: "devices" });
  });

  it("treats inbox interaction as a utility route", () => {
    expect(isUtilityRoute({ name: "inboxInteraction", deviceId: "d", kind: "permission", interactionId: "p" })).toBe(true);
    expect(isUtilityRoute({ name: "inboxInteraction", deviceId: "d", kind: "question", interactionId: "q" })).toBe(true);
  });
});
});
