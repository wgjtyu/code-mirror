import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPiApprovals } from "./api";
import { type PendingPermission, useWebStore } from "./store";
import { useAccountInteractionEvents } from "./useAccountInteractionEvents";
import { accountInteractionCovers } from "./accountInteractionCoverage";
import { subscribePiSessionActivity } from "./piSessionActivity";
import { capturePiChatRequest, commitPiChatSnapshot } from "./piChatCache";
import { beginPiPromptSubmission, endPiPromptSubmission } from "./piPromptTracking";
import { logPiApprovalDiagnostic } from "./piApprovalDiagnostics";

vi.mock("./piApprovalDiagnostics", () => ({ logPiApprovalDiagnostic: vi.fn() }));
vi.mock("./api", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./api")>();
    return { ...actual, listPiApprovals: vi.fn() };
});

const epoch = "abcdefghijklmnop";
const approval = {
    id: "pia_background",
    sessionId: "pis_background",
    tool: "bash" as const,
    command: "npm test",
    createdAt: "2026-08-21T09:00:00Z",
    expiresAt: "2026-08-21T09:05:00Z",
};

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

describe("useAccountInteractionEvents", () => {
    const sources: TestEventSource[] = [];
    let unsubscribeActivity: (() => void) | undefined;

    class TestEventSource extends EventTarget {
        readonly close = vi.fn();

        constructor(readonly url: string | URL) {
            super();
            sources.push(this);
        }
    }

    beforeEach(() => {
        cleanup();
        sources.length = 0;
        useWebStore.getState().resetWorkspaceState();
        useWebStore.setState({ currentUserId: "usr_1", selectedDeviceId: "dev_selected", selectedSessionId: "ses_selected" });
        vi.mocked(listPiApprovals).mockReset();
        vi.mocked(logPiApprovalDiagnostic).mockReset();
        vi.stubGlobal("EventSource", TestEventSource);
    });

    afterEach(() => {
        unsubscribeActivity?.();
        unsubscribeActivity = undefined;
        cleanup();
        vi.unstubAllGlobals();
    });

    it("publishes only authorized deduplicated content hints, not status reads", () => {
        const activity = vi.fn();
        unsubscribeActivity = subscribePiSessionActivity(activity);
        renderHook(() => useAccountInteractionEvents({ auth: "authenticated", applyOpencodeInteractionEvent: vi.fn(), notifyPiApprovalRequested: vi.fn() }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", projectId: "proj_a" }],
        })));
        activity.mockClear();
        const frame = { backend: "pi", deviceId: "dev_pi", projectId: "proj_a", projectPath: "pi-project:proj_a", sessionId: "pis_a", epoch, sequence: 3, status: "idle" };
        act(() => {
            sources[0].dispatchEvent(message("pi_session_activity", { ...frame, projectId: "proj_b", projectPath: "pi-project:proj_b" }));
            sources[0].dispatchEvent(message("pi_session_activity", { ...frame, deviceId: "dev_other" }));
            sources[0].dispatchEvent(message("pi_session_activity", { ...frame, projectPath: "/private" }));
            sources[0].dispatchEvent(message("pi_session_activity", { ...frame, sequence: 0 }));
            sources[0].dispatchEvent(message("pi_session_activity", { ...frame, epoch: "bad" }));
        });
        expect(activity).not.toHaveBeenCalled();
        act(() => {
            sources[0].dispatchEvent(message("pi_session_activity", frame));
            sources[0].dispatchEvent(message("pi_session_activity", frame));
            sources[0].dispatchEvent(message("pi_session_activity", { ...frame, sequence: 2 }));
        });
        expect(activity).toHaveBeenCalledTimes(1);
        expect(activity).toHaveBeenCalledWith({ userId: "usr_1", deviceId: "dev_pi", projectId: "proj_a", sessionId: "pis_a", epoch, sequence: 3, status: "idle" });
        act(() => sources[0].dispatchEvent(message("pi_session_activity", { ...frame, sequence: 4 })));
        expect(activity).toHaveBeenCalledTimes(2);
        act(() => sources[0].dispatchEvent(message("pi_session_status", {
            backend: "pi", deviceId: "dev_pi", type: "session-status-index.replaced", epoch, sequence: 9, refs: [],
        })));
        expect(activity).toHaveBeenCalledTimes(2);
    });

    it("invalidates uncached in-flight history on scope loss and revalidates Recent on reconnect", () => {
        useWebStore.setState({ devices: [{ id: "dev_pi", backendKind: "pi", online: true } as import("./api").Device] });
        const activity = vi.fn();
        unsubscribeActivity = subscribePiSessionActivity(activity);
        renderHook(() => useAccountInteractionEvents({ auth: "authenticated", applyOpencodeInteractionEvent: vi.fn(), notifyPiApprovalRequested: vi.fn() }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", { scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }] })));
        const request = capturePiChatRequest("usr_1", "dev_pi", "pis_a");
        act(() => sources[0].dispatchEvent(message("scope_replaced", { scopes: [] })));
        expect(commitPiChatSnapshot("usr_1", "dev_pi", "pis_a", { epoch, sequence: 1, status: "idle", messages: [{ id: "pim_a", role: "assistant", text: "late private content", createdAt: new Date().toISOString() }] }, { request })).toBe(false);
        expect(useWebStore.getState().messagesBySessionKey["dev_pi:pis_a"]).toBeUndefined();
        act(() => sources[0].dispatchEvent(message("scope_replaced", { scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }] })));
        activity.mockClear();
        act(() => sources[0].dispatchEvent(message("source_ready", { backend: "pi", deviceId: "dev_pi" })));
        expect(activity).toHaveBeenCalledWith({ userId: "usr_1", deviceId: "dev_pi", reset: true });
        activity.mockClear();
        act(() => sources[0].dispatchEvent(message("source_refresh", { backend: "pi", deviceId: "dev_other" })));
        expect(activity).not.toHaveBeenCalled();
    });

    it("opens one account stream and overwrites an untrusted OpenCode payload device", async () => {
        const apply = vi.fn();
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: apply,
            notifyPiApprovalRequested: vi.fn(),
        }));

        expect(sources).toHaveLength(1);
        expect(sources[0].url).toBe("/api/interactions/events");
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "opencode", deviceId: "dev_background", projectId: "proj_background" }],
        })));
        expect(accountInteractionCovers("opencode", "dev_background")).toBe(false);
        act(() => sources[0].dispatchEvent(message("source_ready", {
            backend: "opencode",
            deviceId: "dev_background",
        })));
        expect(accountInteractionCovers("opencode", "dev_background")).toBe(true);
        act(() => sources[0].dispatchEvent(message("opencode_interaction", {
            deviceId: "dev_background",
            projectId: "proj_background",
            projectPath: "/workspace/background",
            sessionId: "ses_background",
            body: { payload: {
                deviceId: "dev_spoofed",
                type: "permission.asked",
                properties: { id: "perm_1", sessionID: "ses_background", title: "Approve" },
            } },
        })));
        await waitFor(() => expect(apply).toHaveBeenCalledWith(expect.objectContaining({
            type: "permission.asked",
            deviceId: "dev_background",
            projectPath: "/workspace/background",
            sessionID: "ses_background",
        })));
        expect(useWebStore.getState().sessionProjectIndex["dev_background:ses_background"]).toMatchObject({
            deviceId: "dev_background",
            projectID: "proj_background",
            projectPath: "/workspace/background",
        });
        act(() => (sources[0] as TestEventSource & { onerror?: () => void }).onerror?.());
        expect(accountInteractionCovers("opencode", "dev_background")).toBe(false);
    });

    it("presents actionable Pi approvals from the initial baseline without replaying desktop notifications", async () => {
        vi.mocked(listPiApprovals).mockResolvedValue({ approvals: [approval], cursor: { epoch, sequence: 1 } });
        const notify = vi.fn();
        const discovered = vi.fn();
        useWebStore.setState({
            sessionProjectIndex: {
                pis_background: { deviceId: "dev_pi", projectID: "proj_pi", projectPath: "/workspace/pi" },
            },
        });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: notify,
            onApprovalDiscovered: discovered,
        }));

        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        act(() => sources[0].dispatchEvent(message("pi_approval_index", {
            backend: "pi",
            deviceId: "dev_pi",
            type: "approval-index.replaced",
            refs: [{ backend: "pi", deviceId: "dev_pi", projectId: "proj_pi", sessionId: "pis_background", pendingCount: 1 }],
        })));

        await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toEqual([
            expect.objectContaining({ id: "pia_background", deviceId: "dev_pi", projectPath: "/workspace/pi" }),
        ]));
        expect(notify).not.toHaveBeenCalled();
        expect(discovered).toHaveBeenCalledOnce();
        expect(discovered).toHaveBeenCalledWith(expect.objectContaining({ id: "pia_background" }));
        expect(logPiApprovalDiagnostic).toHaveBeenCalledWith("snapshot_loaded", expect.objectContaining({
            approvalIds: ["pia_background"],
            deviceId: "dev_pi",
            discover: false,
            sessionId: "pis_background",
        }));
        expect(logPiApprovalDiagnostic).toHaveBeenCalledWith("approval_discovered", expect.objectContaining({
            approvalId: "pia_background",
            discoveryCallbackRegistered: true,
            notified: false,
        }));
    });

    it("loads exact Pi approval details after a replacement index retries a failed snapshot", async () => {
        vi.mocked(listPiApprovals)
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce({ approvals: [approval], cursor: { epoch, sequence: 2 } });
        useWebStore.setState({
            pendingPiApprovals: [{ ...approval, id: "pia_stale", sessionId: "pis_stale", deviceId: "dev_pi", projectPath: "/workspace/stale" }],
            sessionProjectIndex: {
                pis_background: { deviceId: "dev_pi", projectID: "proj_pi", projectPath: "/workspace/pi" },
            },
        });
        const notify = vi.fn();
        const discovered = vi.fn();
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: notify,
            onApprovalDiscovered: discovered,
        }));

        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        act(() => sources[0].dispatchEvent(message("pi_approval_index", {
            backend: "pi",
            deviceId: "dev_pi",
            type: "approval-index.replaced",
            refs: [{
                backend: "pi",
                deviceId: "dev_pi",
                projectId: "proj_pi",
                sessionId: "pis_background",
                pendingCount: 1,
            }],
        })));
        await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(1));
        expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
        expect(accountInteractionCovers("pi", "dev_pi")).toBe(false);

        act(() => sources[0].dispatchEvent(message("pi_approval_index", {
            backend: "pi",
            deviceId: "dev_pi",
            type: "approval-index.replaced",
            refs: [{ backend: "pi", deviceId: "dev_pi", projectId: "proj_pi", sessionId: "pis_background", pendingCount: 1 }],
        })));
        await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toEqual([
            expect.objectContaining({ id: "pia_background", deviceId: "dev_pi", projectPath: "/workspace/pi" }),
        ]));
        expect(listPiApprovals).toHaveBeenNthCalledWith(2, "dev_pi", "pis_background", expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(notify).not.toHaveBeenCalled();
        expect(discovered).toHaveBeenCalledOnce();
        expect(discovered).toHaveBeenCalledWith(expect.objectContaining({ id: "pia_background" }));
        expect(accountInteractionCovers("pi", "dev_pi")).toBe(true);
    });

    it("restarts an aborted Pi detail refresh when a replacement index arrives", async () => {
        const first = deferred<Awaited<ReturnType<typeof listPiApprovals>>>();
        vi.mocked(listPiApprovals)
            .mockReturnValueOnce(first.promise)
            .mockResolvedValueOnce({ approvals: [approval], cursor: { epoch, sequence: 2 } });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: vi.fn(),
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        const index = {
            backend: "pi",
            deviceId: "dev_pi",
            refs: [{ backend: "pi", deviceId: "dev_pi", projectId: "proj_pi", sessionId: "pis_background", pendingCount: 1 }],
        };

        act(() => sources[0].dispatchEvent(message("pi_approval_index", index)));
        await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(1));
        act(() => sources[0].dispatchEvent(message("pi_approval_index", index)));

        await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toHaveLength(1));
        expect(accountInteractionCovers("pi", "dev_pi")).toBe(true);
        first.resolve({ approvals: [], cursor: { epoch, sequence: 1 } });
    });

    it("keeps Pi fallback active until every indexed session refresh succeeds", async () => {
        const attempts = new Map<string, number>();
        vi.mocked(listPiApprovals).mockImplementation(async (_deviceId, sessionId) => {
            const attempt = (attempts.get(sessionId) || 0) + 1;
            attempts.set(sessionId, attempt);
            if (sessionId === "pis_session_b" && attempt === 1) throw new Error("offline");
            return { approvals: [], cursor: { epoch, sequence: attempt } };
        });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: vi.fn(),
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        act(() => sources[0].dispatchEvent(message("pi_approval_index", {
            backend: "pi",
            deviceId: "dev_pi",
            refs: ["pis_session_a", "pis_session_b"].map((sessionId) => ({ backend: "pi", deviceId: "dev_pi", projectId: "proj_pi", sessionId, pendingCount: 1 })),
        })));

        await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(2));
        expect(accountInteractionCovers("pi", "dev_pi")).toBe(false);
        act(() => sources[0].dispatchEvent(message("pi_approval", {
            backend: "pi",
            deviceId: "dev_pi",
            projectId: "proj_pi",
            sessionId: "pis_session_a",
            body: { type: "approval.resync", sessionId: "pis_session_a", epoch, sequence: 2, approvals: [] },
        })));

        await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(4));
        await waitFor(() => expect(accountInteractionCovers("pi", "dev_pi")).toBe(true));
    });

    it("does not restore Pi coverage from detail work completed after a stream error", async () => {
        const pending = deferred<Awaited<ReturnType<typeof listPiApprovals>>>();
        vi.mocked(listPiApprovals).mockReturnValueOnce(pending.promise);
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: vi.fn(),
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        act(() => sources[0].dispatchEvent(message("pi_approval_index", {
            backend: "pi",
            deviceId: "dev_pi",
            refs: [{ backend: "pi", deviceId: "dev_pi", projectId: "proj_pi", sessionId: "pis_background", pendingCount: 1 }],
        })));
        await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(1));

        act(() => (sources[0] as TestEventSource & { onerror?: () => void }).onerror?.());
        pending.resolve({ approvals: [approval], cursor: { epoch, sequence: 1 } });
        await act(async () => Promise.resolve());
        expect(accountInteractionCovers("pi", "dev_pi")).toBe(false);
    });

    it("reuses the Pi replacement parser and dedupes details already supplied by fallback", async () => {
        useWebStore.getState().upsertPendingPiApproval({ ...approval, deviceId: "dev_pi", projectPath: "/workspace/pi" });
        const notify = vi.fn();
        const discovered = vi.fn();
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: notify,
            onApprovalDiscovered: discovered,
        }));

        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        act(() => sources[0].dispatchEvent(message("pi_approval", {
            backend: "pi",
            deviceId: "dev_pi",
            projectPath: "/workspace/pi",
            sessionId: "pis_background",
            body: { type: "approval.replaced", sessionId: "pis_background", epoch, sequence: 2, approvals: [approval] },
        })));

        await waitFor(() => expect(useWebStore.getState().pendingPiApprovals).toHaveLength(1));
        expect(notify).not.toHaveBeenCalled();
        expect(discovered).not.toHaveBeenCalled();
    });

    it("clears interactions outside an authoritative replacement scope", async () => {
        useWebStore.setState({
            pendingPermissions: [
                { id: "keep", deviceId: "dev_a", projectID: "proj_a", projectPath: "/a", sessionID: "ses_shared", title: "Keep", createdAt: 1 },
                { id: "revoke", deviceId: "dev_b", projectID: "proj_b", projectPath: "/b", sessionID: "ses_shared", title: "Revoke", createdAt: 1 },
            ],
        });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: vi.fn(),
        }));

        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "opencode", deviceId: "dev_a", projectId: "proj_a" }],
            sources: [
                { deviceId: "dev_a", backends: ["opencode"] },
                { deviceId: "dev_b", backends: ["opencode"] },
            ],
        })));

        await waitFor(() => expect(useWebStore.getState().pendingPermissions.map((item) => item.id)).toEqual(["keep"]));
    });

    it("applies an authoritative OpenCode snapshot and removes stale interactions", async () => {
        const staleDeferred = ["opencode", "dev_remote", "/remote", "ses_remote", "permission", "stale"].map(encodeURIComponent).join(":");
        useWebStore.setState({
            pendingPermissions: [{ id: "stale", deviceId: "dev_remote", projectID: "proj_remote", projectPath: "/remote", sessionID: "ses_remote", title: "Stale", createdAt: 1 }],
            deferredInboxKeys: [staleDeferred],
        });
        const apply = vi.fn((event: { permission?: PendingPermission }) => {
            if (event.permission) useWebStore.getState().upsertPendingPermission(event.permission);
            return true;
        });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: apply,
            notifyPiApprovalRequested: vi.fn(),
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "opencode", deviceId: "dev_remote", projectId: "proj_remote" }],
        })));
        act(() => sources[0].dispatchEvent(message("opencode_interaction_snapshot", {
            deviceId: "dev_remote",
            projectId: "proj_remote",
            projectPath: "/remote",
            interactions: [{
                event: "permission.asked",
                sessionId: "ses_remote",
                body: { type: "permission.asked", properties: { permission: { id: "fresh", sessionID: "ses_remote", title: "Fresh" } } },
            }],
        })));
        await waitFor(() => expect(useWebStore.getState().pendingPermissions.map((item) => item.id)).toEqual(["fresh"]));
        expect(useWebStore.getState().deferredInboxKeys).toEqual([]);
    });

    it("does not apply a Pi snapshot after its scope is revoked", async () => {
        let resolve!: (value: { approvals: [typeof approval]; cursor: { epoch: string; sequence: number } }) => void;
        vi.mocked(listPiApprovals).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
        const notify = vi.fn();
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: notify,
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        act(() => sources[0].dispatchEvent(message("pi_approval_index", {
            deviceId: "dev_pi",
            refs: [{ backend: "pi", deviceId: "dev_pi", projectId: "proj_pi", sessionId: "pis_background", pendingCount: 1 }],
        })));
        await waitFor(() => expect(listPiApprovals).toHaveBeenCalledTimes(1));
        act(() => sources[0].dispatchEvent(message("scope_replaced", { scopes: [] })));
        resolve({ approvals: [approval], cursor: { epoch, sequence: 2 } });
        await act(async () => Promise.resolve());
        expect(useWebStore.getState().pendingPiApprovals).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
    });

    it("atomically replaces authorized Pi runtime statuses and clears them on resync", () => {
        useWebStore.setState({
            sessionRuntimeStatusByProjectKey: {
                "dev_pi:/workspace/opencode": { ses_open: "busy" },
                "dev_pi:pi-project:proj_old": { pis_old: "busy" },
                "dev_other:pi-project:proj_other": { pis_other: "idle" },
            },
        });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: vi.fn(),
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        useWebStore.setState((state) => ({
            sessionRuntimeStatusByProjectKey: {
                ...state.sessionRuntimeStatusByProjectKey,
                "dev_other:pi-project:proj_other": { pis_other: "idle" },
            },
        }));
        act(() => sources[0].dispatchEvent(message("pi_session_status", {
            backend: "pi",
            deviceId: "dev_other",
            type: "session-status-index.replaced",
            epoch,
            sequence: 2,
            refs: [],
        })));
        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_other:pi-project:proj_other"]).toEqual({ pis_other: "idle" });
        useWebStore.setState((state) => {
            const sessionRuntimeStatusByProjectKey = { ...state.sessionRuntimeStatusByProjectKey };
            delete sessionRuntimeStatusByProjectKey["dev_other:pi-project:proj_other"];
            return { sessionRuntimeStatusByProjectKey };
        });
        useWebStore.getState().setPiSessionRuntimeStatus("dev_pi", "pi-project:proj_a", "pis_a", "idle");
        useWebStore.getState().setPiSessionRuntimeStatus("dev_pi", "pi-project:proj_stale", "pis_stale", "busy");
        act(() => sources[0].dispatchEvent(message("pi_session_status", {
            backend: "pi",
            deviceId: "dev_pi",
            type: "session-status-index.replaced",
            epoch,
            sequence: 2,
            refs: [
                { backend: "pi", deviceId: "dev_pi", projectId: "proj_a", projectPath: "pi-project:proj_a", sessionId: "pis_a", status: "busy" },
                { backend: "pi", deviceId: "dev_pi", projectId: "proj_b", projectPath: "pi-project:proj_b", sessionId: "pis_b", status: "idle" },
            ],
        })));

        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey).toEqual({
            "dev_pi:/workspace/opencode": { ses_open: "busy" },
            "dev_pi:pi-project:proj_a": { pis_a: "busy" },
            "dev_pi:pi-project:proj_b": { pis_b: "idle" },
        });
        expect(useWebStore.getState().sessionProjectIndex["dev_pi:pis_a"]).toMatchObject({
            deviceId: "dev_pi",
            projectID: "proj_a",
            projectPath: "pi-project:proj_a",
        });

        act(() => sources[0].dispatchEvent(message("pi_session_status", {
            backend: "pi", deviceId: "dev_pi", type: "session-status-index.replaced", epoch, sequence: 1, refs: [],
        })));
        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_pi:pi-project:proj_a"]).toEqual({ pis_a: "busy" });

        useWebStore.getState().setPiSessionRuntimeStatus("dev_pi", "pi-project:proj_a", "pis_a", "idle");
        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_pi:pi-project:proj_a"]).toEqual({ pis_a: "busy" });

        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_pi:pi-project:proj_a"]).toEqual({ pis_a: "idle" });
        act(() => sources[0].dispatchEvent(message("pi_session_status", {
            backend: "pi",
            deviceId: "dev_pi",
            type: "session-status-index.replaced",
            epoch,
            sequence: 2,
            refs: [
                { backend: "pi", deviceId: "dev_pi", projectId: "proj_a", projectPath: "pi-project:proj_a", sessionId: "pis_a", status: "busy" },
                { backend: "pi", deviceId: "dev_pi", projectId: "proj_b", projectPath: "pi-project:proj_b", sessionId: "pis_b", status: "idle" },
            ],
        })));
        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_pi:pi-project:proj_a"]).toEqual({ pis_a: "busy" });

        useWebStore.getState().setPiSessionRuntimeStatus("dev_pi", "pi-project:proj_a", "pis_a", "idle");
        act(() => sources[0].dispatchEvent(message("source_resync", { backend: "pi", deviceId: "dev_pi" })));
        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey).toEqual({
            "dev_pi:/workspace/opencode": { ses_open: "busy" },
            "dev_pi:pi-project:proj_a": { pis_a: "idle" },
            "dev_pi:pi-project:proj_b": { pis_b: "idle" },
        });
    });

    it("keeps a locally submitted Pi session busy across the pre-prompt idle baseline", () => {
        useWebStore.setState({ currentUserId: "user-a" });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: vi.fn(),
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        const token = beginPiPromptSubmission("user-a", "dev_pi", "pis_a");
        try {
            act(() => sources[0].dispatchEvent(message("pi_session_status", {
                backend: "pi",
                deviceId: "dev_pi",
                type: "session-status-index.replaced",
                epoch,
                sequence: 2,
                refs: [{
                    backend: "pi", deviceId: "dev_pi", projectId: "proj_a",
                    projectPath: "pi-project:proj_a", sessionId: "pis_a", status: "idle",
                }],
            })));
            expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_pi:pi-project:proj_a"]).toEqual({ pis_a: "busy" });
        } finally {
            endPiPromptSubmission("user-a", "dev_pi", "pis_a", token);
        }
    });

    it("preserves an existing session title when the Pi status index replaces entries", () => {
        useWebStore.setState({
            sessionProjectIndex: {
                "dev_pi:pis_a": { deviceId: "dev_pi", projectID: "proj_a", projectPath: "pi-project:proj_a", title: "Refactor auth" },
                pis_a: { deviceId: "dev_pi", projectID: "proj_a", projectPath: "pi-project:proj_a", title: "Refactor auth" },
            },
        });
        renderHook(() => useAccountInteractionEvents({
            auth: "authenticated",
            applyOpencodeInteractionEvent: vi.fn(),
            notifyPiApprovalRequested: vi.fn(),
        }));
        act(() => sources[0].dispatchEvent(message("scope_replaced", {
            scopes: [{ backend: "pi", deviceId: "dev_pi", fullDevice: true }],
        })));
        act(() => sources[0].dispatchEvent(message("pi_session_status", {
            backend: "pi",
            deviceId: "dev_pi",
            type: "session-status-index.replaced",
            epoch,
            sequence: 2,
            refs: [
                { backend: "pi", deviceId: "dev_pi", projectId: "proj_a", projectPath: "pi-project:proj_a", sessionId: "pis_a", status: "busy" },
            ],
        })));
        expect(useWebStore.getState().sessionProjectIndex["dev_pi:pis_a"]).toMatchObject({
            deviceId: "dev_pi",
            projectID: "proj_a",
            projectPath: "pi-project:proj_a",
            title: "Refactor auth",
        });
        expect(useWebStore.getState().sessionProjectIndex.pis_a).toMatchObject({ title: "Refactor auth" });
    });
});

function message(type: string, data: Record<string, unknown>) {
    return new MessageEvent(type, { data: JSON.stringify(data) });
}
