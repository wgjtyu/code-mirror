import { useConsoleContext } from "./ConsoleContext";
import { MobileSessionList } from "./MobileSessionList";

export function SessionListPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  return <MobileSessionList {...consoleLayoutProps.sessionListProps} />;
}
