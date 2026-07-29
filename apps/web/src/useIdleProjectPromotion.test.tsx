import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useIdleProjectPromotion } from "./useIdleProjectPromotion";

const projects = [
  { id: "visible", worktree: "/workspace/visible" },
  { id: "idle", worktree: "/workspace/idle" },
];
const idleProjectTimes = new Map([["/workspace/idle", 1]]);

describe("useIdleProjectPromotion", () => {
  it("does not promote before the project list has real measurements", () => {
    const reorderDeviceProjects = vi.fn();

    renderHook(() => useIdleProjectPromotion({
      enabled: true,
      idleProjectTimes,
      projectListMetrics: { viewportHeight: 0, cardHeight: 0, visibleCount: 1 },
      recentProjects: projects,
      reorderDeviceProjects,
      selectedDeviceId: "dev_1",
    }));

    expect(reorderDeviceProjects).not.toHaveBeenCalled();
  });

  it("does not promote when the current route does not show projects", () => {
    const reorderDeviceProjects = vi.fn();

    renderHook(() => useIdleProjectPromotion({
      enabled: false,
      idleProjectTimes,
      projectListMetrics: { viewportHeight: 80, cardHeight: 80, visibleCount: 1 },
      recentProjects: projects,
      reorderDeviceProjects,
      selectedDeviceId: "dev_1",
    }));

    expect(reorderDeviceProjects).not.toHaveBeenCalled();
  });
});
