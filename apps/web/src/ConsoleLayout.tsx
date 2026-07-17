import { ComponentProps, ReactNode } from "react";
import { Alert, AppShell, Box, Container } from "@mantine/core";
import { useLocation } from "react-router";
import { ChatPanel } from "./ChatPanel";
import { DevicePanel } from "./DevicePanel";
import { MobileDeviceList, MobilePane } from "./MobileDeviceList";
import { ProjectPanel } from "./ProjectPanel";
import { SessionList } from "./SessionList";
import { isStandaloneRoute } from "./standaloneRoutes";

export type ConsoleLayoutProps = {
  chatPanelProps: ComponentProps<typeof ChatPanel>;
  desktopProjectPanelProps: ComponentProps<typeof ProjectPanel>;
  devicePanelProps: ComponentProps<typeof DevicePanel>;
  error: string;
  isMobileConsole: boolean;
  mobileDeviceListProps: ComponentProps<typeof MobileDeviceList>;
  mobilePane?: MobilePane;
  mobileProjectPanelProps: ComponentProps<typeof ProjectPanel>;
  sessionListProps: ComponentProps<typeof SessionList>;
  children?: ReactNode;
};

export function ConsoleLayout({
  chatPanelProps,
  desktopProjectPanelProps,
  devicePanelProps,
  error,
  isMobileConsole,
  mobileDeviceListProps,
  mobilePane,
  mobileProjectPanelProps,
  sessionListProps,
  children,
}: ConsoleLayoutProps) {
  const location = useLocation();
  const isStandalone = isStandaloneRoute(location.pathname);

  if (isStandalone) {
    return <>{children}</>;
  }

  return (
    <AppShell.Main className="app-main">
      <Container fluid px={{ base: "md", sm: "xl" }} py={{ base: "md", sm: "xl" }}>
        {error && <Alert color="red" title="Request failed" mb="md">{error}</Alert>}

        {isMobileConsole ? (
          <Box className="mobile-console-pane">
            {children}
          </Box>
        ) : (
          <Box className="console-grid">
            <Box className="left-sidebar">
              <DevicePanel {...devicePanelProps} />
              <ProjectPanel {...desktopProjectPanelProps} />
            </Box>
            <SessionList {...sessionListProps} />
            <ChatPanel {...chatPanelProps} />
          </Box>
        )}
      </Container>
    </AppShell.Main>
  );
}
