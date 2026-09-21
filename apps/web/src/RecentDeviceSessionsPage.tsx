import { useConsoleContext } from "./ConsoleContext";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";

export function RecentDeviceSessionsPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  return <RecentDeviceSessionsPanel {...consoleLayoutProps.recentDeviceSessionsProps} showHeader={false} />;
}
