import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishPiSessionActivity } from "./piSessionActivity";
import { usePiProjectSessionActivity } from "./usePiProjectSessionActivity";

const options = {
    userId: "user_1",
    deviceId: "dev_1",
    projectId: "pip_1",
    directory: "pi-project:pip_1",
    deviceOnline: true,
    selectedSessionId: "native_1",
    revalidateSessions: vi.fn((_directory: string, _requestOptions?: { onBusy?: () => void }) => Promise.resolve()),
};

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    options.revalidateSessions.mockReset().mockResolvedValue(undefined);
});

describe("usePiProjectSessionActivity", () => {
    it("ignores busy activity and refreshes matching idle activity", async () => {
        vi.useFakeTimers();
        renderHook(() => usePiProjectSessionActivity(options));

        act(() => {
            publishPiSessionActivity({ userId: "other", deviceId: "dev_1", projectId: "pip_1", status: "busy" });
            publishPiSessionActivity({ userId: "user_1", deviceId: "dev_2", projectId: "pip_1", status: "busy" });
            publishPiSessionActivity({ userId: "user_1", deviceId: "dev_1", projectId: "pip_2", status: "busy" });
            publishPiSessionActivity({ userId: "user_1", deviceId: "dev_1", projectId: "pip_1", status: "busy" });
            publishPiSessionActivity({ userId: "user_1", deviceId: "dev_1", projectId: "pip_1", status: "busy" });
        });
        await act(() => vi.advanceTimersByTimeAsync(5_000));
        expect(options.revalidateSessions).not.toHaveBeenCalled();

        act(() => publishPiSessionActivity({
            userId: "user_1", deviceId: "dev_1", projectId: "pip_1", sessionId: "native_1", status: "idle",
        }));
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(options.revalidateSessions).toHaveBeenCalledTimes(1);
        expect(options.revalidateSessions).toHaveBeenCalledWith("pi-project:pip_1", expect.objectContaining({
            deviceId: "dev_1",
            preserveSessionId: "native_1",
            signal: expect.any(AbortSignal),
            throwOnError: true,
        }));
    });

    it("flushes idle activity immediately and does not queue busy hints in flight", async () => {
        vi.useFakeTimers();
        let resolve!: () => void;
        options.revalidateSessions.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
        renderHook(() => usePiProjectSessionActivity(options));

        act(() => publishPiSessionActivity({
            userId: "user_1", deviceId: "dev_1", projectId: "pip_1", sessionId: "native_1", status: "idle",
        }));
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(options.revalidateSessions).toHaveBeenCalledTimes(1);

        act(() => publishPiSessionActivity({
            userId: "user_1", deviceId: "dev_1", projectId: "pip_1", sessionId: "native_1", status: "busy",
        }));
        await act(async () => {
            resolve();
            await Promise.resolve();
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(options.revalidateSessions).toHaveBeenCalledTimes(1);
    });

    it("still refreshes after a source reset", async () => {
        vi.useFakeTimers();
        renderHook(() => usePiProjectSessionActivity(options));

        act(() => publishPiSessionActivity({
            userId: "user_1", deviceId: "dev_1", projectId: "pip_1", reset: true,
        }));
        await act(() => vi.advanceTimersByTimeAsync(999));
        expect(options.revalidateSessions).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(options.revalidateSessions).toHaveBeenCalledTimes(1);
    });

    it("uses a bounded fallback without treating the hint receipt time as activity", async () => {
        vi.useFakeTimers();
        renderHook(() => usePiProjectSessionActivity(options));

        await act(() => vi.advanceTimersByTimeAsync(29_999));
        expect(options.revalidateSessions).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(options.revalidateSessions).toHaveBeenCalledTimes(1);
    });

    it("retries when the regular session load is still busy", async () => {
        vi.useFakeTimers();
        options.revalidateSessions.mockImplementation(async (_directory, requestOptions) => requestOptions?.onBusy?.());
        renderHook(() => usePiProjectSessionActivity(options));

        act(() => publishPiSessionActivity({
            userId: "user_1", deviceId: "dev_1", projectId: "pip_1", status: "idle",
        }));
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(options.revalidateSessions).toHaveBeenCalledTimes(1);

        await act(() => vi.advanceTimersByTimeAsync(4_999));
        expect(options.revalidateSessions).toHaveBeenCalledTimes(1);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(options.revalidateSessions).toHaveBeenCalledTimes(2);
    });

    it("does not refresh a mismatched project scope or an offline device", async () => {
        vi.useFakeTimers();
        const { rerender } = renderHook(
            ({ directory, deviceOnline }) => usePiProjectSessionActivity({ ...options, directory, deviceOnline }),
            { initialProps: { directory: "pi-project:pip_2", deviceOnline: true } },
        );

        act(() => publishPiSessionActivity({
            userId: "user_1", deviceId: "dev_1", projectId: "pip_1", status: "idle",
        }));
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(options.revalidateSessions).not.toHaveBeenCalled();

        rerender({ directory: "pi-project:pip_1", deviceOnline: false });
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(options.revalidateSessions).not.toHaveBeenCalled();
    });
});
