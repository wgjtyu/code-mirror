import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = new Map<string, string>();
const warm = vi.fn((deviceId: string) => {
  if ((state.get(deviceId) ?? "closed") === "closed") state.set(deviceId, "warming");
});

vi.mock("./directTransport", () => ({
  directTransportState: (deviceId: string) => state.get(deviceId) ?? "closed",
  warmDirectTransport: (deviceId: string) => warm(deviceId),
}));

import { useDirectTransportKeepAlive } from "./useDirectTransportKeepAlive";

describe("useDirectTransportKeepAlive", () => {
  beforeEach(() => {
    state.clear();
    warm.mockClear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("warms the selected device and stops watching once the channel is ready", async () => {
    renderHook(() => useDirectTransportKeepAlive("dev_1", true));
    expect(warm).toHaveBeenCalledWith("dev_1");
    // warm 之后连接变为 warming，观察循环只做检查，不再重复建立。
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(warm).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying a closed channel with a bounded backoff", async () => {
    state.set("dev_1", "closed");
    warm.mockImplementation(() => undefined);
    renderHook(() => useDirectTransportKeepAlive("dev_1", true));
    expect(warm).toHaveBeenCalledTimes(1);
    // 第一次退避 30s，之后翻倍，上限 300s。
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warm).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warm).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(warm.mock.calls.length).toBeGreaterThan(3);
    expect(warm.mock.calls.length).toBeLessThan(20);
  });

  it("gives up when the backend disabled direct transport", async () => {
    state.set("dev_1", "unavailable");
    renderHook(() => useDirectTransportKeepAlive("dev_1", true));
    expect(warm).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(warm).not.toHaveBeenCalled();
  });

  it("warms nothing without an authenticated device, and follows the device switch", async () => {
    const { rerender, unmount } = renderHook(
      ({ deviceId, enabled }: { deviceId: string | undefined; enabled: boolean }) => useDirectTransportKeepAlive(deviceId, enabled),
      { initialProps: { deviceId: undefined as string | undefined, enabled: true } },
    );
    expect(warm).not.toHaveBeenCalled();
    rerender({ deviceId: "dev_1", enabled: false });
    expect(warm).not.toHaveBeenCalled();
    rerender({ deviceId: "dev_1", enabled: true });
    expect(warm).toHaveBeenCalledWith("dev_1");
    warm.mockClear();
    rerender({ deviceId: "dev_2", enabled: true });
    expect(warm).toHaveBeenCalledWith("dev_2");
    warm.mockClear();
    unmount();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(warm).not.toHaveBeenCalled();
  });
});
