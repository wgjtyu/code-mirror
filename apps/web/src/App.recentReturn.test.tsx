import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetStore();
});

describe("Recent card return navigation", () => {
    it.each([
        { mobile: false, count: 1, origin: "/", back: "Back to devices" },
        { mobile: false, count: 2, origin: "/", back: "Back to devices" },
        { mobile: false, count: 1, origin: "/devices/dev_1/projects", back: "Back to projects" },
        { mobile: false, count: 1, origin: "/devices/dev_1/recent", back: "Back to recent sessions" },
        { mobile: true, count: 1, origin: "/", back: "Back" },
        { mobile: true, count: 2, origin: "/", back: "Back" },
        { mobile: true, count: 1, origin: "/devices/dev_1/recent", back: "Back" },
    ])("returns once to $origin (mobile=$mobile, devices=$count)", async ({ mobile, count, origin, back }) => {
        vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
            matches: mobile && query.includes("max-width: 48em"),
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));
        const devices = Array.from({ length: count }, (_, index) => ({
            id: `dev_${index + 1}`, name: `Device ${index + 1}`, ownerUserId: "usr_test",
            online: true, revoked: false, createdAt: "",
        }));
        // In the all-device view, open a card belonging to the second device.
        const deviceId = devices[count - 1].id;
        const project = {
            id: `projmeta_${deviceId}_app`, deviceId, ownerUserId: "usr_test",
            directory: "/app", title: "App", createdAt: "", updatedAt: "",
        };
        const session = {
            id: "ses_recent", deviceId, projectId: project.id, ownerUserId: "usr_test",
            directory: "/app", title: "Recent work", parentState: "root", seenAt: "",
            lastActivityTime: Date.now(),
        };
        mockFetch([
            { path: "/api/me", body: user("alice", "member") },
            { path: "/api/devices", body: { devices } },
            { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
            { path: "/api/resources/projects", body: { projects: [project] } },
            { path: "/api/resources/sessions", body: { sessions: [session] } },
            { path: `/api/resources/projects/${project.id}`, body: project },
            { path: `/api/resources/sessions/${session.id}`, body: session },
            { path: `/api/devices/${deviceId}/opencode`, requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/app" }] } },
            { path: `/api/devices/${deviceId}/opencode`, requestBodyPath: "/session", body: { ok: true, status: 200, body: [session] } },
            { path: `/api/devices/${deviceId}/opencode`, requestBodyPath: `/session/${session.id}/message`, body: { ok: true, status: 200, body: [] } },
        ], { matchByPath: true });
        const { getPathname } = renderApp({
            pathname: origin,
            state: origin === "/" ? { showDeviceList: true } : { returnTo: "/devices/dev_1/projects" },
        });

        if (mobile && origin === "/") {
            await userEvent.click(await screen.findByRole("link", { name: "Recent" }));
            await screen.findByRole("heading", { name: "Recent sessions" });
        }

        await userEvent.click(await screen.findByRole("link", { name: "Open Recent work" }));
        await waitFor(() => {
            expect(getPathname()).toBe(`/devices/${deviceId}/projects/${project.id}/sessions/${session.id}`);
            expect(useWebStore.getState().selectedSessionId).toBe(session.id);
        });
        await userEvent.click(await screen.findByRole("button", { name: back }));
        await screen.findByRole("link", { name: "Open Recent work" });
        expect(getPathname()).toBe(origin);

        if (mobile && origin.endsWith("/recent")) {
            await userEvent.click(screen.getByRole("button", { name: "Back" }));
            await waitFor(() => expect(getPathname()).toBe("/devices/dev_1/projects"));
        }
    });
});
