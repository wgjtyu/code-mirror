import { beforeEach, describe, expect, it } from "vitest";
import { useWebStore } from "./store";

describe("visible session keys", () => {
    beforeEach(() => {
        useWebStore.getState().resetWorkspaceState();
    });

    it("dedupes reported keys and keeps their order", () => {
        useWebStore.getState().setVisibleSessionKeys(["dev_1:pis_b", "dev_1:pis_a", "dev_1:pis_b"]);
        expect(useWebStore.getState().visibleSessionKeys).toEqual(["dev_1:pis_b", "dev_1:pis_a"]);
    });

    it("ignores identical updates so prefetch scheduling does not churn", () => {
        useWebStore.getState().setVisibleSessionKeys(["dev_1:pis_a"]);
        const before = useWebStore.getState().visibleSessionKeys;
        useWebStore.getState().setVisibleSessionKeys(["dev_1:pis_a"]);
        expect(useWebStore.getState().visibleSessionKeys).toBe(before);
    });
});
