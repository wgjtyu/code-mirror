import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminUserDetailModal } from "./AdminUserDetailModal";
import type { AdminUser } from "./api";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const user: AdminUser = {
  id: "usr_alice",
  username: "alice",
  email: "",
  role: "member",
  disabled: false,
  emailVerified: true,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function stubDetailFetch(overrides: Record<string, unknown> = {}) {
  const requested: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/push-subscriptions")) {
      return jsonResponse({
        subscriptions: [
          {
            id: "pushsub_1",
            endpointPrefix: "https://push.example.co…",
            keyFingerprint: "abcdef012345",
            sessionFingerprint: "9876543210ff",
            expirationTime: 1735689600000,
            expired: false,
            sessionValid: true,
            pendingOutbox: 2,
            lastActivityAt: "2026-01-02T03:04:05Z",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-02T03:04:05Z",
          },
        ],
      });
    }
    if (url.endsWith("/sessions")) {
      return jsonResponse({
        sessions: [
          {
            fingerprint: "9876543210ff",
            createdAt: "2026-01-01T00:00:00Z",
            expiresAt: "2026-02-01T00:00:00Z",
            expired: false,
            subscriptionIds: ["pushsub_1"],
            subscriptionCount: 1,
          },
        ],
      });
    }
    if (url.endsWith("/devices")) {
      return jsonResponse({
        devices: [
          {
            id: "dev_1",
            name: "alice-laptop",
            accessRole: "owner",
            revoked: false,
            online: true,
            createdAt: "2026-01-01T00:00:00Z",
            lastActivityAt: null,
          },
        ],
      });
    }
    if (url.endsWith("/clients")) {
      return jsonResponse({
        clients: [
          {
            id: "client_phone",
            sessionFingerprint: "9876543210ff",
            lastConnectedAt: "2026-01-02T03:04:05Z",
            lastSeenAt: "2026-01-02T03:05:05Z",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      });
    }
    const key = Object.keys(overrides).find((candidate) => url.endsWith(candidate));
    if (key) return jsonResponse(overrides[key]);
    return jsonResponse({});
  }));
  return requested;
}

function renderDetail() {
  return render(
    <MantineProvider>
      <AdminUserDetailModal user={user} opened onClose={() => {}} />
    </MantineProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AdminUserDetailModal", () => {
  it("loads the detail lists for the user", async () => {
    const requested = stubDetailFetch();
    renderDetail();

    await waitFor(() => expect(requested).toHaveLength(4));
    expect(requested).toContain("/api/admin/users/usr_alice/push-subscriptions");
    expect(requested).toContain("/api/admin/users/usr_alice/sessions");
    expect(requested).toContain("/api/admin/users/usr_alice/devices");
    expect(requested).toContain("/api/admin/users/usr_alice/clients");

    // 推送订阅表格显示端点前缀、指纹和状态。
    expect(await screen.findByText("https://push.example.co…")).toBeTruthy();
    expect(screen.getByText("abcdef012345")).toBeTruthy();
    expect(screen.getByText("有效")).toBeTruthy();
  });

  it("shows the login sessions and the terminals", async () => {
    stubDetailFetch();
    renderDetail();

    await userEvent.click(await screen.findByRole("tab", { name: /登录会话/ }));
    expect(await screen.findByText("9876543210ff")).toBeTruthy();

    await userEvent.click(screen.getByRole("tab", { name: /终端/ }));
    expect(await screen.findByText("alice-laptop")).toBeTruthy();
    expect(screen.getByText("owner")).toBeTruthy();
  });

  it("reports a failed detail request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: { message: "boom" } }, 500)));
    renderDetail();

    expect(await screen.findByText("加载失败")).toBeTruthy();
  });
});
