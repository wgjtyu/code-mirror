import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderAppWithHistory, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

const device = {
    id: "dev_1",
    name: "Mac",
    revoked: false,
    online: true,
    createdAt: "",
    backendKind: "pi",
};
const piProjectId = "pi_proj_1";
const piProjectResource = {
    id: piProjectId,
    deviceId: "dev_1",
    ownerUserId: "usr_alice",
    directory: `pi-project:${piProjectId}`,
    title: "Pi project",
    createdAt: "",
    updatedAt: "",
    backendKind: "pi",
};
const piSessionId = "pis_1";
const piSessionResource = {
    id: piSessionId,
    deviceId: "dev_1",
    projectId: piProjectId,
    ownerUserId: "usr_alice",
    directory: `pi-project:${piProjectId}`,
    title: "Pi session",
    seenAt: "",
    accessRole: "owner",
};
const chatPath = `/devices/dev_1/projects/${piProjectId}/sessions/${piSessionId}`;
const recentPath = "/devices/dev_1/recent";

function mockMobile(mobile: boolean) {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: mobile && query.includes("max-width: 48em"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }));
}

function mockApprovalEndpoints() {
    return mockFetch([
        { path: "/api/me", body: user("alice", "member") },
        { path: "/api/devices", body: { devices: [device] } },
        { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
        { path: "/api/resources/projects", body: { projects: [piProjectResource] } },
        { path: "/api/resources/sessions", body: { sessions: [piSessionResource] } },
        { path: `/api/resources/projects/${piProjectId}`, body: piProjectResource },
        { path: `/api/resources/sessions/${piSessionId}`, body: piSessionResource },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "project.list", body: { projects: [{ id: piProjectId, deviceId: "dev_1", title: "Pi project" }] } },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "session.get", body: { session: { id: piSessionId, deviceId: "dev_1", projectId: piProjectId, title: "Pi session", messageCount: 1, persisted: true, active: false } } },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "chat.history", body: { messages: [{ id: "pim_1", role: "assistant", text: "Pi reply", createdAt: "2026-01-01T00:00:00.000Z" }], cursor: { epoch: "abcdefghijklmnop", sequence: 0 }, status: "idle" } },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "approval.list", body: { approvals: [{ id: "pia_1", sessionId: piSessionId, tool: "write", path: "/private/file.ts", createdAt: "2026-08-21T09:00:00Z" }], cursor: { epoch: "abcdefghijklmnop", sequence: 1 } } },
        { path: "/api/devices/dev_1/coding-agent", codingAgentOperation: "approval.respond", body: { ok: true, approvalId: "pia_1" } },
    ], { matchByPath: true });
}

function captureEventSources(): Array<{ dispatchEvent: (event: Event) => boolean }> {
    const sources: Array<{ dispatchEvent: (event: Event) => boolean }> = [];
    const Base = window.EventSource as unknown as new (url: string, init?: EventSourceInit) => object;
    class CapturingEventSource extends Base {
        constructor(url: string, init?: EventSourceInit) {
            super(url, init);
            sources.push(this as unknown as { dispatchEvent: (event: Event) => boolean });
        }
    }
    Object.defineProperty(window, "EventSource", { value: CapturingEventSource, configurable: true, writable: true });
    return sources;
}

async function waitForApprovalPage(sources: Array<{ dispatchEvent: (event: Event) => boolean }>) {
    await waitFor(() => expect(sources.length).toBeGreaterThan(0), { timeout: 5000 });
    for (const source of sources) source.dispatchEvent(new Event("connected"));
    await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toHaveLength(1), { timeout: 5000 });
}

afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetStore();
    useWebStore.setState({ piApprovalCursors: {}, piApprovalRetiredEpochs: {}, deferredInboxKeys: [] });
});

describe("mobile inbox interaction return navigation", () => {
    it("returns to the interaction route's returnTo target", async () => {
        mockMobile(true);
        mockApprovalEndpoints();
        const { getPathname } = renderAppWithHistory([{
            pathname: "/inbox/dev_1/pi-approval/pia_1",
            search: `?sessionId=${piSessionId}`,
            state: { returnTo: chatPath },
        }]);

        expect(await screen.findByText("Pi requests tool approval")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: /allow once/i }));
        await waitFor(() => expect(getPathname()).toBe(chatPath), { timeout: 5000 });
    }, 15000);

    it("returns to the chat page when the mobile auto-navigation interrupts a chat without state", async () => {
        mockMobile(true);
        const sources = captureEventSources();
        mockApprovalEndpoints();
        const { getPathname } = renderAppWithHistory([chatPath]);

        await waitForApprovalPage(sources);
        await waitFor(() => expect(getPathname()).toBe("/inbox/dev_1/pi-approval/pia_1"), { timeout: 5000 });
        expect(await screen.findByText("Pi requests tool approval")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: /allow once/i }));
        await waitFor(() => expect(getPathname()).toBe(chatPath), { timeout: 5000 });
    }, 20000);

    it("returns to the chat page when the interrupted chat has its own returnTo state", async () => {
        mockMobile(true);
        const sources = captureEventSources();
        mockApprovalEndpoints();
        const { getPathname } = renderAppWithHistory([{ pathname: chatPath, state: { returnTo: recentPath } }]);

        await waitForApprovalPage(sources);
        await waitFor(() => expect(getPathname()).toBe("/inbox/dev_1/pi-approval/pia_1"), { timeout: 5000 });
        expect(await screen.findByText("Pi requests tool approval")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: /allow once/i }));
        await waitFor(() => expect(getPathname()).toBe(chatPath), { timeout: 5000 });
        // 聊天页自己的返回链也应恢复：移动端返回按钮仍回到 Recent。
        await userEvent.click(screen.getByRole("button", { name: "Back" }));
        await waitFor(() => expect(getPathname()).toBe(recentPath), { timeout: 5000 });
    }, 20000);
});
