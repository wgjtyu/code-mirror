import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useServerChan } from "./useServerChan";

const { getServerChanConfig, updateServerChanConfig, deleteServerChanConfig, sendServerChanTestPush } = vi.hoisted(() => ({
  getServerChanConfig: vi.fn(),
  updateServerChanConfig: vi.fn(),
  deleteServerChanConfig: vi.fn(),
  sendServerChanTestPush: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  getServerChanConfig: (...args: unknown[]) => getServerChanConfig(...args),
  updateServerChanConfig: (...args: unknown[]) => updateServerChanConfig(...args),
  deleteServerChanConfig: (...args: unknown[]) => deleteServerChanConfig(...args),
  sendServerChanTestPush: (...args: unknown[]) => sendServerChanTestPush(...args),
}));

afterEach(() => {
  vi.restoreAllMocks();
  getServerChanConfig.mockReset();
  updateServerChanConfig.mockReset();
  deleteServerChanConfig.mockReset();
  sendServerChanTestPush.mockReset();
});

describe("useServerChan", () => {
  it("does not call the backend when signed out", async () => {
    const { result } = renderHook(() => useServerChan({ currentUserId: "" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getServerChanConfig).not.toHaveBeenCalled();
    expect(result.current.config).toBeNull();
  });

  it("loads the account configuration", async () => {
    getServerChanConfig.mockResolvedValue({ configured: true, enabled: true, sendkeyHint: "sctp1...3456" });
    const { result } = renderHook(() => useServerChan({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.config?.configured).toBe(true));
    expect(result.current.config?.enabled).toBe(true);
    expect(result.current.config?.sendkeyHint).toBe("sctp1...3456");
    expect(result.current.error).toBe("");
  });

  it("saves a SendKey and applies the response", async () => {
    getServerChanConfig.mockResolvedValue({ configured: false, enabled: false });
    updateServerChanConfig.mockResolvedValue({ configured: true, enabled: false, sendkeyHint: "sctp1...3456" });
    const { result } = renderHook(() => useServerChan({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.config?.configured).toBe(false));
    let ok = false;
    await act(async () => {
      ok = await result.current.saveSendKey("sctp12345tAbCdEf123456");
    });
    expect(ok).toBe(true);
    expect(updateServerChanConfig).toHaveBeenCalledWith({ sendkey: "sctp12345tAbCdEf123456" });
    expect(result.current.config?.configured).toBe(true);
  });

  it("keeps the previous state and reports the error when enabling fails", async () => {
    getServerChanConfig.mockResolvedValue({ configured: true, enabled: false, sendkeyHint: "sctp1...3456" });
    updateServerChanConfig.mockRejectedValue(new Error("a SendKey is required before phone push can be enabled"));
    const { result } = renderHook(() => useServerChan({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.config?.configured).toBe(true));
    let ok = true;
    await act(async () => {
      ok = await result.current.setEnabled(true);
    });
    expect(ok).toBe(false);
    expect(result.current.config?.enabled).toBe(false);
    expect(result.current.error).toContain("SendKey is required");
  });

  it("removes the SendKey", async () => {
    getServerChanConfig.mockResolvedValue({ configured: true, enabled: true, sendkeyHint: "sctp1...3456" });
    deleteServerChanConfig.mockResolvedValue({ configured: false, enabled: false });
    const { result } = renderHook(() => useServerChan({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.config?.configured).toBe(true));
    await act(async () => {
      await result.current.removeSendKey();
    });
    expect(result.current.config?.configured).toBe(false);
    expect(deleteServerChanConfig).toHaveBeenCalledOnce();
  });

  it("tracks the test push state", async () => {
    getServerChanConfig.mockResolvedValue({ configured: true, enabled: true, sendkeyHint: "sctp1...3456" });
    sendServerChanTestPush.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useServerChan({ currentUserId: "u_1" }));
    await waitFor(() => expect(result.current.config?.configured).toBe(true));
    await act(async () => {
      await result.current.sendTest();
    });
    expect(result.current.testState).toBe("sent");

    sendServerChanTestPush.mockRejectedValue(new Error("delivery failed"));
    await act(async () => {
      await result.current.sendTest();
    });
    expect(result.current.testState).toBe("failed");
    expect(result.current.error).toBe("delivery failed");
  });
});
