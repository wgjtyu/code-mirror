import { useConsoleContext } from "./ConsoleContext";
import { MobileProjectPanel } from "./MobileProjectPanel";

export function ProjectListPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  const {
    canRestartServe,
    currentPath,
    idleProjectPaths,
    onProjectListMetricsChange,
    onRefreshProjects,
    onRestartServe,
    onSelectProject,
    onShareProject,
    onDeleteProject,
    projectStatusByPath,
    projectResourcesByDirectory,
    projects,
    refreshing,
    restartBusy,
    selectedDeviceId,
  } = consoleLayoutProps.mobileProjectPanelProps;
  return (
    <MobileProjectPanel
      canRestartServe={canRestartServe}
      currentPath={currentPath}
      idleProjectPaths={idleProjectPaths}
      onProjectListMetricsChange={onProjectListMetricsChange}
      onRefreshProjects={onRefreshProjects}
      onRestartServe={onRestartServe}
      onSelectProject={onSelectProject}
      onShareProject={onShareProject}
      onDeleteProject={onDeleteProject}
      projectStatusByPath={projectStatusByPath}
      projectResourcesByDirectory={projectResourcesByDirectory}
      projects={projects}
      refreshing={refreshing}
      restartBusy={restartBusy}
      selectedDeviceId={selectedDeviceId}
    />
  );
}
