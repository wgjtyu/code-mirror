import { useConsoleContext } from "./ConsoleContext";
import { ProjectPanel } from "./ProjectPanel";

export function ProjectListPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  return <ProjectPanel {...consoleLayoutProps.mobileProjectPanelProps} />;
}
