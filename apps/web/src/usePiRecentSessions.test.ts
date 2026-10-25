import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    listPiProjects,
    listProjectSessionCatalog,
    type Device,
    type ProjectResource,
    type SessionResource,
} from "./api";
import { fetchPiChatHistoryDelta } from "./piChatCache";
import { useWebStore } from "./store";
import { usePiRecentSessions, type UsePiRecentSessionsOptions } from "./usePiRecentSessions";

vi.mock("./api", async (importOriginal) => ({
    ...await importOriginal<typeof import("./api")>(),
    listPiProjects: vi.fn(),
    listProjectSessionCatalog: vi.fn(),
}));
vi.mock("./piChatCache", async (importOriginal) => ({
    ...await importOriginal<typeof import("./piChatCache")>(),
    fetchPiChatHistoryDelta: vi.fn(),
    commitPiChatHistoryResult: vi.fn(),
}));

const device = (id = "dev_1"): Device => ({
    id,
    name: "Pi",
    online: true,
    revoked: false,
    createdAt: "",
});
const project = (id: string): ProjectResource => ({
    id,
    deviceId: "dev_1",
    directory: `pi-project:${id}`,
    ownerUserId: "user",
    createdAt: "",
    updatedAt: "",
});
const session = (id: string, projectId: string): SessionResource => ({
    id,
    deviceId: "dev_1",
    projectId,
    ownerUserId: "user",
    seenAt: "",
    lastActivityTime: Date.now(),
});

async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 25) {
        await act(() => vi.advanceTimersByTimeAsync(Math.min(25, ms - elapsed)));
    }
}

function mount(overrides: Partial<UsePiRecentSessionsOptions> = {}) {
    const props: UsePiRecentSessionsOptions = {
        auth: "authenticated",
        userId: "user",
        deviceIds: ["dev_1"],
        projectResources: [project("pip_one"), project("pip_two"), project("pip_three")],
        sessionResources: [session("pis_one", "pip_one")],
        projectsAuthoritativelyFetched: true,
        sessionsAuthoritativelyFetched: true,
        refreshProjectResources: vi.fn(async () => {}),
        refreshSessionResources: vi.fn(async () => {}),
        ...overrides,
    };
    const hook = renderHook(() => usePiRecentSessions(props));
    return { ...hook, props };
}

describe("usePiRecentSessions scheduling", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-10-25T12:00:00Z"));
        useWebStore.getState().resetWorkspaceState();
        useWebStore.setState({ currentUserId: "user", devices: [device()], devicesLoaded: true });
        useWebStore.getState().setVisibleSessionKeys(["dev_1:pis_one"]);
        vi.mocked(listPiProjects).mockReset().mockResolvedValue([]);
        vi.mocked(listProjectSessionCatalog).mockReset().mockResolvedValue({
            items: [{ id: "pis_one" }],
            truncated: false,
            catalogRevision: "1",
            preferenceRevision: "1",
        });
        vi.mocked(fetchPiChatHistoryDelta).mockReset().mockResolvedValue(undefined);
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("coalesces every directory scan into one resource refresh", async () => {
        const view = mount();
        await advance(5000);
        expect(listPiProjects).toHaveBeenCalledTimes(1);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(3);
        expect(view.props.refreshProjectResources).toHaveBeenCalledTimes(1);
        expect(view.props.refreshSessionResources).toHaveBeenCalledTimes(1);
        expect(fetchPiChatHistoryDelta).toHaveBeenCalledTimes(1);
    });

    it("finishes a large metadata batch inside the 30 second TTL", async () => {
        const projects = Array.from({ length: 24 }, (_, index) => project(`pip_${index}`));
        const view = mount({
            projectResources: projects,
            sessionResources: [session("pis_one", "pip_0")],
        });
        await advance(10_000);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(24);
        expect(view.props.refreshSessionResources).toHaveBeenCalledTimes(1);
    });

    it("reuses an authoritative empty project for five minutes", async () => {
        vi.mocked(listProjectSessionCatalog).mockResolvedValue({
            items: [],
            truncated: false,
            catalogRevision: "empty",
            preferenceRevision: "1",
        });
        mount();
        await advance(5_000);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(3);

        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(3);

        await act(() => vi.advanceTimersByTimeAsync(270_000));
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(6);
    });

    it("keeps the preview TTL while metadata refreshes every 30 seconds", async () => {
        const view = mount();
        await advance(5000);
        expect(view.props.refreshSessionResources).toHaveBeenCalledTimes(1);
        expect(fetchPiChatHistoryDelta).toHaveBeenCalledTimes(1);

        await advance(28_000);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(6);
        expect(view.props.refreshSessionResources).toHaveBeenCalledTimes(2);
        expect(fetchPiChatHistoryDelta).toHaveBeenCalledTimes(1);

        await advance(30_000);
        expect(fetchPiChatHistoryDelta).toHaveBeenCalledTimes(2);
    });
});
