import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, vi } from "vitest";
import { App } from "./App";
import { AuthProvider } from "./auth";
import { useWebStore } from "./store";
import { IndexPage } from "./IndexPage";
import { InboxPage } from "./InboxPage";
import { SharesPage } from "./SharesPage";
import { NotificationsPage } from "./NotificationsPage";
import { SessionTodosPage } from "./SessionTodosPage";
import { ToolDetailPage } from "./ToolDetailPage";
import { SubAgentPage } from "./SubAgentPage";

export function renderApp(initialRoute = "/") {
  return render(
    <MantineProvider>
      <Notifications />
      <MemoryRouter initialEntries={[initialRoute]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<App />}>
              <Route index element={<IndexPage />} />
              <Route path="inbox" element={<InboxPage />} />
              <Route path="shares" element={<SharesPage />} />
              <Route path="notifications" element={<NotificationsPage />} />
              <Route path="sessions/:sessionId/todos" element={<SessionTodosPage />} />
              <Route path="sessions/:sessionId/tools/:messageId/:partId" element={<ToolDetailPage />} />
              <Route path="sessions/:sessionId/subagents/:subAgentSessionId" element={<SubAgentPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    </MantineProvider>,
  );
}

export async function openUserMenu(username: string) {
  await userEvent.click(screen.getByRole("button", { name: username }));
}

export function mockFetch(responses: Array<{ path: string; requestBodyPath?: string; status?: number; delay?: Promise<void>; body: unknown }>, options: { matchByPath?: boolean } = {}) {
  const queue = [...responses];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = requestPath(input);
    const bodyPath = requestBodyPath(init);
    if (path === "/api/log/frontend") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const nextIndex = options.matchByPath ? queue.findIndex((response) => response.path === path && (!response.requestBodyPath || response.requestBodyPath === bodyPath)) : 0;
    const next = nextIndex >= 0 ? queue.splice(nextIndex, 1)[0] : undefined;
    if (!next && path === "/api/shares/mine") {
      return new Response(JSON.stringify({ projects: [], sessions: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!next && path.startsWith("/api/devices/") && bodyPath.startsWith("/session/") && bodyPath.endsWith("/todo")) {
      return new Response(JSON.stringify({ ok: true, status: 200, body: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!next && path.startsWith("/api/devices/") && bodyPath === "/permission") {
      return new Response(JSON.stringify({ ok: true, status: 200, body: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!next) throw new Error(`unexpected request: ${requestPath(input)}`);
    expect(path).toBe(next.path);
    await next.delay;
    return new Response(JSON.stringify(next.body), {
      status: next.status || 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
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

export function requestPath(input: RequestInfo | URL) {
  return input instanceof Request ? new URL(input.url).pathname : new URL(String(input), window.location.origin).pathname;
}

export function user(username: string, role: string, email?: string) {
  return { id: `usr_${username}`, username, email, role, disabled: false, emailVerified: Boolean(email) };
}

export function resetStore() {
  useWebStore.setState({
    devices: [],
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionsByProjectKey: {},
    selectedSessionIdByProjectKey: {},
    hasOlderSessionsByProjectKey: {},
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    selectedSessionId: "",
    messages: [],
    messagesBySessionKey: {},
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
    printMarginMm: 18,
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
    pendingQuestions: [],
    inboxHistory: [],
  });
}
