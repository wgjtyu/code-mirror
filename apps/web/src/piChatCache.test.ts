import { beforeEach, describe, expect, it } from "vitest";
import { capturePiChatRequest, clearPiChatCache, commitPiChatSnapshot, getPiChatAnchor, getPiChatCursor, getPiChatLastEventId, invalidatePiChatRequests, isPiChatScopeCurrent, prunePiChatScopes } from "./piChatCache";
import { useWebStore } from "./store";
import { publishIndexedDbPurgeSignal } from "./indexedDbStorage";
import { piChatEventGap } from "./piEvent";
import { SESSION_MESSAGE_CACHE_LIMIT } from "./messageCacheDb";

const epoch = "abcdefghijklmnop";
const nextEpoch = "qrstuvwxyzabcdef";
const device = { id: "dev_1", name: "Pi", backendKind: "pi" as const, revoked: false, online: true, createdAt: "" };
const snapshot = (sequence: number, text = "live", next = epoch) => ({
    epoch: next, sequence, status: "idle" as const,
    messages: [{ id: "m1", role: "assistant" as const, text, createdAt: "2026-09-09T00:00:00Z" }],
});

beforeEach(() => {
    useWebStore.getState().resetWorkspaceState();
    useWebStore.setState({ currentUserId: "user-a", devices: [device], selectedDeviceId: "dev_1", selectedSessionId: "native_1" });
    clearPiChatCache();
});

describe("piChatCache", () => {
    it("commits the cache and cursor together without selecting Recent snapshots", () => {
        const seen: number[] = [];
        const unsubscribe = useWebStore.subscribe((state) => {
            if (state.messagesBySessionKey["dev_1:native_1"]) seen.push(getPiChatCursor("user-a", "dev_1", "native_1")!.sequence);
        });
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2))).toBe(true);
        unsubscribe();
        expect(seen).toEqual([2]);
        expect(useWebStore.getState().messages).toEqual([]);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"][0].parts[0].text).toBe("live");
    });

    it("stores Pi context usage with the snapshot and clears it when unknown", () => {
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...snapshot(2), contextUsage: { tokens: 1234, contextWindow: 200000 } })).toBe(true);
        expect(useWebStore.getState().piContextUsageBySessionKey["dev_1:native_1"]).toEqual({ tokens: 1234, contextWindow: 200000 });
        // 被拒绝的陈旧快照不得改写已有用量。
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...snapshot(1), contextUsage: { tokens: 1, contextWindow: 1000 } })).toBe(false);
        expect(useWebStore.getState().piContextUsageBySessionKey["dev_1:native_1"]).toEqual({ tokens: 1234, contextWindow: 200000 });
        // 显式 null 或旧版 bridge 缺字段都表示未知，删除旧值。
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...snapshot(3), contextUsage: null })).toBe(true);
        expect(useWebStore.getState().piContextUsageBySessionKey["dev_1:native_1"]).toBeUndefined();
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...snapshot(4), contextUsage: { tokens: 10, contextWindow: 1000 } })).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...snapshot(5), contextUsage: { tokens: null, contextWindow: 1000 } })).toBe(true);
        expect(useWebStore.getState().piContextUsageBySessionKey["dev_1:native_1"]).toEqual({ tokens: null, contextWindow: 1000 });
    });

    it("rejects late history and restores selected messages to the valid cursor", () => {
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3));
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2, "stale"), { request, select: true })).toBe(false);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("live");
        expect(getPiChatCursor("user-a", "dev_1", "native_1")?.sequence).toBe(3);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(4), { request })).toBe(true);
    });

    it("accepts fresh same-cursor history without requiring an SSE content revision", () => {
        commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...snapshot(3, "partial"), status: "busy" });
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "final"), { request, select: true })).toBe(true);
        expect(getPiChatCursor("user-a", "dev_1", "native_1")).toEqual({ epoch, sequence: 3, status: "idle" });
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("final");

        const reread = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "external change without subscribers"), { request: reread })).toBe(true);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"][0].parts[0].text).toBe("external change without subscribers");
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("final");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "duplicate SSE"))).toBe(false);
    });

    it.each([false, true])("rejects equal-cursor history overtaken by SSE (prior cache: %s)", (hasCache) => {
        if (hasCache) commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2));
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "new SSE"), { select: true });
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "late history"), { request, select: true })).toBe(false);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("new SSE");
    });

    it.each([false, true])("orders concurrent same-cursor histories by request start (newer resolves first: %s)", (newerFirst) => {
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "original"));
        const older = capturePiChatRequest("user-a", "dev_1", "native_1");
        const newer = capturePiChatRequest("user-a", "dev_1", "native_1");
        if (!newerFirst) expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "older"), { request: older })).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "newer"), { request: newer })).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "late older"), { request: older })).toBe(false);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"][0].parts[0].text).toBe("newer");
    });

    it("retains the SSE barrier after a subsequent equal-cursor HTTP repair", () => {
        const old = capturePiChatRequest("user-a", "dev_1", "native_1");
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "SSE"));
        const fresh = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "repaired"), { request: fresh })).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "stale"), { request: old })).toBe(false);
    });

    it("replaces partial IDs with finalized IDs instead of retaining ghost messages", () => {
        const partial = snapshot(2, "partial");
        partial.messages[0].id = "pim_partial";
        commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...partial, status: "busy" }, { select: true });
        const final = snapshot(2, "final");
        final.messages[0].id = "pim_final";
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", final, { request, select: true })).toBe(true);
        expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["pim_final"]);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"].map((message) => message.info.id)).toEqual(["pim_final"]);
        const stableID = capturePiChatRequest("user-a", "dev_1", "native_1");
        final.messages[0].text = "updated with the same ID";
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", final, { request: stableID, select: true })).toBe(true);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("updated with the same ID");
    });

    it("does not restore old selected messages if a subscriber commits a newer snapshot", () => {
        const unsubscribe = useWebStore.subscribe(() => {
            if (getPiChatCursor("user-a", "dev_1", "native_1")?.sequence === 1) {
                commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2, "newer"));
            }
        });
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1, "older"), { select: true })).toBe(false);
        unsubscribe();
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("newer");
        expect(getPiChatCursor("user-a", "dev_1", "native_1")?.sequence).toBe(2);
    });

    it("rejects cross-epoch history races, including requests captured without a cursor", () => {
        const initial = capturePiChatRequest("user-a", "dev_1", "native_1");
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(10));
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1, "new epoch", nextEpoch));
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(11), { request })).toBe(false);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(12), { request: initial })).toBe(false);
        const fresh = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1, "restart", "zyxwvutsrqponmlk"), { request: fresh })).toBe(true);
    });

    it("invalidates old connection requests without losing the committed cursor", () => {
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1));
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        invalidatePiChatRequests("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2), { request })).toBe(false);
        expect(isPiChatScopeCurrent(request)).toBe(true);
        expect(getPiChatCursor("user-a", "dev_1", "native_1")?.sequence).toBe(1);
    });

    it("rejects mismatched identities and does not use cursors as authorization", () => {
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-b", "dev_1", "native_1", snapshot(1))).toBe(false);
        expect(commitPiChatSnapshot("user-a", "dev_2", "native_1", snapshot(1), { request })).toBe(false);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_2", snapshot(1), { request })).toBe(false);
        expect(commitPiChatSnapshot("user-a", "dev_1", "invalid session", snapshot(1))).toBe(false);
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1));
        useWebStore.setState({ devices: [] });
        expect(getPiChatCursor("user-a", "dev_1", "native_1")).toBeUndefined();
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2))).toBe(false);
        useWebStore.setState({ devices: [device] });
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2), { request })).toBe(false);
    });

    it("isolates the same session ID on two authorized devices", () => {
        useWebStore.setState({ devices: [device, { ...device, id: "dev_2" }] });
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_2", "native_1", snapshot(1), { request })).toBe(false);
        expect(commitPiChatSnapshot("user-a", "dev_2", "native_1", snapshot(1, "other device"), { select: true })).toBe(true);
        expect(useWebStore.getState().messages).toEqual([]);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1), { request, select: true })).toBe(true);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("live");
        expect(useWebStore.getState().messagesBySessionKey["dev_2:native_1"][0].parts[0].text).toBe("other device");
    });

    it("invalidates pending requests even when a purged session has never been cached", () => {
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        publishIndexedDbPurgeSignal({ scope: "session", deviceId: "dev_1", sessionId: "native_1" });
        expect(isPiChatScopeCurrent(request)).toBe(false);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1), { request })).toBe(false);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"]).toBeUndefined();
    });

    it("preserves stream scope through capacity eviction but invalidates cursor and old history", () => {
        const stream = capturePiChatRequest("user-a", "dev_1", "native_1");
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3), { select: true });
        const pending = capturePiChatRequest("user-a", "dev_1", "native_1");
        for (let index = 0; index < SESSION_MESSAGE_CACHE_LIMIT; index++) {
            useWebStore.getState().setSessionMessageCache(`dev_1:native_other_${index}`, []);
        }
        expect(Object.keys(useWebStore.getState().messagesBySessionKey)).toHaveLength(SESSION_MESSAGE_CACHE_LIMIT);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"]).toBeUndefined();
        expect(getPiChatCursor("user-a", "dev_1", "native_1")).toBeUndefined();
        expect(isPiChatScopeCurrent(stream)).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(4, "pre-eviction history"), { request: pending })).toBe(false);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"]).toBeUndefined();

        const fresh = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(3, "restored"), { request: fresh })).toBe(true);
        expect(isPiChatScopeCurrent(stream)).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(4, "next event"), { select: true })).toBe(true);
        expect(useWebStore.getState().messages[0].parts[0].text).toBe("next event");

        publishIndexedDbPurgeSignal({ scope: "session", deviceId: "dev_1", sessionId: "native_1" });
        expect(isPiChatScopeCurrent(stream)).toBe(false);
        expect(isPiChatScopeCurrent(fresh)).toBe(false);
        expect(getPiChatCursor("user-a", "dev_1", "native_1")).toBeUndefined();
    });

    it("prunes uncached revoked requests while preserving authorized stream identities and requests", () => {
        useWebStore.setState({ devices: [device, { ...device, id: "dev_2" }] });
        const selected = capturePiChatRequest("user-a", "dev_1", "native_1");
        commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1), { select: true });
        const selectedHistory = capturePiChatRequest("user-a", "dev_1", "native_1");
        const revoked = capturePiChatRequest("user-a", "dev_1", "native_revoked");
        const otherDevice = capturePiChatRequest("user-a", "dev_2", "native_revoked");
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_revoked"]).toBeUndefined();

        prunePiChatScopes("user-a", (deviceId, sessionId) => deviceId === "dev_2" || sessionId === "native_1");

        expect(isPiChatScopeCurrent(revoked)).toBe(false);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_revoked", snapshot(1), { request: revoked })).toBe(false);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_revoked"]).toBeUndefined();
        expect(isPiChatScopeCurrent(selected)).toBe(true);
        expect(getPiChatCursor("user-a", "dev_1", "native_1")?.sequence).toBe(1);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1, "revalidated"), { request: selectedHistory })).toBe(true);
        expect(isPiChatScopeCurrent(otherDevice)).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_2", "native_revoked", snapshot(1), { request: otherDevice })).toBe(true);
    });

    it("does not let another account's scope replacement invalidate current requests", () => {
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        prunePiChatScopes("user-b", () => false);
        expect(isPiChatScopeCurrent(request)).toBe(true);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1), { request })).toBe(true);
    });

    it("invalidates tokens across logout/login, account ABA and scope cleanup", () => {
        for (const invalidate of [
            () => { useWebStore.setState({ currentUserId: "" }); useWebStore.setState({ currentUserId: "user-a" }); },
            () => { useWebStore.setState({ currentUserId: "user-b" }); useWebStore.setState({ currentUserId: "user-a" }); },
            () => clearPiChatCache("user-a", "dev_1", "native_1"),
        ]) {
            const request = capturePiChatRequest("user-a", "dev_1", "native_1");
            commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(1));
            invalidate();
            expect(isPiChatScopeCurrent(request)).toBe(false);
            expect(getPiChatCursor("user-a", "dev_1", "native_1")).toBeUndefined();
            expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(2), { request })).toBe(false);
        }
    });

    it("appends an incremental delta and keeps earlier messages", () => {
        const at = (second: number) => `2026-09-09T00:00:0${second}Z`;
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 5, status: "idle",
            messages: [
                { id: "m1", role: "user", text: "hello", createdAt: at(1) },
                { id: "m2", role: "assistant", text: "hi", createdAt: at(2) },
            ],
        })).toBe(true);
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 6, status: "idle",
            messages: [{ id: "m3", role: "assistant", text: "more", createdAt: at(3) }],
        }, { request, append: true })).toBe(true);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"].map((message) => message.info.id)).toEqual(["m1", "m2", "m3"]);
    });

    it("keeps the cache when an incremental delta has no new messages", () => {
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", snapshot(5))).toBe(true);
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { ...snapshot(5), messages: [] }, { request, append: true })).toBe(true);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"].map((message) => message.info.id)).toEqual(["m1"]);
        expect(getPiChatCursor("user-a", "dev_1", "native_1")?.sequence).toBe(5);
    });

    it("tracks the stable sync anchor and the last applied event id", () => {
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 1, status: "busy", eventId: 7,
            messages: [
                { id: "u1", role: "user", text: "hello", createdAt: "2026-09-09T00:00:01Z" },
                { id: "a1", role: "assistant", text: "partial", createdAt: "2026-09-09T00:00:02Z" },
            ],
        })).toBe(true);
        // busy 时最后一条可能仍在增长，锚点退一条。
        expect(getPiChatAnchor("user-a", "dev_1", "native_1")).toBe("u1");
        expect(getPiChatLastEventId("user-a", "dev_1", "native_1")).toBe(7);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 2, status: "idle", eventId: 6,
            messages: [
                { id: "u1", role: "user", text: "hello", createdAt: "2026-09-09T00:00:01Z" },
                { id: "a1", role: "assistant", text: "final", createdAt: "2026-09-09T00:00:02Z" },
            ],
        })).toBe(true);
        expect(getPiChatAnchor("user-a", "dev_1", "native_1")).toBe("a1");
        // 事件编号只增不减。
        expect(getPiChatLastEventId("user-a", "dev_1", "native_1")).toBe(7);
    });

    it("applies removals before merging a delta", () => {
        const at = (second: number) => `2026-09-09T00:00:0${second}Z`;
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 5, status: "idle",
            messages: [
                { id: "m1", role: "user", text: "one", createdAt: at(1) },
                { id: "m2", role: "assistant", text: "two", createdAt: at(2) },
                { id: "m3", role: "user", text: "three", createdAt: at(3) },
            ],
        })).toBe(true);
        const request = capturePiChatRequest("user-a", "dev_1", "native_1");
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 6, status: "idle",
            messages: [{ id: "m4", role: "assistant", text: "four", createdAt: at(4) }],
            removals: ["m2"],
        }, { request, append: true })).toBe(true);
        expect(useWebStore.getState().messagesBySessionKey["dev_1:native_1"].map((message) => message.info.id)).toEqual(["m1", "m3", "m4"]);
    });

    it("resets the event baseline when the cursor epoch changes", () => {
        const at = (second: number) => `2026-09-09T00:00:0${second}Z`;
        const message = { id: "m1", role: "user" as const, text: "hello", createdAt: at(1) };
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { epoch, sequence: 4, status: "idle", eventId: 12, messages: [message] })).toBe(true);
        expect(getPiChatLastEventId("user-a", "dev_1", "native_1")).toBe(12);
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", { epoch: nextEpoch, sequence: 1, status: "idle", eventId: 0, messages: [message] })).toBe(true);
        // bridge 重启后编号从 1 重新计数，基线必须跟着 epoch 重置。
        expect(getPiChatLastEventId("user-a", "dev_1", "native_1")).toBe(0);
    });
});

describe("Pi chat event baseline", () => {
    it("advances the event id for an event that does not change the revision", () => {
        const epoch = "abcdefghijklmnop";
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 5, status: "busy", eventId: 7,
            messages: [{ id: "m1", role: "user", text: "hello", createdAt: "2026-09-09T00:00:01Z" }],
        })).toBe(true);
        // message_start 这类事件只推进事件编号，内容修订号不变。
        expect(commitPiChatSnapshot("user-a", "dev_1", "native_1", {
            epoch, sequence: 5, status: "busy", eventId: 8, messages: [],
        })).toBe(false);
        expect(getPiChatLastEventId("user-a", "dev_1", "native_1")).toBe(8);
        // 后续事件从 8 继续，不再被判定为漏事件。
        expect(piChatEventGap(getPiChatLastEventId("user-a", "dev_1", "native_1"), {
            type: "chat.delta", sessionId: "native_1", epoch, sequence: 6, status: "busy",
            messages: [], contextUsage: null, eventId: 9, prevEventId: 8,
        })).toBe(false);
    });
});
