import { useConsoleContext } from "./ConsoleContext";
import { SessionList } from "./SessionList";

export function SessionListPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  return <SessionList {...consoleLayoutProps.sessionListProps} />;
}
