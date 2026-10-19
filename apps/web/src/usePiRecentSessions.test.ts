import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncompleteCatalogError, listPiChatHistory, listPiProjects, listProjectSessionCatalog, type Device, type ProjectResource, type SessionResource } from "./api";
import { commitPiChatSnapshot } from "./piChatCache";
import { publishIndexedDbPurgeSignal } from "./indexedDbStorage";
import { publishPiSessionActivity } from "./piSessionActivity";
import { useWebStore } from "./store";
import { usePiRecentSessions, type UsePiRecentSessionsOptions } from "./usePiRecentSessions";

vi.mock("./api", async (importOriginal) => ({
    ...await importOriginal<typeof import("./api")>(),
    listPiChatHistory: vi.fn(), listPiProjects: vi.fn(), listProjectSessionCatalog: vi.fn(),
}));

const epoch = "abcdefghijklmnop";
const device = (id = "dev_1"): Device => ({ id, name: "Pi", backendKind: "pi", online: true, revoked: false, createdAt: "" });
const project = (deviceId = "dev_1", id = "pip_one"): ProjectResource => ({ id, deviceId, directory: `pi-project:${id}`, ownerUserId: "user", createdAt: "", updatedAt: "" });
const session = (deviceId = "dev_1", id = "pis_one", projectId = "pip_one"): SessionResource => ({ id, deviceId, projectId, ownerUserId: "user", seenAt: "", lastActivityTime: Date.now() });
const history = (text = "Final answer", sequence = 1) => ({
    cursor: { epoch, sequence }, status: "idle" as const,
    messages: [{ id: "answer", role: "assistant" as const, text, createdAt: new Date().toISOString() }],
});
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}
async function advance(ms = 1100) {
    for (let elapsed = 0; elapsed < ms; elapsed += 25) {
        await act(() => vi.advanceTimersByTimeAsync(Math.min(25, ms - elapsed)));
    }
}
function activity(overrides: Partial<Parameters<typeof publishPiSessionActivity>[0]> = {}) {
    act(() => publishPiSessionActivity({ userId: "user", deviceId: "dev_1", projectId: "pip_one", sessionId: "pis_one", status: "idle", ...overrides }));
}
function mount(overrides: Partial<UsePiRecentSessionsOptions> = {}) {
    let props: UsePiRecentSessionsOptions = {
        auth: "authenticated", userId: "user", deviceIds: ["dev_1"],
        projectResources: [project()], sessionResources: [session()],
        projectsAuthoritativelyFetched: true, sessionsAuthoritativelyFetched: true,
        refreshProjectResources: vi.fn(async () => {}), refreshSessionResources: vi.fn(async () => {}),
        ...overrides,
    };
    const hook = renderHook((value) => usePiRecentSessions(value), { initialProps: props });
    return { ...hook, props: () => props, update: (next: Partial<UsePiRecentSessionsOptions>) => {
        props = { ...props, ...next };
        hook.rerender(props);
    } };
}
const preview = (key = "dev_1:pis_one") => useWebStore.getState().messagesBySessionKey[key]?.[0]?.parts[0]?.text;

describe("usePiRecentSessions", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-09-09T12:00:00Z"));
        useWebStore.getState().resetWorkspaceState();
        useWebStore.setState({ currentUserId: "user", devices: [device()], devicesLoaded: true });
        vi.mocked(listPiProjects).mockReset().mockResolvedValue([]);
        vi.mocked(listProjectSessionCatalog).mockReset().mockResolvedValue({ items: [], truncated: false, catalogRevision: "1", preferenceRevision: "1" });
        vi.mocked(listPiChatHistory).mockReset().mockResolvedValue(history());
    });
    afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

    it("discovers an unknown project and session through authorized resources without entering chat", async () => {
        useWebStore.setState({ selectedDeviceId: "unrelated", selectedSessionId: "selected", activeProjectPath: "/untouched" });
        const view = mount({ projectResources: [], sessionResources: [] });
        vi.mocked(view.props().refreshProjectResources).mockImplementation(async () => { view.update({ projectResources: [project()] }); });
        vi.mocked(view.props().refreshSessionResources).mockImplementation(async () => { view.update({ sessionResources: [session()] }); });
        await advance();
        expect(listPiProjects).toHaveBeenCalledWith("dev_1", { signal: expect.any(AbortSignal) });
        expect(listProjectSessionCatalog).toHaveBeenCalledWith("pip_one", "dev_1", "active", undefined, { signal: expect.any(AbortSignal) });
        expect(preview()).toBe("Final answer");
        expect(useWebStore.getState()).toMatchObject({ selectedDeviceId: "unrelated", selectedSessionId: "selected", activeProjectPath: "/untouched", messages: [] });
    });

    it("coalesces brief view activation without competing with navigation hydration", async () => {
        const view = mount();
        await advance(500);
        expect(listPiProjects).not.toHaveBeenCalled();
        view.update({ deviceIds: [] });
        await advance(2000);
        expect(listProjectSessionCatalog).not.toHaveBeenCalled();
        expect(listPiChatHistory).not.toHaveBeenCalled();
    });

    it("serializes discovery across root devices and falls back to known projects on project.list failure", async () => {
        const pending = deferred<Awaited<ReturnType<typeof listPiProjects>>>();
        vi.mocked(listPiProjects).mockReturnValueOnce(pending.promise).mockRejectedValue(new Error("old bridge"));
        useWebStore.setState({ devices: [device(), device("dev_2")] });
        mount({ deviceIds: ["dev_1", "dev_2"], projectResources: [project(), project("dev_2", "pip_two")], sessionResources: [session(), session("dev_2", "pis_two", "pip_two")] });
        await advance();
        expect(listPiProjects).toHaveBeenCalledTimes(1);
        expect(listProjectSessionCatalog).not.toHaveBeenCalled();
        await act(() => pending.resolve([]));
        await advance();
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(2);
        expect(preview("dev_2:pis_two")).toBe("Final answer");
    });

    it("skips catalog refetches for known-session hints but still repairs same-cursor history", async () => {
        mount({ projectResources: [project(), project("dev_1", "pip_other")] });
        await advance();
        vi.mocked(listPiChatHistory).mockResolvedValue(history("New idle content"));
        for (let i = 0; i < 10; i++) activity({ sequence: i });
        await advance(1900);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(2);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        await advance(200);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(2);
        expect(preview()).toBe("New idle content");
        expect(listPiProjects).toHaveBeenCalledTimes(1);
        await advance(10_000);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(2);
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
    });

    it("refreshes the project catalog when a hint names an unknown session", async () => {
        mount();
        await advance(3000);
        const baseline = vi.mocked(listProjectSessionCatalog).mock.calls.length;
        activity({ sessionId: "pis_new", sequence: 1 });
        await advance(3000);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(baseline + 1);
    });

    it("does not starve reads during continuous hints or lose hints received in flight", async () => {
        mount();
        await advance();
        const pending = deferred<Awaited<ReturnType<typeof listPiChatHistory>>>();
        vi.mocked(listPiChatHistory).mockReturnValueOnce(pending.promise).mockResolvedValue(history("After inflight", 3));
        for (let i = 0; i < 5; i++) { activity({ sequence: i + 2 }); await advance(500); }
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        activity({ sequence: 9 });
        await act(() => pending.resolve(history("Before inflight", 2)));
        await advance(2100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(3);
        expect(preview()).toBe("After inflight");
    });

    it("reruns a catalog dirtied during its in-flight scan", async () => {
        const pending = deferred<Awaited<ReturnType<typeof listProjectSessionCatalog>>>();
        vi.mocked(listProjectSessionCatalog).mockReturnValueOnce(pending.promise);
        mount();
        await advance();
        // 未知会话才需要目录刷新；用未知会话验证「扫描期间被标脏后重跑」。
        activity({ sessionId: "pis_new" });
        await act(() => pending.resolve({ items: [], truncated: false, catalogRevision: "1", preferenceRevision: "1" }));
        await advance(2100);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(2);
    });

    it("revalidates metadata at 30 seconds and previews at 60 without hints or status loops", async () => {
        const view = mount();
        await advance();
        for (let i = 0; i < 5; i++) {
            act(() => { useWebStore.setState({ sessionRuntimeStatusByProjectKey: { "dev_1:pi-project:pip_one": { pis_one: "idle" } } }); });
            view.update({ refreshSessionResources: vi.fn(async () => {}) });
        }
        await advance(29_000);
        expect(listPiProjects).toHaveBeenCalledTimes(1);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        vi.mocked(listPiChatHistory).mockResolvedValue(history("Missed hint"));
        await advance(31_100);
        expect(listPiProjects).toHaveBeenCalledTimes(3);
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        expect(preview()).toBe("Missed hint");
    });

    it("bounds previews to 20 recent cards plus at most 20 dirty targets", async () => {
        const resources = Array.from({ length: 100 }, (_, i) => ({ ...session("dev_1", `pis_${i}`), lastActivityTime: Date.now() - i * 1000 }));
        mount({ sessionResources: resources });
        await advance();
        expect(listPiChatHistory).toHaveBeenCalledTimes(20);
        activity({ sessionId: "pis_99" });
        await advance(2100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(21);
        expect(preview("dev_1:pis_99")).toBe("Final answer");
    });

    it("keeps old cache and backs off failures despite more hints", async () => {
        mount();
        await advance();
        vi.mocked(listPiChatHistory).mockRejectedValue(new Error("offline"));
        activity();
        await advance(2100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        expect(preview()).toBe("Final answer");
        for (let i = 0; i < 8; i++) { activity(); await advance(500); }
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        await advance(1100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(3);
        vi.mocked(listPiChatHistory).mockResolvedValue(history("Recovered", 2));
        await advance(10_100);
        expect(preview()).toBe("Recovered");
    });

    it("does not let late history replace a newer background stream snapshot", async () => {
        const pending = deferred<Awaited<ReturnType<typeof listPiChatHistory>>>();
        vi.mocked(listPiChatHistory).mockReturnValueOnce(pending.promise);
        mount();
        await advance();
        act(() => commitPiChatSnapshot("user", "dev_1", "pis_one", { ...history("Background final", 3).cursor, status: "idle", messages: history("Background final", 3).messages }));
        await act(() => pending.resolve(history("Stale", 1)));
        expect(preview()).toBe("Background final");
    });

    it.each(["logout", "offline", "hidden", "removed", "scope-reset"])("cancels late history on %s", async (reason) => {
        const pending = deferred<Awaited<ReturnType<typeof listPiChatHistory>>>();
        vi.mocked(listPiChatHistory).mockReturnValueOnce(pending.promise);
        const view = mount();
        await advance();
        const signal = vi.mocked(listPiChatHistory).mock.calls[0][2]!.signal!;
        if (reason === "logout") view.update({ auth: "anonymous" });
        if (reason === "offline") act(() => { useWebStore.setState({ devices: [{ ...device(), online: false }] }); });
        if (reason === "hidden") {
            vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
            act(() => document.dispatchEvent(new Event("visibilitychange")));
        }
        if (reason === "removed") view.update({ sessionResources: [] });
        if (reason === "scope-reset") activity({ deviceId: "", reset: true });
        expect(signal.aborted).toBe(true);
        await act(() => pending.resolve(history("Must not revive")));
        expect(preview()).toBeUndefined();
        if (reason !== "scope-reset") {
            await advance(3000);
            expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        }
    });

    it("reauthorizes scope resets before accepting new hints and discovers newly granted projects", async () => {
        const view = mount();
        await advance();
        activity({ deviceId: "", reset: true });
        vi.mocked(view.props().refreshProjectResources).mockImplementation(async () => { view.update({ projectResources: [project("dev_1", "pip_new")] }); });
        vi.mocked(view.props().refreshSessionResources).mockImplementation(async () => { view.update({ sessionResources: [session("dev_1", "pis_new", "pip_new")] }); });
        await advance(1100);
        expect(listProjectSessionCatalog).toHaveBeenLastCalledWith("pip_new", "dev_1", "active", undefined, { signal: expect.any(AbortSignal) });
        expect(preview("dev_1:pis_new")).toBe("Final answer");
    });

    it("waits for authoritative resources and ignores unauthorized, offline and non-Pi devices", async () => {
        useWebStore.setState({ devices: [device(), { ...device("revoked"), revoked: true }, { ...device("offline"), online: false }, { ...device("oc"), backendKind: "opencode" }] });
        const view = mount({ deviceIds: ["dev_1", "revoked", "offline", "oc", "unknown"], projectsAuthoritativelyFetched: false, sessionsAuthoritativelyFetched: false });
        await advance(4000);
        expect(listPiProjects).not.toHaveBeenCalled();
        view.update({ projectsAuthoritativelyFetched: true, sessionsAuthoritativelyFetched: true });
        await advance();
        expect(listPiProjects).toHaveBeenCalledTimes(1);
        activity({ userId: "other" });
        activity({ deviceId: "revoked" });
        await advance(2100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
    });

    it("refreshes partial catalog resources without a hot retry loop", async () => {
        vi.mocked(listProjectSessionCatalog).mockRejectedValue(new IncompleteCatalogError("partial"));
        const view = mount();
        await advance();
        expect(view.props().refreshSessionResources).toHaveBeenCalledTimes(1);
        await advance(29_000);
        expect(listProjectSessionCatalog).toHaveBeenCalledTimes(1);
    });

    it("uses the latest refresh callbacks without restarting scans on rerender", async () => {
        const view = mount();
        await advance();
        const refresh = vi.fn(async () => {});
        view.update({ refreshSessionResources: refresh, deviceIds: ["dev_1"] });
        activity({ sessionId: "pis_new" });
        await advance(2100);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(listPiProjects).toHaveBeenCalledTimes(1);
    });

    it("does not refresh resources from a catalog response that predates a scope reset", async () => {
        const pending = deferred<Awaited<ReturnType<typeof listProjectSessionCatalog>>>();
        vi.mocked(listProjectSessionCatalog).mockReturnValueOnce(pending.promise);
        const view = mount();
        await advance();
        activity({ deviceId: "", reset: true });
        expect(vi.mocked(listProjectSessionCatalog).mock.calls[0][4]!.signal!.aborted).toBe(true);
        await act(() => pending.resolve({ items: [], truncated: false, catalogRevision: "old", preferenceRevision: "1" }));
        expect(view.props().refreshSessionResources).not.toHaveBeenCalled();
    });

    it("aborts synchronously on session purge even before resource props are updated", async () => {
        const pending = deferred<Awaited<ReturnType<typeof listPiChatHistory>>>();
        vi.mocked(listPiChatHistory).mockReturnValueOnce(pending.promise);
        const view = mount();
        await advance();
        act(() => publishIndexedDbPurgeSignal({ scope: "session", deviceId: "dev_1", sessionId: "pis_one" }));
        expect(vi.mocked(listPiChatHistory).mock.calls[0][2]!.signal!.aborted).toBe(true);
        await act(() => pending.resolve(history("Deleted")));
        expect(preview()).toBeUndefined();
        view.update({ sessionResources: [] });
        await advance(3000);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
    });

    it("resumes after a hidden-page gap with reauthorization and a fresh snapshot", async () => {
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
        const view = mount();
        await advance();
        visibility.mockReturnValue("hidden");
        act(() => document.dispatchEvent(new Event("visibilitychange")));
        activity();
        await advance(65_000);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        vi.mocked(listPiChatHistory).mockResolvedValue(history("After hidden", 2));
        visibility.mockReturnValue("visible");
        act(() => document.dispatchEvent(new Event("visibilitychange")));
        await advance(1100);
        expect(view.props().refreshSessionResources).toHaveBeenCalledTimes(3);
        expect(preview()).toBe("After hidden");
    });

    it("backs off resource authorization failures instead of trusting stale lists", async () => {
        const view = mount();
        await advance();
        activity({ deviceId: "", reset: true });
        vi.mocked(view.props().refreshProjectResources).mockRejectedValue(new Error("scope unavailable"));
        await advance(1100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        await advance(4800);
        expect(view.props().refreshProjectResources).toHaveBeenCalledTimes(2);
        await advance(200);
        expect(view.props().refreshProjectResources).toHaveBeenCalledTimes(3);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
    });

    it("times out stalled reads, keeps the serial slot until abort settles, then retries with backoff", async () => {
        vi.mocked(listPiChatHistory).mockImplementationOnce((_deviceId, _sessionId, options) => new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        }));
        mount();
        await advance(21_100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
        expect(vi.mocked(listPiChatHistory).mock.calls[0][2]!.signal!.aborted).toBe(true);
        await advance(5100);
        expect(listPiChatHistory).toHaveBeenCalledTimes(2);
        expect(preview()).toBe("Final answer");
    });

    it("does not read catalog-only session ids until the authoritative list includes them", async () => {
        vi.mocked(listProjectSessionCatalog).mockResolvedValue({ items: [{ id: "pis_unconfirmed" }], truncated: false, catalogRevision: "1", preferenceRevision: "1" });
        const view = mount({ sessionResources: [] });
        await advance();
        activity({ sessionId: "pis_unconfirmed" });
        await advance(2100);
        expect(listPiChatHistory).not.toHaveBeenCalled();
        view.update({ sessionResources: [session("dev_1", "pis_unconfirmed")] });
        await advance();
        expect(listPiChatHistory).toHaveBeenCalledTimes(1);
    });
});
