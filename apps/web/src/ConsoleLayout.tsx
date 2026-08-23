import { ComponentProps, ReactNode } from "react";
import { AppShell, Box, Container } from "@mantine/core";
import { useLocation } from "react-router";
import { ChatPanel } from "./ChatPanel";
import { MobileDeviceList } from "./MobileDeviceList";
import { ProjectPanel } from "./ProjectPanel";
import { SessionList } from "./SessionList";
import { RecentDeviceSessionsPanel } from "./RecentDeviceSessionsPanel";
import { AppRoute, parseRoute } from "./routes";
import { isStandaloneRoute } from "./standaloneRoutes";

export type ConsoleLayoutProps = {
  chatPanelProps: ComponentProps<typeof ChatPanel>;
  desktopProjectPanelProps: ComponentProps<typeof ProjectPanel>;
  isMobileConsole: boolean;
  mobileDeviceListProps: ComponentProps<typeof MobileDeviceList>;
  mobileProjectPanelProps: ComponentProps<typeof ProjectPanel>;
  sessionListProps: ComponentProps<typeof SessionList>;
  desktopSessionTitle: string;
  children?: ReactNode;
  recentDeviceSessionsProps: ComponentProps<typeof RecentDeviceSessionsPanel>;
};

export function ConsoleLayout({
  chatPanelProps,
  desktopProjectPanelProps,
  isMobileConsole,
  mobileDeviceListProps,
  sessionListProps,
  desktopSessionTitle,
  children,
  recentDeviceSessionsProps,
}: ConsoleLayoutProps) {
  const location = useLocation();
  const isStandalone = isStandaloneRoute(location.pathname);
  const desktopPane = desktopWorkspacePane(parseRoute(location.pathname));

  if (isStandalone) {
    return <>{children}</>;
  }

  return (
    <AppShell.Main className="app-main">
      <Container fluid px={{ base: "md", sm: "xl" }} py={{ base: "md", sm: "xl" }}>
        {isMobileConsole ? (
          <Box className="mobile-console-pane">
            {desktopPane === "devices" ? (
              <>
                {children}
                <RecentDeviceSessionsPanel {...recentDeviceSessionsProps} allDevices />
              </>
            ) : children}
          </Box>
        ) : (
          <Box className="console-grid">
            <Box component="nav" aria-label="Workspace navigation" className="workspace-navigator">
              {desktopPane === "devices" && <MobileDeviceList {...mobileDeviceListProps} showShareAction title="Device" />}
              {(desktopPane === "projects" || desktopPane === "recent") && <ProjectPanel {...desktopProjectPanelProps} />}
              {desktopPane === "sessions" && <SessionList {...sessionListProps} title={desktopSessionTitle} />}
            </Box>
            {desktopPane === "recent" || desktopPane === "projects" || desktopPane === "devices" ? <RecentDeviceSessionsPanel {...recentDeviceSessionsProps} allDevices={desktopPane === "devices"} /> : <ChatPanel {...chatPanelProps} />}
          </Box>
        )}
      </Container>
    </AppShell.Main>
  );
}

export function desktopWorkspacePane(route: AppRoute | null): "devices" | "projects" | "sessions" | "recent" {
  if (route?.name === "recentSessions") return "recent";
  if (route?.name === "projects") return "projects";
  if (route?.name === "sessions" || route?.name === "chat") return "sessions";
  return "devices";
}
