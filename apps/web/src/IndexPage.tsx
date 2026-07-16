import { ConsoleLayout } from "./ConsoleLayout";
import { useConsoleContext } from "./ConsoleContext";

export function IndexPage() {
  const { consoleLayoutProps, error } = useConsoleContext();
  return <ConsoleLayout {...consoleLayoutProps} error={error} />;
}
