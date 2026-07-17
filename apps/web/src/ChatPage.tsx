import { useConsoleContext } from "./ConsoleContext";
import { ChatPanel } from "./ChatPanel";

export function ChatPage() {
  const { consoleLayoutProps, isMobileConsole } = useConsoleContext();
  if (!isMobileConsole) return null;
  return <ChatPanel {...consoleLayoutProps.chatPanelProps} />;
}
