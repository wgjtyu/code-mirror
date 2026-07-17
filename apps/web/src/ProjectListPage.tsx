import { useConsoleContext } from "./ConsoleContext";
import { MobileProjectPanel } from "./MobileProjectPanel";

export function ProjectListPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  const {
    currentPath,
    idleProjectPaths,
    onProjectListMetricsChange,
    onRefreshProjects,
    onRestartServe,
    onSelectProject,
    onShareProject,
    pendingCounts,
    projectResourcesByDirectory,
    projects,
    refreshing,
    restartBusy,
    selectedDeviceId,
  } = consoleLayoutProps.mobileProjectPanelProps;
  return (
    <MobileProjectPanel
      currentPath={currentPath}
      idleProjectPaths={idleProjectPaths}
      onProjectListMetricsChange={onProjectListMetricsChange}
      onRefreshProjects={onRefreshProjects}
      onRestartServe={onRestartServe}
      onSelectProject={onSelectProject}
      onShareProject={onShareProject}
      pendingCounts={pendingCounts}
      projectResourcesByDirectory={projectResourcesByDirectory}
      projects={projects}
      refreshing={refreshing}
      restartBusy={restartBusy}
      selectedDeviceId={selectedDeviceId}
    />
  );
}
