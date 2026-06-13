import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { MemoryRouter } from "react-router";
import { expect, vi } from "vitest";
import { App } from "./App";
import { AuthProvider } from "./auth";
import { useWebStore } from "./store";

export function renderApp() {
  return render(
    <MantineProvider>
      <Notifications />
      <MemoryRouter>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>
    </MantineProvider>,
  );
}

export async function openUserMenu(username: string) {
  await userEvent.click(screen.getByRole("button", { name: username }));
}

export function mockFetch(responses: Array<{ path: string; status?: number; delay?: Promise<void>; body: unknown }>) {
  const queue = [...responses];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error(`unexpected request: ${requestPath(input)}`);
    expect(requestPath(input)).toBe(next.path);
    await next.delay;
    return new Response(JSON.stringify(next.body), {
      status: next.status || 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

export function requestPath(input: RequestInfo | URL) {
  return input instanceof Request ? new URL(input.url).pathname : new URL(String(input), window.location.origin).pathname;
}

export function user(username: string, role: string, email?: string) {
  return { id: `usr_${username}`, username, email, role, disabled: false, emailVerified: Boolean(email) };
}

export function resetStore() {
  useWebStore.setState({
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    selectedSessionId: "",
    messages: [],
    modelLimits: {},
    promptAgent: "build",
    sendShortcut: "shift-enter",
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: true,
    soundAlertsEnabled: true,
    soundAlertVolume: 0.6,
    pendingTaskSessionIds: [],
    pendingPermissions: [],
    pendingQuestions: [],
  });
}
