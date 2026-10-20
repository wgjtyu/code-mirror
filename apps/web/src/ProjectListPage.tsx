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
      currentPath={currentPath}
      idleProjectPaths={idleProjectPaths}
      onProjectListMetricsChange={onProjectListMetricsChange}
      onRefreshProjects={onRefreshProjects}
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
