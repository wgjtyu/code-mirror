import { useEffect } from "react";
import { OpencodeProject, logFrontend } from "./api";
import { promoteIdleProjects } from "./idleProjectPromotion";
import type { ProjectListMetrics } from "./ProjectList";

type UseIdleProjectPromotionOptions = {
  enabled: boolean;
  idleProjectTimes: Map<string, number>;
  projectListMetrics: ProjectListMetrics;
  recentProjects: OpencodeProject[];
  reorderDeviceProjects: (deviceId: string, orderedProjectKeys: string[]) => void;
  selectedDeviceId: string;
};

export function useIdleProjectPromotion({ enabled, idleProjectTimes, projectListMetrics, recentProjects, reorderDeviceProjects, selectedDeviceId }: UseIdleProjectPromotionOptions) {
  useEffect(() => {
    if (
      !enabled
      || !selectedDeviceId
      || idleProjectTimes.size === 0
      || recentProjects.length === 0
      || projectListMetrics.viewportHeight <= 0
      || projectListMetrics.cardHeight <= 0
      || projectListMetrics.visibleCount <= 0
    ) return;
    const result = promoteIdleProjects(recentProjects, idleProjectTimes, projectListMetrics);
    if (result.moves.length === 0) return;
    reorderDeviceProjects(selectedDeviceId, result.projects.map((project) => project.id || project.worktree));
    for (const move of result.moves) {
      void logFrontend("info", "frontend idle project promoted", move);
    }
  }, [enabled, idleProjectTimes, projectListMetrics, recentProjects, reorderDeviceProjects, selectedDeviceId]);
}
