import { useLocation } from "react-router";
import { useConsoleContext } from "./ConsoleContext";
import { MobileDeviceList } from "./MobileDeviceList";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
import { isDeviceListRecentSearch } from "./routes";

export function IndexPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  const location = useLocation();
  if (!isMobileConsole) return null;
  if (isDeviceListRecentSearch(location.search)) {
    return <RecentDeviceSessionsPanel {...consoleLayoutProps.recentDeviceSessionsProps} allDevices />;
  }
  return <MobileDeviceList {...consoleLayoutProps.mobileDeviceListProps} />;
}
