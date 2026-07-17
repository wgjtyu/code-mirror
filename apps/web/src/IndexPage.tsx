import { useConsoleContext } from "./ConsoleContext";
import { MobileDeviceList } from "./MobileDeviceList";

export function IndexPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  return <MobileDeviceList {...consoleLayoutProps.mobileDeviceListProps} />;
}
