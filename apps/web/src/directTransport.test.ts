import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForICEGathering, type DirectTimerScheduler } from "./directTransport";

// FakeGatheringSource 复刻 PeerConnection 收集阶段需要的最小事件接口。
class FakeGatheringSource extends EventTarget {
    iceGatheringState: RTCIceGatheringState = "gathering";

    emitCandidate(type: string) {
        const event = new Event("icecandidate") as Event & { candidate?: { type: string } };
        event.candidate = { type };
        this.dispatchEvent(event);
    }

    complete() {
        this.iceGatheringState = "complete";
        this.dispatchEvent(new Event("icegatheringstatechange"));
    }
}

const timers: DirectTimerScheduler = {
    set: (callback, delay) => setTimeout(callback, delay),
    clear: (timer) => clearTimeout(timer),
};

function settle(promise: Promise<void>) {
    const state: { status: "pending" | "fulfilled" | "rejected"; error?: Error } = { status: "pending" };
    promise.then(
        () => { state.status = "fulfilled"; },
        (error: Error) => { state.status = "rejected"; state.error = error; },
    );
    return state;
}

describe("waitForICEGathering", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("resolves at once when gathering already completed", async () => {
        const source = new FakeGatheringSource();
        source.iceGatheringState = "complete";
        await expect(waitForICEGathering(source, new AbortController().signal, timers)).resolves.toBeUndefined();
    });

    it("resolves after the grace period once a reflexive candidate arrives", async () => {
        // 收到 srflx 说明公网映射可用，不必等 complete。
        const source = new FakeGatheringSource();
        const state = settle(waitForICEGathering(source, new AbortController().signal, timers));
        source.emitCandidate("host");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(state.status).toBe("pending");
        source.emitCandidate("srflx");
        await vi.advanceTimersByTimeAsync(399);
        expect(state.status).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
        expect(state.status).toBe("fulfilled");
    });

    it("keeps waiting when only host candidates appear and fails at the deadline", async () => {
        // 纯 host 候选跨网络没有意义，仍然要等满上限再报错。
        const source = new FakeGatheringSource();
        const state = settle(waitForICEGathering(source, new AbortController().signal, timers));
        source.emitCandidate("host");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(state.status).toBe("pending");
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state.status).toBe("rejected");
        expect(state.error?.message).toBe("ICE gathering timed out");
    });

    it("resolves when gathering completes without any reflexive candidate", async () => {
        const source = new FakeGatheringSource();
        const state = settle(waitForICEGathering(source, new AbortController().signal, timers));
        source.emitCandidate("host");
        source.complete();
        await vi.advanceTimersByTimeAsync(0);
        expect(state.status).toBe("fulfilled");
    });

    it("starts the grace only once for repeated reflexive candidates", async () => {
        const source = new FakeGatheringSource();
        const state = settle(waitForICEGathering(source, new AbortController().signal, timers));
        source.emitCandidate("srflx");
        await vi.advanceTimersByTimeAsync(200);
        source.emitCandidate("prflx");
        await vi.advanceTimersByTimeAsync(200);
        expect(state.status).toBe("fulfilled");
    });

    it("rejects when the warm controller aborts", async () => {
        const source = new FakeGatheringSource();
        const controller = new AbortController();
        const state = settle(waitForICEGathering(source, controller.signal, timers));
        controller.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(state.status).toBe("rejected");
    });

    it("stops listening after it settles", async () => {
        const source = new FakeGatheringSource();
        const state = settle(waitForICEGathering(source, new AbortController().signal, timers));
        source.emitCandidate("srflx");
        await vi.advanceTimersByTimeAsync(400);
        expect(state.status).toBe("fulfilled");
        // 结束后再收到候选不应改变任何状态，也不应抛错。
        source.emitCandidate("srflx");
        source.complete();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(state.status).toBe("fulfilled");
    });
});
