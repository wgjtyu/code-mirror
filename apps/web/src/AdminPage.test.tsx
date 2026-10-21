import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminPage } from "./AdminPage";
import { AuthProvider } from "./auth";
import type { AdminUser } from "./api";

type DirectSettingsBody = { stunUrls: string[]; defaultStunUrls: string[]; maxStunUrls: number };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// stubAdminFetch 只实现 AdminPage 会调用的后台接口，避免引入其它页面的测试夹具。
function stubAdminFetch(initialDirect: DirectSettingsBody, users: AdminUser[] = []) {
  let direct = initialDirect;
  const patched: string[][] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/api/me")) {
      return jsonResponse({ id: "usr_admin", username: "admin", role: "admin", disabled: false, emailVerified: true });
    }
    if (url.endsWith("/api/admin/users")) return jsonResponse({ users });
    if (url.endsWith("/push-subscriptions")) return jsonResponse({ subscriptions: [] });
    if (url.endsWith("/sessions")) return jsonResponse({ sessions: [] });
    if (url.endsWith("/devices")) return jsonResponse({ devices: [] });
    if (url.endsWith("/api/admin/registration/settings")) return jsonResponse({ enabled: false, requireInvite: false });
    if (url.endsWith("/api/admin/invites")) return jsonResponse({ invites: [] });
    if (url.endsWith("/api/admin/direct/settings")) {
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { stunUrls?: string[] };
        patched.push(body.stunUrls ?? []);
        direct = { ...direct, stunUrls: body.stunUrls ?? [] };
      }
      return jsonResponse(direct);
    }
    return jsonResponse({});
  }));
  return patched;
}

function renderAdmin() {
  return render(
    <MantineProvider>
      <Notifications />
      <MemoryRouter>
        <AuthProvider>
          <AdminPage />
        </AuthProvider>
      </MemoryRouter>
    </MantineProvider>,
  );
}

const defaultSettings: DirectSettingsBody = {
  stunUrls: ["stun:stun.one.test:3478", "stun:stun.two.test:3478"],
  defaultStunUrls: ["stun:stun.default.test:3478"],
  maxStunUrls: 8,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("AdminPage direct STUN settings", () => {
  it("lists the configured servers and saves an edited list", async () => {
    const patched = stubAdminFetch(defaultSettings);
    renderAdmin();

    const inputs = await screen.findAllByPlaceholderText("stun:stun.example.com:3478");
    expect(inputs.map((input) => (input as HTMLInputElement).value)).toEqual(defaultSettings.stunUrls);

    await userEvent.clear(inputs[1]);
    await userEvent.type(inputs[1], "stun:stun.edited.test:3478");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toEqual(["stun:stun.one.test:3478", "stun:stun.edited.test:3478"]);
  });

  it("adds and removes rows within the configured bound", async () => {
    const patched = stubAdminFetch({ ...defaultSettings, stunUrls: [], maxStunUrls: 1 });
    renderAdmin();

    await screen.findByText(/No STUN server is configured/);
    await userEvent.click(screen.getByRole("button", { name: "Add server" }));
    // 达到上限后不能继续添加。
    expect(screen.getByRole("button", { name: "Add server" })).toBeDisabled();
    await userEvent.type(screen.getByPlaceholderText("stun:stun.example.com:3478"), "stun:stun.added.test:3478");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toEqual(["stun:stun.added.test:3478"]);

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patched).toHaveLength(2));
    expect(patched[1]).toEqual([]);
  });

  it("restores the defaults offered by the API", async () => {
    const patched = stubAdminFetch(defaultSettings);
    renderAdmin();

    await screen.findAllByPlaceholderText("stun:stun.example.com:3478");
    await userEvent.click(screen.getByRole("button", { name: "Restore defaults" }));

    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toEqual(["stun:stun.default.test:3478"]);
    const inputs = screen.getAllByPlaceholderText("stun:stun.example.com:3478");
    expect((inputs[0] as HTMLInputElement).value).toBe("stun:stun.default.test:3478");
  });
});

describe("AdminPage user detail", () => {
  it("opens the subscription and terminal detail for a user", async () => {
    const member: AdminUser = {
      id: "usr_alice",
      username: "alice",
      email: "",
      role: "member",
      disabled: false,
      emailVerified: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    stubAdminFetch(defaultSettings, [member]);
    renderAdmin();

    await screen.findAllByText("alice");
    // 桌面表格和移动卡片各有一个入口，这里点第一个。
    await userEvent.click((await screen.findAllByRole("button", { name: "明细" }))[0]);

    expect(await screen.findByRole("tab", { name: /推送订阅/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /登录会话/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /终端/ })).toBeTruthy();
  });
});
