import { createContext, useContext } from "react";
import { ComponentProps } from "react";
import { ConsoleHeader } from "./ConsoleHeader";
import { ConsoleLayout } from "./ConsoleLayout";
import { NavbarInboxContent } from "./NavbarInbox";
import { NavbarSharedContent } from "./NavbarShared";
import { NavbarNotificationsContent } from "./NavbarNotifications";
import type { RegisterSubAgentMessageListener } from "./useSubAgentMessages";
import type { InboxPresentationDecision } from "./useInboxPresentation";
import type { Device, ProjectResource, SessionResource } from "./api";

export type ConsoleContextValue = {
  isMobileConsole: boolean;
  consoleLayoutProps: ComponentProps<typeof ConsoleLayout>;
  headerProps: Omit<ComponentProps<typeof ConsoleHeader>, "mobile">;
  inboxProps: ComponentProps<typeof NavbarInboxContent>;
  sharedProps: ComponentProps<typeof NavbarSharedContent>;
  notificationProps: ComponentProps<typeof NavbarNotificationsContent>;
  registerSubAgentMessageListener: RegisterSubAgentMessageListener;
  refreshPendingPermissions: (options?: import("./usePendingInteractions").RefreshPendingPermissionsOptions) => Promise<boolean>;
  refreshPendingQuestions: (reason?: string, options?: { deviceId?: string; projectPath?: string; signal?: AbortSignal }) => Promise<boolean>;
  refreshPiApprovals: (options?: { deviceId?: string; sessionId?: string; signal?: AbortSignal }) => Promise<boolean>;
  selectedDeviceId: string;
  selectedProjectId: string;
  activeDirectory: string;
  inboxPresentation: InboxPresentationDecision & { hydrated: boolean; later: (key: string) => void };
  devices: readonly Device[];
  projectResources: readonly ProjectResource[];
  sessionResources: readonly SessionResource[];
  accessResourcesReady: boolean;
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
