import { createContext, useContext } from "react";
import { ComponentProps } from "react";
import { ConsoleHeader } from "./ConsoleHeader";
import { ConsoleLayout } from "./ConsoleLayout";
import { NavbarInboxContent } from "./NavbarInbox";
import { NavbarSharedContent } from "./NavbarShared";
import { NavbarNotificationsContent } from "./NavbarNotifications";
import type { RegisterSubAgentMessageListener } from "./useSubAgentMessages";

export type ConsoleContextValue = {
  error: string;
  isMobileConsole: boolean;
  consoleLayoutProps: Omit<ComponentProps<typeof ConsoleLayout>, "error">;
  headerProps: Omit<ComponentProps<typeof ConsoleHeader>, "mobile">;
  inboxProps: ComponentProps<typeof NavbarInboxContent>;
  sharedProps: ComponentProps<typeof NavbarSharedContent>;
  notificationProps: ComponentProps<typeof NavbarNotificationsContent>;
  registerSubAgentMessageListener: RegisterSubAgentMessageListener;
  refreshPendingPermissions: () => Promise<void>;
  refreshPendingQuestions: (reason?: string) => Promise<void>;
  selectedDeviceId: string;
  selectedProjectId: string;
  activeDirectory: string;
};

const ConsoleContext = createContext<ConsoleContextValue | null>(null);

export function ConsoleProvider({ value, children }: { value: ConsoleContextValue; children: React.ReactNode }) {
  return <ConsoleContext.Provider value={value}>{children}</ConsoleContext.Provider>;
}

export function useConsoleContext() {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error("useConsoleContext must be used inside ConsoleProvider");
  return value;
}
