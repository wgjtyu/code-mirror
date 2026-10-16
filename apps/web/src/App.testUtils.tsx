import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import {
  MemoryRouter,
  Route,
  Routes,
  type InitialEntry,
  useLocation,
} from "react-router";
import { expect, vi } from "vitest";
import { App } from "./App";
import { AuthProvider } from "./auth";
import { useWebStore } from "./store";
import { defaultPrintMarginsMm } from "./printSettings";
import { resetPromptAttachmentDraftStateForTests } from "./promptAttachmentDraftDb";
import { IndexPage } from "./IndexPage";
import { InboxPage } from "./InboxPage";
import { SharesPage } from "./SharesPage";
import { NotificationsPage } from "./NotificationsPage";
import { SessionTodosPage } from "./SessionTodosPage";
import { ToolDetailPage } from "./ToolDetailPage";
import { SubAgentPage } from "./SubAgentPage";
import { ProjectListPage } from "./ProjectListPage";
import { SessionListPage } from "./SessionListPage";
import { ChatPage } from "./ChatPage";
import { RecentDeviceSessionsPage } from "./RecentDeviceSessionsPage";
import { InboxInteractionPage } from "./InboxInteractionPage";

export function renderApp(initialRoute: InitialEntry = "/") {
  return renderAppWithHistory([initialRoute]);
}

export function renderAppWithHistory(initialEntries: InitialEntry[]) {
  const initialEntry = initialEntries[initialEntries.length - 1];
  let pathname = "/";
  let search = "";
  if (typeof initialEntry === "string") {
    const parsed = new URL(initialEntry, "http://localhost");
    pathname = parsed.pathname;
    search = parsed.search;
  } else if (initialEntry) {
    pathname = initialEntry.pathname || "/";
    search = initialEntry.search || "";
  }
  const result = render(
    <MantineProvider>
      <Notifications />
      <MemoryRouter
        initialEntries={initialEntries}
        initialIndex={initialEntries.length - 1}
      >
        <PathnameObserver
          onChange={(value, nextSearch) => {
            pathname = value;
            search = nextSearch;
          }}
        />
        <AuthProvider>
          <Routes>
            <Route path="/" element={<App />}>
              <Route index element={<IndexPage />} />
              <Route path="inbox" element={<InboxPage />} />
              <Route
                path="inbox/:deviceId/:kind/:interactionId"
                element={<InboxInteractionPage />}
              />
              <Route path="shares" element={<SharesPage />} />
              <Route path="notifications" element={<NotificationsPage />} />
              <Route
                path="devices/:deviceId/projects"
                element={<ProjectListPage />}
              />
              <Route path="devices/:deviceId/recent" element={<RecentDeviceSessionsPage />} />
              <Route
                path="devices/:deviceId/projects/:projectId/sessions"
                element={<SessionListPage />}
              />
              <Route
                path="devices/:deviceId/projects/:projectId/sessions/:sessionId"
                element={<ChatPage />}
              />
              <Route
                path="devices/:deviceId/projects/:projectId/sessions/:sessionId/todos"
                element={<SessionTodosPage />}
              />
              <Route
                path="devices/:deviceId/projects/:projectId/sessions/:sessionId/tools/:messageId/:partId"
                element={<ToolDetailPage />}
              />
              <Route
                path="devices/:deviceId/projects/:projectId/sessions/:sessionId/subagents/:subAgentSessionId"
                element={<SubAgentPage />}
              />
              <Route
                path="sessions/:sessionId/todos"
                element={<SessionTodosPage />}
              />
              <Route
                path="sessions/:sessionId/tools/:messageId/:partId"
                element={<ToolDetailPage />}
              />
              <Route
                path="sessions/:sessionId/subagents/:subAgentSessionId"
                element={<SubAgentPage />}
              />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    </MantineProvider>,
  );
  return { ...result, getPathname: () => pathname, getSearch: () => search };
}

function PathnameObserver({
  onChange,
}: {
  onChange: (pathname: string, search: string) => void;
}) {
  const location = useLocation();
  onChange(location.pathname, location.search);
  return null;
}

export async function openUserMenu(username: string) {
  await userEvent.click(screen.getByRole("button", { name: username }));
}

export function mockFetch(
  responses: Array<{
    path: string;
    requestBodyPath?: string;
    codingAgentOperation?: string;
    status?: number;
    delay?: Promise<void>;
    body: unknown;
    headers?: Record<string, string>;
    section?: "active" | "archived";
    skipTracking?: boolean;
    raw?: boolean;
  }>,
  options: { matchByPath?: boolean } = {},
) {
  const queue = [...responses];
  const trackedProjects: Array<{
    deviceId: string;
    directory: string;
    opencodeId: string;
    id: string;
    project?: Record<string, unknown>;
  }> = [];
  const trackedSessions: Array<{
    deviceId: string;
    sessionId: string;
    directory: string;
    projectId: string;
  }> = [];
  let latestProjectResources: unknown[] = [];
  let latestSessionResources: unknown[] = [];
  const catalogSessionsByProjectId = new Map<string, unknown[]>();
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      const bodyPath = requestBodyPath(init);
      const signal = init?.signal as AbortSignal | undefined;
      if (signal?.aborted) {
        throw new DOMException("aborted", "AbortError");
      }
      if (path === "/api/log/frontend") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const catalogPath = /^\/api\/resources\/projects\/[^/]+\/sessions$/.test(path);
      const catalogProjectId = catalogPath
        ? decodeURIComponent(path.split("/")[4] || "")
        : "";
      const catalogSection = catalogPath
        ? new URL(String(input), "http://localhost").searchParams.get("section") || ""
        : "";
       const nextIndex = queue.findIndex(
         (response) =>
            response.path === path &&
            (!response.requestBodyPath || response.requestBodyPath === bodyPath) &&
            (!response.codingAgentOperation || response.codingAgentOperation === codingAgentOperation(init)) &&
           (!catalogPath || !response.section || response.section === catalogSection),
       );
      const next = nextIndex >= 0 ? queue.splice(nextIndex, 1)[0] : undefined;

      // Honor any configured delay + abort signal before any persistence
      // tracking, /api/resources/projects state mutation, or other side
      // effects so cancellation always wins over stale mock bookkeeping.
      // On abort, append the mock back to the queue so retry requests can
      // still match it, while preserving FIFO ordering for subsequent
      // distinct requests (the aborted mock goes to the back of the line).
      if (next?.delay && signal) {
        const onAbort = () => queue.push(next);
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          await honorSignal(next.delay, signal);
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      } else if (next?.delay) {
        await next.delay;
      }
      if (signal?.aborted) {
        throw new DOMException("aborted", "AbortError");
      }

      if (path === "/api/resources/projects") {
        if (next) {
          if (next.raw) {
            return new Response(JSON.stringify(next.body), {
              status: next.status || 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          latestProjectResources = (next.body as any)?.projects || [];
        }
        const explicitProjects = latestProjectResources;
        const existingDirs = new Set(
          explicitProjects.map((p: any) => `${p.deviceId}:${p.directory}`),
        );
        const extraProjects = trackedProjects
          .filter((p) => !existingDirs.has(`${p.deviceId}:${p.directory}`))
          .map((p) => ({
            id: p.id,
            deviceId: p.deviceId,
            ownerUserId: "usr_test",
            directory: p.directory,
            opencodeProjectId: p.opencodeId,
            title: p.directory.split("/").pop() || "project",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }));
        return new Response(
          JSON.stringify({ projects: [...explicitProjects, ...extraProjects] }),
          {
            status: next?.status || 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      if (path === "/api/resources/sessions") {
        if (next?.status && next.status >= 400) {
          return new Response(JSON.stringify(next.body || {}), {
            status: next.status,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (next) latestSessionResources = (next.body as any)?.sessions || [];
        const explicitSessions = latestSessionResources;
        const existingIds = new Set(explicitSessions.map((s: any) => s.id));
        const extraSessions = trackedSessions
          .filter((s) => !existingIds.has(s.sessionId))
          .map((s) => ({
            id: s.sessionId,
            deviceId: s.deviceId,
            projectId: s.projectId,
            ownerUserId: "usr_test",
            directory: s.directory,
            seenAt: new Date().toISOString(),
          }));
        return new Response(
          JSON.stringify({ sessions: [...explicitSessions, ...extraSessions] }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      if (catalogPath) {
        const explicitCatalog = next && isCatalogBody(next.body)
          ? (next.body as Record<string, unknown>)
          : undefined;
        const sessionResponse = next && !explicitCatalog
          ? next
          : queue.find(
              (response) => response.path.includes("/opencode") && response.requestBodyPath === "/session",
            );
        const projectId = catalogProjectId;
        const responseSessions = explicitCatalog
          ? (explicitCatalog.items as unknown[] | undefined)
          : (sessionResponse?.body as any)?.body;
        const sessions = (Array.isArray(responseSessions)
          ? responseSessions
          : catalogSessionsByProjectId.get(projectId) || latestSessionResources).map((session: any) =>
            session.parentState || session.parentID || session.parentId || session.parent_id
              ? session
              : { ...session, parentState: "root" },
          );
        if (Array.isArray(responseSessions) && !explicitCatalog) catalogSessionsByProjectId.set(projectId, responseSessions);
        const deviceId =
          new URL(String(input), "http://localhost").searchParams.get(
            "deviceId",
          ) || "";
        for (const session of Array.isArray(sessions) ? sessions : [sessions]) {
          if (
            session?.id &&
            deviceId &&
            !trackedSessions.some(
              (item) =>
                item.deviceId === deviceId && item.sessionId === session.id,
            )
          ) {
            trackedSessions.push({
              deviceId,
              sessionId: session.id,
              directory: session.directory || "",
              projectId,
            });
          }
        }
        if (explicitCatalog) {
          return new Response(
            JSON.stringify({
              items: sessions,
              nextCursor: explicitCatalog.nextCursor || "",
              catalogRevision: explicitCatalog.catalogRevision || "catalog_test",
              preferenceRevision: explicitCatalog.preferenceRevision ?? 1,
              archivedCount: explicitCatalog.archivedCount,
              truncated: explicitCatalog.truncated ?? false,
            }),
            {
              status: next?.status || 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        const activeItems = catalogSection === "archived" ? [] : sessions;
        const archivedCount = Array.isArray(sessions)
          ? sessions.filter((s: any) => s.preferenceState === "archived").length
          : 0;
        return new Response(
          JSON.stringify({
            items: activeItems,
            catalogRevision: "catalog_test",
            preferenceRevision: 1,
            archivedCount: catalogSection === "active" ? archivedCount : undefined,
            truncated: false,
          }),
          {
            status: sessionResponse?.status || 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      if (
        path.startsWith("/api/devices/") &&
        bodyPath === "/project" &&
        next &&
        !next.skipTracking
      ) {
        const deviceMatch = path.match(/^\/api\/devices\/([^/]+)\/opencode$/);
        const deviceId = deviceMatch ? decodeURIComponent(deviceMatch[1]) : "";
        const projects = Array.isArray((next.body as any)?.body)
          ? (next.body as any).body
          : [(next.body as any)?.body].filter(Boolean);
        for (const project of projects) {
          const dir = project?.worktree;
          if (
            dir &&
            deviceId &&
            !trackedProjects.some(
              (p) => p.deviceId === deviceId && p.directory === dir,
            )
          ) {
            const id = `projmeta_${deviceId}_${dir.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
            trackedProjects.push({
              deviceId,
              directory: dir,
              opencodeId: project.id,
              id,
              project,
            });
          }
        }
      }

      if (
        path.startsWith("/api/devices/") &&
        bodyPath === "/project/current" &&
        next &&
        !next.skipTracking
      ) {
        const responseOk = (next.body as any)?.ok === true && (!next.status || next.status < 400);
        const project = responseOk ? (next.body as any)?.body : null;
        const dir = project?.worktree;
        if (dir && typeof project?.id === "string" && project.id.length > 0) {
          const deviceMatch = path.match(/^\/api\/devices\/([^/]+)\/opencode$/);
          const deviceId = deviceMatch ? decodeURIComponent(deviceMatch[1]) : "";
          if (
            deviceId &&
            !trackedProjects.some(
              (p) => p.deviceId === deviceId && p.directory === dir,
            )
          ) {
            const id = `projmeta_${deviceId}_${dir.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
            trackedProjects.push({
              deviceId,
              directory: dir,
              opencodeId: project.id,
              id,
              project,
            });
          }
        }
      }

      if (path.startsWith("/api/devices/") && bodyPath === "/session" && next) {
        const deviceMatch = path.match(/^\/api\/devices\/([^/]+)\/opencode$/);
        const deviceId = deviceMatch ? decodeURIComponent(deviceMatch[1]) : "";
        const sessions = (next.body as any)?.body || [];
        for (const session of Array.isArray(sessions) ? sessions : [sessions]) {
          if (session?.id && deviceId) {
            const dir = session.directory || "";
            if (
              dir &&
              !trackedProjects.some(
                (p) => p.deviceId === deviceId && p.directory === dir,
              )
            ) {
              const id = `projmeta_${deviceId}_${dir.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
              trackedProjects.push({
                deviceId,
                directory: dir,
                opencodeId: "",
                id,
              });
            }
            const project = trackedProjects.find(
              (p) => p.deviceId === deviceId && p.directory === dir,
            );
            trackedSessions.push({
              deviceId,
              sessionId: session.id,
              directory: dir,
              projectId: project?.id || "",
            });
          }
        }
      }

      if (!next && path.match(/^\/api\/resources\/projects\/[^/]+$/)) {
        const projectId = path.split("/").pop() || "";
        const tracked = trackedProjects.find((p) => p.id === projectId || p.opencodeId === projectId);
        if (tracked) {
          return new Response(
            JSON.stringify({
              id: tracked.id,
              deviceId: tracked.deviceId,
              ownerUserId: "usr_test",
              directory: tracked.directory,
              opencodeProjectId: tracked.opencodeId,
              title: tracked.directory.split("/").pop() || "project",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ error: { message: "not found" } }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }

      if (!next && path.match(/^\/api\/resources\/sessions\/[^/]+$/)) {
        const sessionId = path.split("/").pop() || "";
        const tracked = trackedSessions.find((s) => s.sessionId === sessionId);
        if (tracked) {
          return new Response(
            JSON.stringify({
              id: tracked.sessionId,
              deviceId: tracked.deviceId,
              projectId: tracked.projectId,
              ownerUserId: "usr_test",
              directory: tracked.directory,
              seenAt: new Date().toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ error: { message: "not found" } }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }

      if (!next && path === "/api/shares/mine") {
        return new Response(JSON.stringify({ projects: [], sessions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath.startsWith("/session/") &&
        bodyPath.endsWith("/todo")
      ) {
        return new Response(
          JSON.stringify(realtimeSnapshotResponse({ ok: true, status: 200, body: [] }, init)),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath === "/permission"
      ) {
        return new Response(
          JSON.stringify(realtimeSnapshotResponse({ ok: true, status: 200, body: [] }, init)),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath === "/project"
      ) {
        const deviceMatch = path.match(/^\/api\/devices\/([^/]+)\/opencode$/);
        const deviceId = deviceMatch ? decodeURIComponent(deviceMatch[1]) : "";
        const projects = trackedProjects
          .filter((project) => project.deviceId === deviceId)
          .map(
            (project) =>
              project.project || {
                id: project.opencodeId,
                worktree: project.directory,
              },
          );
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: projects }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath === "/session/status"
      ) {
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: {} }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath === "/question"
      ) {
        return new Response(
          JSON.stringify(realtimeSnapshotResponse({ ok: true, status: 200, body: [] }, init)),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath === "/cm/model-limits"
      ) {
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: {} }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath === "/session"
      ) {
        const sessions = trackedSessions
          .filter((s) => path.includes(s.deviceId))
          .map((s) => ({
            id: s.sessionId,
            title: s.directory,
            directory: s.directory,
          }));
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: sessions }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath.startsWith("/session/") &&
        !bodyPath.endsWith("/message") &&
        !bodyPath.endsWith("/todo")
      ) {
        const sessionId = bodyPath.split("/")[2];
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { id: sessionId, title: sessionId },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (
        !next &&
        path.startsWith("/api/devices/") &&
        bodyPath.startsWith("/session/") &&
        bodyPath.endsWith("/message")
      ) {
        return new Response(
          JSON.stringify(realtimeSnapshotResponse({ ok: true, status: 200, body: [] }, init)),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (!next) throw new Error(`unexpected request: ${requestPath(input)}`);
		return new Response(JSON.stringify(realtimeSnapshotResponse(next.body, init)), {
			status: next.status || 200,
			headers: {
				"Content-Type": "application/json",
				...(next?.headers || {}),
        },
      });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function isRealtimeSnapshot(init: RequestInit | undefined) {
	try {
		const payload = JSON.parse(String(init?.body || "{}")) as { headers?: Record<string, string> };
		return Object.entries(payload.headers || {}).some(([name, value]) => name.toLowerCase() === "x-code-mirror-realtime-snapshot" && value.toLowerCase() === "true");
	} catch {
		return false;
	}
}

function realtimeSnapshotResponse(body: unknown, init: RequestInit | undefined) {
	if (!isRealtimeSnapshot(init) || !body || typeof body !== "object" || Array.isArray(body)) return body;
	const envelope = body as Record<string, unknown>;
	return {
		...envelope,
		headers: {
			...(envelope.headers as Record<string, string> | undefined),
			"X-Code-Mirror-Event-Epoch": "abcdefghijklmnop",
			"X-Code-Mirror-Event-Sequence": "3",
		},
	};
}

export function dispatchRelayConnected(source: EventTarget) {
	source.dispatchEvent(new MessageEvent("opencode", {
		data: JSON.stringify({ event: "connected", body: { deviceId: "dev_1" } }),
	}));
}

async function honorSignal(
  delay: Promise<void> | undefined,
  signal: AbortSignal | undefined,
) {
  if (!delay) return;
  if (!signal) {
    await delay;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    delay.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isCatalogBody(body: unknown): body is Record<string, unknown> {
  return Boolean(
    body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      "items" in body &&
      !("ok" in body),
  );
}

function requestBodyPath(init?: RequestInit) {
  if (!init?.body || typeof init.body !== "string") return "";
  try {
    const body = JSON.parse(init.body);
    return typeof body.path === "string" ? body.path : "";
  } catch {
    return "";
  }
}

function codingAgentOperation(init?: RequestInit) {
  if (!init?.body || typeof init.body !== "string") return "";
  try {
    const body = JSON.parse(init.body);
    return typeof body.operation === "string" ? body.operation : "";
  } catch {
    return "";
  }
}

export function requestPath(input: RequestInfo | URL) {
  return input instanceof Request
    ? new URL(input.url).pathname
    : new URL(String(input), window.location.origin).pathname;
}

export function user(username: string, role: string, email?: string) {
  return {
    id: `usr_${username}`,
    username,
    email,
    role,
    disabled: false,
    emailVerified: Boolean(email),
  };
}

export function resetStore() {
  resetPromptAttachmentDraftStateForTests();
  useWebStore.setState({
    devices: [],
    devicesLoaded: false,
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionsByProjectKey: {},
    selectedSessionIdByProjectKey: {},
    hasOlderSessionsByProjectKey: {},
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    sessionRuntimeStatusByProjectKey: {},
    mainSessionIDsByProjectKey: {},
    selectedSessionId: "",
    messages: [],
    messagesBySessionKey: {},
    messageSyncAnchorBySessionKey: {},
    messageNextCursorBySessionKey: {},
    todosBySessionKey: {},
    olderMessagesAvailableBySessionId: {},
    modelLimits: {},
    selectedModelBySessionId: {},
    promptDraftBySessionId: {},
    promptAgentBySessionId: {},
    promptAgent: "build",
    sendShortcut: "shift-enter",
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: true,
    soundAlertsEnabled: true,
    soundAlertVolume: 0.6,
    printMarginsMm: defaultPrintMarginsMm(),
    printDebugEnabled: false,
    printFontPreset: "system",
    printCustomFontFamily: "",
    printFontSizePt: 11,
    pendingTaskSessionIds: [],
    pendingTaskSessions: {},
    recentIdleSessions: {},
    notificationHistory: [],
    notificationUnreadCount: 0,
    pendingPermissions: [],
    pendingPiApprovals: [],
    pendingQuestions: [],
    inboxHistory: [],
    createdSessionIds: {},
  });
}
