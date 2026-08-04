import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Device } from "./api";
import { useConsoleDerivedData } from "./useConsoleDerivedData";

function device(overrides: Partial<Device>): Device {
  return {
    id: "dev_1",
    name: "Mac",
    revoked: false,
    online: true,
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function baseInputs() {
  return {
    activeDirectory: "/workspace/app",
    currentUser: { id: "user_1", username: "alice", role: "member" },
    devices: [] as Device[],
    isMobileConsole: false,
    messages: [],
    modelLimits: {},
    mySharedProjects: [],
    mySharedSessions: [],
    projectResources: [],
    recentIdleSessions: {},
    recentProjects: [],
    selectedDeviceId: "dev_1",
    selectedModelBySessionId: {},
    selectedSessionId: "",
    sessionProjectIndex: {},
    sessionResources: [],
    sessions: [],
    sessionStatus: "",
  };
}

describe("useConsoleDerivedData restart capability", () => {
  it("enables restart for a device owner", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      devices: [device({ id: "dev_1", accessRole: "owner" })],
    }));
    expect(result.current.canRestartServe).toBe(true);
  });

  it("enables restart for a device operator", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      devices: [device({ id: "dev_1", accessRole: "operator" })],
    }));
    expect(result.current.canRestartServe).toBe(true);
  });

  it("enables restart for a legacy device with undefined access role", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      devices: [device({ id: "dev_1" })],
    }));
    expect(result.current.canRestartServe).toBe(true);
  });

  it("disables restart for a device viewer", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      devices: [device({ id: "dev_1", accessRole: "viewer" })],
    }));
    expect(result.current.canRestartServe).toBe(false);
  });

  it("does not let a project-only operator override a viewer device", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      devices: [device({ id: "dev_1", accessRole: "viewer" })],
      projectResources: [{
        id: "proj_1",
        deviceId: "dev_1",
        ownerUserId: "user_1",
        directory: "/workspace/app",
        accessRole: "operator",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      }],
    }));
    expect(result.current.canRestartServe).toBe(false);
  });
});
