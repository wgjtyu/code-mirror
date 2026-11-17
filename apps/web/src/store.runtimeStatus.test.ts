import { beforeEach, describe, expect, it } from "vitest";
import type { MessageBundle } from "./api";
import { useWebStore } from "./store";

const runtimeProject = "pi-project:/Users/alice/workspace/demo";

function reset() {
    useWebStore.getState().resetWorkspaceState();
}

describe("runtime status no-op updates", () => {
    beforeEach(reset);

    it("keeps the runtime status slices when a Pi session reports the same status", () => {
        const store = useWebStore.getState();
        store.setPiSessionRuntimeStatus("dev_1", runtimeProject, "pis_1", "busy");
        const statuses = useWebStore.getState().sessionRuntimeStatusByProjectKey;
        const fallback = useWebStore.getState().piFallbackRuntimeStatusByProjectKey;

        useWebStore.getState().setPiSessionRuntimeStatus("dev_1", runtimeProject, "pis_1", "busy");

        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey).toBe(statuses);
        expect(useWebStore.getState().piFallbackRuntimeStatusByProjectKey).toBe(fallback);
    });

    it("still replaces the runtime status slices when the status changes", () => {
        useWebStore.getState().setPiSessionRuntimeStatus("dev_1", runtimeProject, "pis_1", "busy");
        const statuses = useWebStore.getState().sessionRuntimeStatusByProjectKey;

        useWebStore.getState().setPiSessionRuntimeStatus("dev_1", runtimeProject, "pis_1", "idle");

        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey).not.toBe(statuses);
        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey[`dev_1:${runtimeProject}`]?.["pis_1"]).toBe("idle");
    });

    it("keeps a session status slice when the same status repeats", () => {
        useWebStore.getState().setSessionRuntimeStatus("dev_1", "/workspace/demo", "ses_1", "busy");
        const statuses = useWebStore.getState().sessionRuntimeStatusByProjectKey;

        useWebStore.getState().setSessionRuntimeStatus("dev_1", "/workspace/demo", "ses_1", "busy");

        expect(useWebStore.getState().sessionRuntimeStatusByProjectKey).toBe(statuses);
    });
});

describe("message cache usage no-op updates", () => {
    beforeEach(reset);

    it("keeps the context usage record when the reported usage did not change", () => {
        const messages: MessageBundle[] = [{ info: { id: "m1" }, parts: [{ id: "p1", type: "text", text: "hi" }] }];
        useWebStore.getState().setSessionMessageCache("dev_1:pis_1", messages, { tokens: 120, contextWindow: 200000 });
        const usage = useWebStore.getState().piContextUsageBySessionKey;

        useWebStore.getState().setSessionMessageCache("dev_1:pis_1", messages, { tokens: 120, contextWindow: 200000 });

        expect(useWebStore.getState().piContextUsageBySessionKey).toBe(usage);
    });

    it("replaces the context usage record when the reported usage changes", () => {
        const messages: MessageBundle[] = [{ info: { id: "m1" }, parts: [] }];
        useWebStore.getState().setSessionMessageCache("dev_1:pis_1", messages, { tokens: 120, contextWindow: 200000 });
        const usage = useWebStore.getState().piContextUsageBySessionKey;

        useWebStore.getState().setSessionMessageCache("dev_1:pis_1", messages, { tokens: 260, contextWindow: 200000 });

        expect(useWebStore.getState().piContextUsageBySessionKey).not.toBe(usage);
        expect(useWebStore.getState().piContextUsageBySessionKey["dev_1:pis_1"]).toEqual({ tokens: 260, contextWindow: 200000 });
    });
});
