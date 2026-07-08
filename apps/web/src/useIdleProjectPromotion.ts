import { useEffect } from "react";
import { OpencodeProject, logFrontend } from "./api";
import { promoteIdleProjects } from "./idleProjectPromotion";
import type { ProjectListMetrics } from "./ProjectList";

type UseIdleProjectPromotionOptions = {
  idleProjectTimes: Map<string, number>;
  projectListMetrics: ProjectListMetrics;
  recentProjects: OpencodeProject[];
  selectedDeviceId: string;
  setDeviceProjects: (deviceId: string, projects: OpencodeProject[]) => void;
};

export function useIdleProjectPromotion({ idleProjectTimes, projectListMetrics, recentProjects, selectedDeviceId, setDeviceProjects }: UseIdleProjectPromotionOptions) {
  useEffect(() => {
    if (!selectedDeviceId || idleProjectTimes.size === 0 || recentProjects.length === 0) return;
    const result = promoteIdleProjects(recentProjects, idleProjectTimes, projectListMetrics);
    if (result.moves.length === 0) return;
    setDeviceProjects(selectedDeviceId, result.projects);
    for (const move of result.moves) {
      void logFrontend("info", "frontend idle project promoted", move);
    }
  }, [idleProjectTimes, projectListMetrics, recentProjects, selectedDeviceId, setDeviceProjects]);
}
