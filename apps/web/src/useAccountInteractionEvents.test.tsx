import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useWebStore } from "./store";
import { useAccountInteractionEvents } from "./useAccountInteractionEvents";

const deviceId = "device-1";
const projectId = "project-1";
const projectPath = `pi-project:${projectId}`;
const identity = { backend: "pi", deviceId, projectId, projectPath };
const projectKey = `${deviceId}:${projectPath}`;

class FakeEventSource extends EventTarget {
    static connection: FakeEventSource;
    onerror = null;

    constructor() {
        super();
        FakeEventSource.connection = this;
    }

    close() {}

    emit(name: string, data: object) {
        act(() => this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })));
    }
}

afterEach(() => {
    cleanup();
    useWebStore.setState(useWebStore.getInitialState());
    vi.unstubAllGlobals();
});

it("keeps Pi, Antigravity and Codex status independent and applies activity immediately", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    useWebStore.setState({ currentUserId: "user-1" });
    renderHook(() => useAccountInteractionEvents({ auth: "authenticated", notifyPiApprovalRequested: vi.fn() }));
    const stream = FakeEventSource.connection;
    stream.emit("scope_replaced", { scopes: [{ ...identity, fullDevice: true }] });

    const snapshot = (sessionBackend: string, sequence: number, sessions: string[], status = "busy") =>
        stream.emit("pi_session_status", {
            ...identity,
            sessionBackend,
            type: "session-status-index.replaced",
            epoch: `status-epoch-${sessionBackend}`.padEnd(16, "-"),
            sequence,
            refs: sessions.map((sessionId) => ({ ...identity, sessionId, status })),
        });
    const statuses = () => useWebStore.getState().sessionRuntimeStatusByProjectKey[projectKey];

    snapshot("pi", 4, ["pi-1"]);
    snapshot("agy", 1, ["agy-1"]);
    snapshot("codex", 9, ["codex-1"]);
    expect(statuses()).toEqual({ "pi-1": "busy", "agy-1": "busy", "codex-1": "busy" });

    snapshot("pi", 3, ["pi-1"], "idle");
    expect(statuses()["pi-1"]).toBe("busy");
    stream.emit("source_resync", { ...identity, reason: "unknown_pi_session_status" });
    snapshot("agy", 2, []);
    expect(statuses()).toEqual({ "pi-1": "busy", "codex-1": "busy" });

    const activity = (sequence: number, status: string) => stream.emit("pi_session_activity", {
        ...identity,
        sessionId: "agy-1",
        epoch: "activity-epoch-agy",
        sequence,
        status,
    });
    activity(5, "busy");
    expect(statuses()["agy-1"]).toBe("busy");
    activity(4, "idle");
    expect(statuses()["agy-1"]).toBe("busy");
    activity(6, "idle");
    expect(statuses()["agy-1"]).toBe("idle");

    snapshot("", 1, ["legacy-1"]);
    expect(statuses()).toEqual({ "pi-1": "busy", "codex-1": "busy", "agy-1": "idle", "legacy-1": "busy" });
});
