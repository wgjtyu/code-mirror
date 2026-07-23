import { screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  notifications.clean();
  localStorage.clear();
  resetStore();
});

describe("App device cache", () => {
  it("shows cached devices while refreshing and replaces them with fresh devices", async () => {
    let resolveDevices: (() => void) | undefined;
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      {
        path: "/api/devices",
        delay: new Promise<void>((resolve) => { resolveDevices = resolve; }),
        body: { devices: [{ id: "dev_fresh", name: "Fresh Mac", revoked: false, online: true, createdAt: "" }] },
      },
      { path: "/api/devices/dev_fresh/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [] } },
      { path: "/api/resources/projects", body: { projects: [] } },
      { path: "/api/resources/sessions", body: { sessions: [] } },
    ], { matchByPath: true });
    useWebStore.setState({
      devices: [{ id: "dev_cached", name: "Cached Mac", revoked: false, online: false, createdAt: "" }],
      selectedDeviceId: "dev_cached",
    });

    renderApp();

    expect(await screen.findAllByText("Cached Mac")).not.toHaveLength(0);
    expect(await screen.findByLabelText("Refreshing devices")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => String(init?.body || "").includes('"message":"frontend devices cache checked"'))).toBe(true);
    resolveDevices?.();
    expect(await screen.findAllByText("Fresh Mac")).not.toHaveLength(0);
    await waitFor(() => expect(screen.queryByLabelText("Refreshing devices")).not.toBeInTheDocument());
    expect(useWebStore.getState().devices.map((device) => device.id)).toEqual(["dev_fresh"]);
    expect(useWebStore.getState().selectedDeviceId).toBe("dev_fresh");
  });

  it("renders a failed device refresh as a persistent Mantine notification outside AppShell content", async () => {
    const showSpy = vi.spyOn(notifications, "show");
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", status: 503, body: { error: { message: "devices unavailable" } } },
    ], { matchByPath: true });
    useWebStore.setState({
      devices: [{ id: "dev_cached", name: "Cached Mac", revoked: false, online: false, createdAt: "" }],
      selectedDeviceId: "dev_cached",
      notificationHistory: [{ id: "existing", title: "Existing", message: "old", color: "blue", createdAt: 1 }],
      notificationUnreadCount: 4,
    });

    renderApp();

    expect(await screen.findAllByText("Cached Mac")).not.toHaveLength(0);
    await waitFor(() => expect(useWebStore.getState().devices.map((device) => device.id)).toEqual(["dev_cached"]));
    const appShellMain = document.querySelector(".app-main");
    expect(appShellMain).not.toBeNull();
    expect(appShellMain?.querySelector(".mantine-Alert-root")).toBeNull();
    expect(appShellMain?.textContent ?? "").not.toContain("devices unavailable");

    const notification = await screen.findByRole("alert");
    expect(notification.closest(".app-main")).toBeNull();
    expect(within(notification).getByText("Request failed")).toBeInTheDocument();
    expect(within(notification).getByText("devices unavailable")).toBeInTheDocument();
    expect(useWebStore.getState().notificationHistory).toEqual([
      { id: "existing", title: "Existing", message: "old", color: "blue", createdAt: 1 },
    ]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(4);
    const failureCall = showSpy.mock.calls.find(([options]) => options && (options as { title?: unknown }).title === "Request failed");
    expect(failureCall).toBeDefined();
    const options = failureCall?.[0] as { title: string; message: string; color: string; autoClose: unknown };
    expect(options).toMatchObject({
      title: "Request failed",
      message: "devices unavailable",
      color: "red",
    });
    expect(options.autoClose).toBe(false);
  });

});
