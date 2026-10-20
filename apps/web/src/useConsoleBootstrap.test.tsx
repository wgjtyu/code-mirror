import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useConsoleBootstrap } from "./useConsoleBootstrap";

describe("useConsoleBootstrap", () => {
  it("discovers Pi projects before loading resource snapshots", async () => {
    const calls: string[] = [];
    const refreshDevices = vi.fn(async () => { calls.push("devices"); });
    const refreshMyShares = vi.fn(async () => { calls.push("shares"); });
    const refreshProjects = vi.fn(async () => { calls.push("projects"); });
    const refreshProjectResources = vi.fn(async () => { calls.push("projectResources"); });
    const refreshSessionResources = vi.fn(async () => { calls.push("sessionResources"); });
    const setAccessResourcesReady = vi.fn();

    renderHook(() => useConsoleBootstrap({
      auth: "authenticated",
      refreshDevices,
      refreshMyShares,
      refreshProjects,
      refreshProjectResources,
      refreshSessionResources,
      selectedDeviceId: "dev_1",
      sessionsLength: 0,
      setError: vi.fn(),
      setAccessResourcesReady,
    }));

    await waitFor(() => expect(setAccessResourcesReady).toHaveBeenCalledWith(true));
    expect(refreshProjects).toHaveBeenCalledWith("dev_1");
    expect(calls).toEqual(["devices", "projects", "projectResources", "sessionResources", "shares"]);
  });
});
