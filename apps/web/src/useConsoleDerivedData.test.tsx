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
    piContextUsageBySessionKey: {},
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

describe("useConsoleDerivedData Pi access roles", () => {
  it("allows a Pi project operator to create sessions despite viewer device access", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      activeDirectory: "pi-project:pip_1",
      devices: [device({ id: "dev_1", accessRole: "viewer", backendKind: "hybrid" })],
      recentProjects: [{ id: "pip_1", worktree: "pi-project:pip_1", accessRole: "operator" }],
    }));

    expect(result.current.canCreateSession).toBe(true);
  });

  it("allows a Pi session operator to send despite viewer project and device access", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      activeDirectory: "pi-project:pip_1",
      devices: [device({ id: "dev_1", accessRole: "viewer", backendKind: "hybrid" })],
      recentProjects: [{ id: "pip_1", worktree: "pi-project:pip_1", accessRole: "viewer" }],
      selectedSessionId: "pis_1",
      sessions: [{ id: "pis_1", directory: "pi-project:pip_1", accessRole: "operator" }],
    }));

    expect(result.current.selectedSessionViewOnly).toBe(false);
    expect(result.current.sessionAccessRoles.pis_1).toBe("operator");
  });

  it("does not revive a stale session model after an authoritative Pi choice is cleared", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      activeDirectory: "pi-project:pip_1",
      devices: [device({ id: "dev_1", backendKind: "pi" })],
      selectedSessionId: "pis_1",
      sessions: [{
        id: "pis_1",
        directory: "pi-project:pip_1",
        model: { providerID: "stale", id: "stale-model", variant: "default" },
      }],
    }));

    expect(result.current.selectedModelKey).toBe("");
    expect(result.current.selectedPromptModel).toBeUndefined();
  });
});

describe("useConsoleDerivedData Pi context usage", () => {
  it("maps a stored Pi usage report onto the context badge model", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      devices: [device({ id: "dev_1", backendKind: "pi" })],
      piContextUsageBySessionKey: { "dev_1:pis_1": { tokens: 1234, contextWindow: 2000 } },
      selectedSessionId: "pis_1",
    }));

    expect(result.current.selectedContextUsage).toEqual({ used: 1234, limit: 2000, percent: 62 });
    expect(result.current.selectedPiContextWindow).toBe(2000);
  });

  it("keeps the Pi window without usage when tokens are unknown", () => {
    const { result } = renderHook(() => useConsoleDerivedData({
      ...baseInputs(),
      devices: [device({ id: "dev_1", backendKind: "pi" })],
      piContextUsageBySessionKey: { "dev_1:pis_1": { tokens: null, contextWindow: 2000 } },
      selectedSessionId: "pis_1",
    }));

    expect(result.current.selectedContextUsage).toBeNull();
    expect(result.current.selectedPiContextWindow).toBe(2000);
  });
});
