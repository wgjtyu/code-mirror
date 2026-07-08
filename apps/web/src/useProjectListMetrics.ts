import { useCallback, useState } from "react";
import type { ProjectListMetrics } from "./ProjectList";

export function useProjectListMetrics() {
  const [projectListMetrics, setProjectListMetrics] = useState<ProjectListMetrics>({ cardHeight: 0, viewportHeight: 0, visibleCount: 1 });

  const handleProjectListMetricsChange = useCallback((metrics: ProjectListMetrics) => {
    setProjectListMetrics((current) => current.cardHeight === metrics.cardHeight && current.viewportHeight === metrics.viewportHeight && current.visibleCount === metrics.visibleCount ? current : metrics);
  }, []);

  return { handleProjectListMetricsChange, projectListMetrics };
}
