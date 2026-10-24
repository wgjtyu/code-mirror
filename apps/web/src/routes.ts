export type DeviceListRoute = { name: "devices" };
export type ProjectListRoute = { name: "projects"; deviceId: string };
export type RecentSessionsRoute = { name: "recentSessions"; deviceId: string };
export type SessionListRoute = { name: "sessions"; deviceId: string; projectId: string };
export type ChatRoute = { name: "chat"; deviceId: string; projectId: string; sessionId: string };
export type TodosRoute = { name: "todos"; deviceId: string; projectId: string; sessionId: string };
export type ToolDetailRoute = { name: "toolDetail"; deviceId: string; projectId: string; sessionId: string; messageId: string; partId: string };
export type ThinkingDetailRoute = { name: "thinkingDetail"; deviceId: string; projectId: string; sessionId: string; messageId: string; partId: string };
export type SubAgentRoute = { name: "subAgent"; deviceId: string; projectId: string; sessionId: string; subAgentSessionId: string };
export type InboxRoute = { name: "inbox" };
export type InboxInteractionRoute = { name: "inboxInteraction"; deviceId: string; kind: "permission" | "pi-approval" | "question"; interactionId: string };
export type SharesRoute = { name: "shares" };
export type NotificationsRoute = { name: "notifications" };
export type AdminRoute = { name: "admin" };

export type WorkspaceRoute =
  | DeviceListRoute
  | ProjectListRoute
  | RecentSessionsRoute
  | SessionListRoute
  | ChatRoute
  | TodosRoute
  | ToolDetailRoute
  | ThinkingDetailRoute
  | SubAgentRoute;

export type AppRoute = WorkspaceRoute | InboxRoute | InboxInteractionRoute | SharesRoute | NotificationsRoute | AdminRoute;

export const deviceListPath = "/";
export const deviceListDevicesPath = "/?view=devices";

export function isDeviceListDevicesSearch(search: string): boolean {
  return new URLSearchParams(search).get("view") === "devices";
}

export function projectListPath(deviceId: string): string {
  return `/devices/${encodeURIComponent(deviceId)}/projects`;
}
export function recentSessionsPath(deviceId: string): string {
  return `/devices/${encodeURIComponent(deviceId)}/recent`;
}

export function sessionListPath(deviceId: string, projectId: string): string {
  return `/devices/${encodeURIComponent(deviceId)}/projects/${encodeURIComponent(projectId)}/sessions`;
}

export function chatPath(deviceId: string, projectId: string, sessionId: string): string {
  return `/devices/${encodeURIComponent(deviceId)}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export function todosPath(deviceId: string, projectId: string, sessionId: string): string {
  return `${chatPath(deviceId, projectId, sessionId)}/todos`;
}

export function toolDetailPath(deviceId: string, projectId: string, sessionId: string, messageId: string, partId: string): string {
  return `${chatPath(deviceId, projectId, sessionId)}/tools/${encodeURIComponent(messageId)}/${encodeURIComponent(partId)}`;
}

export function thinkingDetailPath(deviceId: string, projectId: string, sessionId: string, messageId: string, partId: string): string {
  return `${chatPath(deviceId, projectId, sessionId)}/thinking/${encodeURIComponent(messageId)}/${encodeURIComponent(partId)}`;
}

export function subAgentPath(deviceId: string, projectId: string, sessionId: string, subAgentSessionId: string): string {
  return `${chatPath(deviceId, projectId, sessionId)}/subagents/${encodeURIComponent(subAgentSessionId)}`;
}

export const inboxPath = "/inbox";
export const sharesPath = "/shares";
export const notificationsPath = "/notifications";
export const adminPath = "/admin";

export function inboxInteractionPath(deviceId: string, kind: InboxInteractionRoute["kind"], interactionId: string, projectPath?: string, sessionId?: string): string {
  const path = `${inboxPath}/${encodeURIComponent(deviceId)}/${encodeURIComponent(kind)}/${encodeURIComponent(interactionId)}`;
  const query = [];
  if (projectPath) query.push(`projectPath=${encodeURIComponent(projectPath)}`);
  if (sessionId) query.push(`sessionId=${encodeURIComponent(sessionId)}`);
  return query.length > 0 ? `${path}?${query.join("&")}` : path;
}

type ParsedRoute =
  | { route: AppRoute; remainingPath: string }
  | null;

function matchPrefix(pathname: string, prefix: string): string | null {
  if (pathname === prefix) return "";
  if (pathname.startsWith(prefix + "/")) return pathname.slice(prefix.length + 1);
  return null;
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function parseRoute(pathname: string): AppRoute | null {
  if (pathname === "/" || pathname === "") {
    return { name: "devices" };
  }
  if (pathname === "/inbox") return { name: "inbox" };
  if (pathname === "/shares") return { name: "shares" };
  if (pathname === "/notifications") return { name: "notifications" };
  if (pathname === "/admin") return { name: "admin" };

  const inboxInteractionMatch = pathname.match(/^\/inbox\/([^/]+)\/([^/]+)\/([^/]+)\/?$/);
  if (inboxInteractionMatch) {
    const deviceId = decodeSegment(inboxInteractionMatch[1]);
    const kindSegment = decodeSegment(inboxInteractionMatch[2]);
    const interactionId = decodeSegment(inboxInteractionMatch[3]);
    if (deviceId && (kindSegment === "permission" || kindSegment === "pi-approval" || kindSegment === "question") && interactionId) {
      return { name: "inboxInteraction", deviceId, kind: kindSegment, interactionId };
    }
  }

  const legacySessionMatch = pathname.match(/^\/sessions\/([^/]+)(?:\/(.*))?$/);
  if (legacySessionMatch) {
    return null;
  }

  const devicesMatch = pathname.match(/^\/devices\/([^/]+)(?:\/(.*))?$/);
  if (devicesMatch) {
    const deviceId = decodeSegment(devicesMatch[1]);
    if (!deviceId) return null;
    const rest = devicesMatch[2] || "";

    if (rest === "projects" || rest === "projects/") {
      return { name: "projects", deviceId };
    }
    if (rest === "recent" || rest === "recent/") return { name: "recentSessions", deviceId };

    const projectsMatch = rest.match(/^projects\/([^/]+)(?:\/(.*))?$/);
    if (projectsMatch) {
      const projectId = decodeSegment(projectsMatch[1]);
      if (!projectId) return null;
      const projectRest = projectsMatch[2] || "";

      if (projectRest === "sessions" || projectRest === "sessions/") {
        return { name: "sessions", deviceId, projectId };
      }

      const sessionsMatch = projectRest.match(/^sessions\/([^/]+)(?:\/(.*))?$/);
      if (sessionsMatch) {
        const sessionId = decodeSegment(sessionsMatch[1]);
        if (!sessionId) return null;
        const sessionRest = sessionsMatch[2] || "";

        if (sessionRest === "" || sessionRest === "/") {
          return { name: "chat", deviceId, projectId, sessionId };
        }
        if (sessionRest === "todos" || sessionRest === "todos/") {
          return { name: "todos", deviceId, projectId, sessionId };
        }

        const toolsMatch = sessionRest.match(/^tools\/([^/]+)\/([^/]+)\/?$/);
        if (toolsMatch) {
          const messageId = decodeSegment(toolsMatch[1]);
          const partId = decodeSegment(toolsMatch[2]);
          if (messageId && partId) {
            return { name: "toolDetail", deviceId, projectId, sessionId, messageId, partId };
          }
        }

        const thinkingMatch = sessionRest.match(/^thinking\/([^/]+)\/([^/]+)\/?$/);
        if (thinkingMatch) {
          const messageId = decodeSegment(thinkingMatch[1]);
          const partId = decodeSegment(thinkingMatch[2]);
          if (messageId && partId) {
            return { name: "thinkingDetail", deviceId, projectId, sessionId, messageId, partId };
          }
        }

        const subagentsMatch = sessionRest.match(/^subagents\/([^/]+)\/?$/);
        if (subagentsMatch) {
          const subAgentSessionId = decodeSegment(subagentsMatch[1]);
          if (subAgentSessionId) {
            return { name: "subAgent", deviceId, projectId, sessionId, subAgentSessionId };
          }
        }
      }
    }
  }

  return null;
}

export function routeToPath(route: AppRoute): string {
  switch (route.name) {
    case "devices":
      return deviceListPath;
    case "projects":
      return projectListPath(route.deviceId);
    case "recentSessions":
      return recentSessionsPath(route.deviceId);
    case "sessions":
      return sessionListPath(route.deviceId, route.projectId);
    case "chat":
      return chatPath(route.deviceId, route.projectId, route.sessionId);
    case "todos":
      return todosPath(route.deviceId, route.projectId, route.sessionId);
    case "toolDetail":
      return toolDetailPath(route.deviceId, route.projectId, route.sessionId, route.messageId, route.partId);
    case "thinkingDetail":
      return thinkingDetailPath(route.deviceId, route.projectId, route.sessionId, route.messageId, route.partId);
    case "subAgent":
      return subAgentPath(route.deviceId, route.projectId, route.sessionId, route.subAgentSessionId);
    case "inbox":
      return inboxPath;
    case "inboxInteraction":
      return inboxInteractionPath(route.deviceId, route.kind, route.interactionId);
    case "shares":
      return sharesPath;
    case "notifications":
      return notificationsPath;
    case "admin":
      return adminPath;
  }
}

export function parentRoute(route: WorkspaceRoute): AppRoute {
  switch (route.name) {
    case "devices":
      return { name: "devices" };
    case "projects":
      return { name: "devices" };
    case "recentSessions":
      return { name: "devices" };
    case "sessions":
      return { name: "projects", deviceId: route.deviceId };
    case "chat":
      return { name: "sessions", deviceId: route.deviceId, projectId: route.projectId };
    case "todos":
    case "toolDetail":
    case "thinkingDetail":
    case "subAgent":
      return { name: "chat", deviceId: route.deviceId, projectId: route.projectId, sessionId: route.sessionId };
  }
}

export function mobileBackRoute(route: AppRoute, deviceCount?: number, returnTo?: unknown): AppRoute | null {
  switch (route.name) {
    case "devices":
    case "admin":
      return null;
    case "projects":
      if (deviceCount === 1) return null;
      return { name: "devices" };
    case "recentSessions": {
        const origin = trustedReturnToForRecent(route.deviceId, returnTo);
        if (origin) return parseRoute(origin.split(/[?#]/, 1)[0]);
        if (deviceCount === 1) return null;
        return { name: "devices" };
    }
    case "sessions":
      if (deviceCount === 1) return null;
      return { name: "projects", deviceId: route.deviceId };
    case "chat":
      return { name: "sessions", deviceId: route.deviceId, projectId: route.projectId };
    case "todos":
    case "toolDetail":
    case "thinkingDetail":
    case "subAgent":
      return { name: "chat", deviceId: route.deviceId, projectId: route.projectId, sessionId: route.sessionId };
    case "inbox":
    case "inboxInteraction":
    case "shares":
    case "notifications":
      return { name: "devices" };
  }
}

export function routeTitle(route: AppRoute, deviceName?: string, projectName?: string, sessionTitle?: string): string {
  switch (route.name) {
    case "devices":
      return "Code Mirror";
    case "projects":
      return deviceName || "Projects";
    case "recentSessions":
      return deviceName || "Recent sessions";
    case "sessions":
      if (deviceName && projectName) return `${deviceName} / ${projectName}`;
      return projectName || deviceName || "Sessions";
    case "chat":
      return sessionTitle || "Messages";
    case "todos":
      return sessionTitle ? `Todos · ${sessionTitle}` : "Todos";
    case "toolDetail":
      return sessionTitle ? `Tool details · ${sessionTitle}` : "Tool details";
    case "thinkingDetail":
      return sessionTitle ? `Thinking · ${sessionTitle}` : "Thinking";
    case "subAgent":
      return sessionTitle ? `Sub-agent · ${sessionTitle}` : "Sub-agent";
    case "inbox":
      return "Inbox";
    case "inboxInteraction":
      return route.kind === "question" ? "Input needed" : "Permission request";
    case "shares":
      return "Shares";
    case "notifications":
      return "Notifications";
    case "admin":
      return "Admin";
  }
}

export function isWorkspaceRoute(route: AppRoute): route is WorkspaceRoute {
  return route.name !== "inbox" && route.name !== "inboxInteraction" && route.name !== "shares" && route.name !== "notifications" && route.name !== "admin";
}

export function isUtilityRoute(route: AppRoute | null): route is InboxRoute | InboxInteractionRoute | SharesRoute | NotificationsRoute {
  return route !== null && (route.name === "inbox" || route.name === "inboxInteraction" || route.name === "shares" || route.name === "notifications");
}

export function isTrustedReturnTo(returnTo: unknown): returnTo is string {
  if (typeof returnTo !== "string") return false;
  if (!returnTo.startsWith("/") || returnTo.startsWith("//")) return false;
  const pathOnly = returnTo.split(/[?#]/, 1)[0];
  return parseRoute(pathOnly) !== null;
}

export function trustedRecentReturnToForChat(route: ChatRoute, returnTo: unknown): string | null {
    const origin = trustedReturnToForRecent(route.deviceId, returnTo);
    if (origin) return origin;
  if (typeof returnTo !== "string" || !returnTo.startsWith("/") || returnTo.startsWith("//")) return null;
  const path = returnTo.split(/[?#]/, 1)[0];
  const parsed = parseRoute(path);
  return parsed?.name === "recentSessions" && parsed.deviceId === route.deviceId ? returnTo : null;
}

export function trustedReturnToForRecent(deviceId: string, returnTo: unknown): string | null {
    if (!isTrustedReturnTo(returnTo)) return null;
    const parsed = parseRoute(returnTo.split(/[?#]/, 1)[0]);
    // The device list keeps its query so the Recent/Devices tab selection
    // survives a round trip through chat and detail pages.
    if (parsed?.name === "devices") return returnTo;
    if (parsed?.name === "projects" && parsed.deviceId === deviceId) {
        return routeToPath(parsed);
    }
    return null;
}

export function projectDirectoryName(directory: string): string {
  const parts = directory.split("/").filter(Boolean);
  return parts.pop() || "project";
}

export type LegacySessionSuffix =
  | { kind: "chat" }
  | { kind: "todos" }
  | { kind: "toolDetail"; messageId: string; partId: string }
  | { kind: "thinkingDetail"; messageId: string; partId: string }
  | { kind: "subAgent"; subAgentSessionId: string };

export function parseLegacySessionSuffix(suffix: string | undefined): LegacySessionSuffix {
  if (!suffix || suffix === "" || suffix === "/") return { kind: "chat" };
  const trimmed = suffix.replace(/^\/+|\/+$/g, "");
  if (trimmed === "todos") return { kind: "todos" };
  const toolsMatch = trimmed.match(/^tools\/([^/]+)\/([^/]+)$/);
  if (toolsMatch) {
    const messageId = decodeSegment(toolsMatch[1]);
    const partId = decodeSegment(toolsMatch[2]);
    if (messageId && partId) return { kind: "toolDetail", messageId, partId };
  }
  const thinkingMatch = trimmed.match(/^thinking\/([^/]+)\/([^/]+)$/);
  if (thinkingMatch) {
    const messageId = decodeSegment(thinkingMatch[1]);
    const partId = decodeSegment(thinkingMatch[2]);
    if (messageId && partId) return { kind: "thinkingDetail", messageId, partId };
  }
  const subagentsMatch = trimmed.match(/^subagents\/([^/]+)$/);
  if (subagentsMatch) {
    const subAgentSessionId = decodeSegment(subagentsMatch[1]);
    if (subAgentSessionId) return { kind: "subAgent", subAgentSessionId };
  }
  return { kind: "chat" };
}

export function canonicalPathFromLegacySession(
  deviceId: string,
  projectId: string,
  sessionId: string,
  suffix: LegacySessionSuffix
): string {
  switch (suffix.kind) {
    case "chat":
      return chatPath(deviceId, projectId, sessionId);
    case "todos":
      return todosPath(deviceId, projectId, sessionId);
    case "toolDetail":
      return toolDetailPath(deviceId, projectId, sessionId, suffix.messageId, suffix.partId);
    case "thinkingDetail":
      return thinkingDetailPath(deviceId, projectId, sessionId, suffix.messageId, suffix.partId);
    case "subAgent":
      return subAgentPath(deviceId, projectId, sessionId, suffix.subAgentSessionId);
  }
}
