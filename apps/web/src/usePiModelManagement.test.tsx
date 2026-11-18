import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listPiModels, type PiModelCatalog, RequestError } from "./api";
import { usePiModelManagement } from "./usePiModelManagement";

vi.mock("./api", async (importOriginal) => ({
    ...await importOriginal<typeof import("./api")>(),
    listPiModels: vi.fn(),
}));

const catalog: PiModelCatalog = {
    models: [{ providerId: "local", modelId: "model-1", reasoning: false }],
    current: null,
};

function options() {
    return {
        accountId: "account-1",
        auth: "authenticated",
        selectedDeviceId: "device-1",
        selectedSessionId: "native-session-1",
        setSelectedSessionModel: vi.fn(),
    };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((complete) => { resolve = complete; });
    return { promise, resolve };
}

describe("usePiModelManagement catalog feedback", () => {
    beforeEach(() => {
        vi.mocked(listPiModels).mockReset();
    });

    it("recovers from a failed request through the same manual refresh callback", async () => {
        vi.mocked(listPiModels)
            .mockRejectedValueOnce(new RequestError("failed", 502, "coding_agent_failed"))
            .mockResolvedValueOnce(catalog);
        const opts = options();
        const { result } = renderHook(() => usePiModelManagement(opts));
        await waitFor(() => expect(result.current.status).toBe("error"));
        expect(result.current.models).toEqual([]);
        act(() => result.current.refresh());
        await waitFor(() => expect(result.current.status).toBe("ready"));
        expect(result.current.models.map((model) => model.key)).toEqual(["local/model-1"]);
        expect(listPiModels).toHaveBeenCalledTimes(2);
    });

    it("preserves the last catalog during a refresh and after refresh failure", async () => {
        const refresh = deferred<PiModelCatalog>();
        vi.mocked(listPiModels).mockResolvedValueOnce(catalog).mockReturnValueOnce(refresh.promise);
        const opts = options();
        const { result } = renderHook(() => usePiModelManagement(opts));
        await waitFor(() => expect(result.current.status).toBe("ready"));
        act(() => result.current.refresh());
        expect(result.current.status).toBe("loading");
        expect(result.current.models).toHaveLength(1);
        // 非法响应也是加载失败，不能把旧列表替换成空目录。
        await act(async () => refresh.resolve({ ...catalog, current: { providerId: "local", modelId: "missing" } }));
        expect(result.current.status).toBe("error");
        expect(result.current.models.map((model) => model.key)).toEqual(["local/model-1"]);
    });

    it("reports a valid empty response as ready, not error", async () => {
        vi.mocked(listPiModels).mockResolvedValueOnce({ models: [], current: null });
        const opts = options();
        const { result } = renderHook(() => usePiModelManagement(opts));
        await waitFor(() => expect(result.current.status).toBe("ready"));
        expect(result.current.models).toEqual([]);
    });

    it("reports unsupported operations separately from request failures", async () => {
        vi.mocked(listPiModels).mockRejectedValueOnce(new RequestError("unsupported", 501, "model_operation_unsupported"));
        const opts = options();
        const { result } = renderHook(() => usePiModelManagement(opts));
        await waitFor(() => expect(result.current.status).toBe("unsupported"));
        expect(result.current.models).toEqual([]);
    });

    it("does not display a late catalog from a previously selected session", async () => {
        const previous = deferred<PiModelCatalog>();
        vi.mocked(listPiModels).mockReturnValueOnce(previous.promise).mockResolvedValueOnce({ models: [], current: null });
        const opts = options();
        const { result, rerender } = renderHook((props) => usePiModelManagement(props), { initialProps: opts });
        rerender({ ...opts, selectedSessionId: "native-session-2" });
        await waitFor(() => expect(result.current.status).toBe("ready"));
        await act(async () => previous.resolve(catalog));
        expect(result.current.models).toEqual([]);
        expect(opts.setSelectedSessionModel).toHaveBeenCalledTimes(1);
        expect(opts.setSelectedSessionModel).toHaveBeenCalledWith("native-session-2", undefined);
    });
});
