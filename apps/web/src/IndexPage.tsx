import { useLocation } from "react-router";
import { useConsoleContext } from "./ConsoleContext";
import { MobileDeviceList } from "./MobileDeviceList";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
import { isDeviceListDevicesSearch } from "./routes";

export function IndexPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  const location = useLocation();
  if (!isMobileConsole) return null;
  if (isDeviceListDevicesSearch(location.search)) {
    return <MobileDeviceList {...consoleLayoutProps.mobileDeviceListProps} />;
  }
  return <RecentDeviceSessionsPanel {...consoleLayoutProps.recentDeviceSessionsProps} allDevices showHeader={false} />;
}
