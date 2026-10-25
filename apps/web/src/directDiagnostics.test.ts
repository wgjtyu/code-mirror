import { afterEach, describe, expect, it, vi } from "vitest";
import { emitDirectDiagnostic, setDirectDiagnosticSink } from "./directDiagnostics";

describe("direct diagnostics sink", () => {
    afterEach(() => {
        setDirectDiagnosticSink(undefined);
    });

    it("drops diagnostics when no sink is registered", () => {
        // 没有注册 sink 时（api.ts 被 mock、SSR、单元测试）必须静默丢弃。
        expect(() => emitDirectDiagnostic("info", "frontend direct close", { reason: "closed" })).not.toThrow();
    });

    it("forwards level, message and fields to the registered sink", () => {
        const sink = vi.fn();
        setDirectDiagnosticSink(sink);
        emitDirectDiagnostic("warn", "frontend direct warm", { outcome: "failed", failStage: "offer" });
        expect(sink).toHaveBeenCalledWith("warn", "frontend direct warm", { outcome: "failed", failStage: "offer" });
    });

    it("swallows a sink failure so diagnostics never break the transport", () => {
        setDirectDiagnosticSink(() => {
            throw new Error("sink exploded");
        });
        expect(() => emitDirectDiagnostic("info", "frontend direct warm", {})).not.toThrow();
    });

    it("stops forwarding after the sink is cleared", () => {
        const sink = vi.fn();
        setDirectDiagnosticSink(sink);
        setDirectDiagnosticSink(undefined);
        emitDirectDiagnostic("info", "frontend direct close", {});
        expect(sink).not.toHaveBeenCalled();
    });
});
