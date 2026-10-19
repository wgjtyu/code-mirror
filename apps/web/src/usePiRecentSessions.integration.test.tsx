import { MantineProvider } from "@mantine/core";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    listPiApprovals, listPiChatHistory, listPiProjects, listProjectSessionCatalog,
    listResourceProjects, listResourceSessions,
    type Device, type PiChatHistory, type ProjectResource, type SessionResource,
} from "./api";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
import { useWebStore } from "./store";
import { useAccountInteractionEvents } from "./useAccountInteractionEvents";
import { usePiRecentSessions } from "./usePiRecentSessions";

vi.mock("./api", async (importOriginal) => ({
    ...await importOriginal<typeof import("./api")>(),
    listPiApprovals: vi.fn(), listPiChatHistory: vi.fn(), listPiProjects: vi.fn(),
    listProjectSessionCatalog: vi.fn(), listResourceProjects: vi.fn(), listResourceSessions: vi.fn(),
}));
vi.mock("./messageCacheDb", async (importOriginal) => ({
    ...await importOriginal<typeof import("./messageCacheDb")>(),
    getCachedSessionMessages: vi.fn(async () => []),
}));

const epoch = "abcdefghijklmnop";
const now = "2026-09-09T12:00:00Z";
const devices: Device[] = ["selected", "remote"].map((name) => ({
    id: `dev_${name}`, name: `${name} Pi`, backendKind: "pi", online: true, revoked: false, createdAt: now,
}));
const projects: ProjectResource[] = devices.map((device) => ({
    id: `pip_${device.id}`, deviceId: device.id, directory: `pi-project:pip_${device.id}`,
    title: device.name, ownerUserId: "user", accessRole: "viewer", createdAt: now, updatedAt: now,
}));
const sessions: SessionResource[] = [
    { id: "pis_selected", deviceId: "dev_selected", title: "Selected work" },
    { id: "pis_remote", deviceId: "dev_remote", title: "Remote work" },
    { id: "pis_allowed", deviceId: "dev_remote", title: "Still shared" },
].map((session) => ({
    ...session, projectId: `pip_${session.deviceId}`, directory: `pi-project:pip_${session.deviceId}`,
    ownerUserId: "user", accessRole: "viewer", seenAt: now, lastActivityTime: Date.parse(now),
}));
const selectedMessages = [{ info: { id: "selected-message", role: "assistant", time: Date.parse(now) }, parts: [{ type: "text", text: "Selected chat stays untouched" }] }];
const fullScopes = devices.map((device) => ({ backend: "pi", deviceId: device.id, fullDevice: true }));
const remoteHint = {
    backend: "pi", deviceId: "dev_remote", projectId: "pip_dev_remote", projectPath: "pi-project:pip_dev_remote",
    sessionId: "pis_remote", epoch, sequence: 2, status: "idle",
};
const sources: FakeEventSource[] = [];
let authorizedSessions: SessionResource[];
let histories: Map<string, PiChatHistory>;
let statusSequence: number;

class FakeEventSource extends EventTarget {
    readonly close = vi.fn();
    onerror: (() => void) | null = null;

    constructor(readonly url: string, readonly options?: EventSourceInit) {
        super();
        sources.push(this);
    }

    send(type: string, frame: unknown) {
        this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(frame) }));
    }
}

function history(text: string, sequence = 1): PiChatHistory {
    return {
        cursor: { epoch, sequence }, status: "idle",
        messages: [
            { id: "question", role: "user", text: "Earlier question at the same timestamp", createdAt: now },
            { id: "answer", role: "assistant", text, createdAt: now },
        ],
    };
}

// Real bridge reads can emit status replacements; these are not content hints.
function sendStatus(deviceId: string) {
    sources[0].send("pi_session_status", {
        backend: "pi", deviceId, type: "session-status-index.replaced", epoch, sequence: ++statusSequence,
        refs: authorizedSessions.filter((session) => session.deviceId === deviceId).map((session) => ({
            backend: "pi", deviceId, projectId: session.projectId, projectPath: session.directory,
            sessionId: session.id, status: "idle",
        })),
    });
}

function emit(type: string, frame: unknown) {
    act(() => sources[0].send(type, frame));
}

async function advance(ms = 1500) {
    // Let React commit resource-list readiness between the scheduler's reads.
    for (let elapsed = 0; elapsed < ms; elapsed += 25) {
        await act(() => vi.advanceTimersByTimeAsync(Math.min(25, ms - elapsed)));
    }
}

function requestCounts() {
    return [listResourceProjects, listResourceSessions, listPiProjects, listProjectSessionCatalog, listPiChatHistory]
        .map((request) => vi.mocked(request).mock.calls.length);
}

function expectSelectionUnchanged() {
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/$/);
    expect(useWebStore.getState()).toMatchObject({
        selectedDeviceId: "dev_selected", selectedSessionId: "pis_selected", activeProjectPath: "pi-project:pip_dev_selected",
    });
    expect(useWebStore.getState().messages).toBe(selectedMessages);
}

function RootRecent() {
    const location = useLocation();
    const deviceList = useWebStore((state) => state.devices);
    const [projectResources, setProjects] = useState<ProjectResource[]>([]);
    const [sessionResources, setSessions] = useState<SessionResource[]>([]);
    const [projectsAuthoritativelyFetched, setProjectsReady] = useState(false);
    const [sessionsAuthoritativelyFetched, setSessionsReady] = useState(false);
    const refreshProjectResources = async (options: { signal?: AbortSignal } = {}) => {
        setProjectsReady(false);
        const response = await listResourceProjects(options);
        if (options.signal?.aborted) return;
        setProjects(response.projects);
        setProjectsReady(true);
    };
    const refreshSessionResources = async (options: { signal?: AbortSignal } = {}) => {
        setSessionsReady(false);
        const response = await listResourceSessions(options);
        if (options.signal?.aborted) return;
        setSessions(response.sessions);
        setSessionsReady(true);
    };
    useEffect(() => {
        const controller = new AbortController();
        void refreshProjectResources({ signal: controller.signal });
        void refreshSessionResources({ signal: controller.signal });
        return () => controller.abort();
    }, []);
    useAccountInteractionEvents({
        auth: "authenticated", applyOpencodeInteractionEvent: () => false, notifyPiApprovalRequested: () => {},
    });
    usePiRecentSessions({
        auth: "authenticated", userId: "user", deviceIds: location.pathname === "/" ? deviceList.map((device) => device.id) : [],
        projectResources, sessionResources, projectsAuthoritativelyFetched, sessionsAuthoritativelyFetched,
        refreshProjectResources, refreshSessionResources,
    });
    return <>
        <output data-testid="location">{location.pathname}</output>
        <RecentDeviceSessionsPanel deviceId="dev_selected" allDevices projectResources={projectResources} sessionResources={sessionResources} eventState="offline" />
    </>;
}

function renderRoot() {
    render(<MantineProvider><MemoryRouter initialEntries={["/"]}><RootRecent /></MemoryRouter></MantineProvider>);
    emit("scope_replaced", { scopes: fullScopes });
    for (const device of devices) emit("source_ready", { backend: "pi", deviceId: device.id });
}

describe("account activity to Pi Recent integration", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(now));
        sources.length = 0;
        statusSequence = 0;
        authorizedSessions = [...sessions];
        histories = new Map([
            ["pis_selected", history("Selected device preview")],
            ["pis_remote", history("Remote old answer")],
            ["pis_allowed", history("Still shared answer")],
        ]);
        useWebStore.getState().resetWorkspaceState();
        useWebStore.setState({
            currentUserId: "user", devices, devicesLoaded: true,
            selectedDeviceId: "dev_selected", selectedSessionId: "pis_selected", activeProjectPath: "pi-project:pip_dev_selected", messages: selectedMessages,
        });
        vi.stubGlobal("EventSource", FakeEventSource);
        vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected real network request"));
        vi.mocked(listPiApprovals).mockReset().mockResolvedValue({ approvals: [], cursor: { epoch, sequence: 1 } });
        vi.mocked(listResourceProjects).mockReset().mockImplementation(async () => ({ projects: [...projects] }));
        vi.mocked(listResourceSessions).mockReset().mockImplementation(async () => ({ sessions: [...authorizedSessions] }));
        vi.mocked(listPiProjects).mockReset().mockImplementation(async (deviceId) => projects.filter((project) => project.deviceId === deviceId).map((project) => ({
            id: project.id, deviceId, title: project.title!, accessRole: "viewer",
        })));
        vi.mocked(listProjectSessionCatalog).mockReset().mockImplementation(async (projectId, deviceId) => {
            sendStatus(deviceId);
            return { items: authorizedSessions.filter((session) => session.projectId === projectId), truncated: false, catalogRevision: "1", preferenceRevision: "1" };
        });
        vi.mocked(listPiChatHistory).mockReset().mockImplementation(async (deviceId, sessionId) => {
            sendStatus(deviceId);
            return histories.get(sessionId)!;
        });
    });

    afterEach(() => {
        cleanup();
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(sources).toHaveLength(1);
        expect(sources[0].url).toBe("/api/interactions/events");
        expect(sources[0].options).toEqual({ withCredentials: true });
        expect(sources[0].close).toHaveBeenCalledTimes(1);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("updates the non-selected idle card at root through a validated account content hint", async () => {
        renderRoot();
        await advance();
        const card = screen.getByRole("link", { name: "Open Remote work" });
        expect(within(card).getByText("Remote old answer")).toBeInTheDocument();
        expect(within(card).getByText("Idle")).toBeInTheDocument();
        expect(card).toHaveTextContent("remote Pi");
        expect(screen.getByRole("link", { name: "Open Selected work" })).toBeInTheDocument();
        expectSelectionUnchanged();
        const initialCounts = requestCounts();

        histories.set("pis_remote", history("Remote new idle answer", 2));
        emit("pi_session_activity", { ...remoteHint, projectId: "pip_not_shared", projectPath: "pi-project:wrong-project" });
        await advance(2500);
        expect(requestCounts()).toEqual(initialCounts);
        expect(within(card).getByText("Remote old answer")).toBeInTheDocument();

        emit("pi_session_activity", remoteHint);
        emit("pi_session_activity", remoteHint);
        emit("pi_session_activity", { ...remoteHint, sequence: 1 });
        await advance(2200);
        expect(within(card).getByText("Remote new idle answer")).toBeInTheDocument();
        expect(within(card).getByText("Assistant")).toBeInTheDocument();
        expect(within(card).getByText("Idle")).toBeInTheDocument();
        expect(within(card).queryByText("Earlier question at the same timestamp")).not.toBeInTheDocument();
        expect(within(card).queryByText("Remote old answer")).not.toBeInTheDocument();
        // 已知会话的活动提示只补预览内容，不再重拉目录与会话资源。
        expect(requestCounts()).toEqual(initialCounts.map((count, i) => count + (i === 4 ? 1 : 0)));
        expect(vi.mocked(listPiChatHistory).mock.calls.at(-1)?.slice(0, 2)).toEqual(["dev_remote", "pis_remote"]);
        expectSelectionUnchanged();
        const settledCounts = requestCounts();
        await advance(10_000);
        expect(requestCounts()).toEqual(settledCounts);
    });

    it("never renders late private history after scope shrinks while device and project remain authorized", async () => {
        renderRoot();
        await advance();
        let resolve!: (value: PiChatHistory) => void;
        const pending = new Promise<PiChatHistory>((done) => { resolve = done; });
        vi.mocked(listPiChatHistory).mockImplementation(async (deviceId, sessionId) => {
            sendStatus(deviceId);
            return sessionId === "pis_remote" ? pending : histories.get(sessionId)!;
        });
        emit("pi_session_activity", remoteHint);
        await advance(2200);
        const remoteRequests = vi.mocked(listPiChatHistory).mock.calls.filter(([, id]) => id === "pis_remote");
        expect(remoteRequests).toHaveLength(2);
        const signal = remoteRequests[1][2]!.signal!;
        expect(signal.aborted).toBe(false);
        const cacheWrites: unknown[] = [];
        const unsubscribe = useWebStore.subscribe((state) => {
            cacheWrites.push(...(state.messagesBySessionKey["dev_remote:pis_remote"] || []).flatMap((message) => message.parts.map((part) => part.text)));
        });
        try {
            authorizedSessions = sessions.filter((session) => session.id !== "pis_remote");
            emit("scope_replaced", { scopes: [fullScopes[0], {
                backend: "pi", deviceId: "dev_remote", projectId: "pip_dev_remote", projectPath: "pi-project:pip_dev_remote", sessionId: "pis_allowed",
            }] });
            expect(signal.aborted).toBe(true);
            // The resource response has not arrived yet: rejection must happen in
            // the cache/scheduler, not merely by hiding the card after its removal.
            expect(screen.getByRole("link", { name: "Open Remote work" })).toBeInTheDocument();
            await act(() => resolve(history("Late private message must never appear", 2)));
            expect(screen.queryByText("Late private message must never appear")).not.toBeInTheDocument();
            expect(cacheWrites).not.toContain("Late private message must never appear");
            await advance();
            expect(screen.queryByRole("link", { name: "Open Remote work" })).not.toBeInTheDocument();
            expect(screen.getByRole("link", { name: "Open Still shared" })).toHaveTextContent("Still shared answer");
            expect(useWebStore.getState().devices).toEqual(devices);
            expectSelectionUnchanged();
            emit("pi_session_activity", { ...remoteHint, sequence: 3 });
            await advance(10_000);
            expect(vi.mocked(listPiChatHistory).mock.calls.filter(([, id]) => id === "pis_remote")).toHaveLength(2);
            expect(cacheWrites).not.toContain("Late private message must never appear");
        } finally {
            unsubscribe();
        }
    });

    it("coalesces source refresh/ready resets, reauthorizes and settles despite read-generated status frames", async () => {
        renderRoot();
        await advance();
        expect(requestCounts()).toEqual([4, 4, 2, 2, 3]);
        const before = requestCounts();
        histories.set("pis_remote", history("Recovered on source ready", 2));
        emit("source_refresh", { backend: "pi", deviceId: "dev_remote" });
        emit("source_ready", { backend: "pi", deviceId: "dev_remote" });
        emit("source_ready", { backend: "pi", deviceId: "dev_selected" });
        await advance();
        expect(requestCounts()).toEqual(before.map((count, i) => count + [3, 3, 2, 2, 3][i]));
        expect(screen.getByRole("link", { name: "Open Remote work" })).toHaveTextContent("Recovered on source ready");
        const settled = requestCounts();
        act(() => {
            for (let i = 0; i < 10; i++) sendStatus("dev_remote");
        });
        await advance(10_000);
        expect(statusSequence).toBeGreaterThan(10);
        expect(requestCounts()).toEqual(settled);
        expectSelectionUnchanged();
    });
});
