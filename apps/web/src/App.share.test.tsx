import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, requestPath, resetStore, user } from "./App.testUtils";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App sharing", () => {
  it("shares the selected device with another user", async () => {
    const fetchMock = mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", ownerUserId: "usr_admin", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_1/opencode", body: { ok: true, status: 200, body: [] } },
      { path: "/api/shares", body: { shares: [] } },
      { path: "/api/shares", body: { id: "grant_1", resourceType: "device", resourceId: "dev_1", userId: "usr_alice", username: "alice", userEmail: "alice@example.com", role: "viewer", createdAt: "" } },
      { path: "/api/shares", body: { shares: [{ id: "grant_1", resourceType: "device", resourceId: "dev_1", userId: "usr_alice", username: "alice", userEmail: "alice@example.com", role: "viewer", createdAt: "" }] } },
    ]);

    renderApp();

    const shareButton = await screen.findByRole("button", { name: "Share" });
    await waitFor(() => expect(shareButton).toBeEnabled());
    await userEvent.click(shareButton);
    await userEvent.type(await screen.findByLabelText("User"), "alice");
    await userEvent.click(screen.getByRole("button", { name: "Share device" }));

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
    const createShareCall = fetchMock.mock.calls.find(([, init]) => String(init?.body || "").includes('"resourceType":"device"'));
    expect(createShareCall).toBeDefined();
    expect(JSON.parse(String(createShareCall?.[1]?.body))).toMatchObject({
      resourceType: "device",
      resourceId: "dev_1",
      user: "alice",
      role: "viewer",
    });
    expect(fetchMock.mock.calls.some(([input]) => requestPath(input) === "/api/shares")).toBe(true);
  });

  it("marks devices shared from another owner", async () => {
    mockFetch([
      { path: "/api/me", body: user("member", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_shared", name: "Shared Mac", ownerUserId: "usr_owner", revoked: false, online: true, createdAt: "" }] } },
      { path: "/api/devices/dev_shared/opencode", body: { ok: true, status: 200, body: [] } },
      { path: "/api/devices/dev_shared/opencode", body: { ok: true, status: 200, body: [] } },
    ]);

    renderApp();

    expect(await screen.findByText("shared with me")).toBeInTheDocument();
  });
});
