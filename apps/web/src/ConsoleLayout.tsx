import { ComponentProps } from "react";
import { Alert, AppShell, Box, Container } from "@mantine/core";
import { ChatPanel } from "./ChatPanel";
import { DevicePanel } from "./DevicePanel";
import { MobileDeviceList, MobilePane } from "./MobileDeviceList";
import { ProjectPanel } from "./ProjectPanel";
import { SessionList } from "./SessionList";

export type ConsoleLayoutProps = {
  chatPanelProps: ComponentProps<typeof ChatPanel>;
  desktopProjectPanelProps: ComponentProps<typeof ProjectPanel>;
  devicePanelProps: ComponentProps<typeof DevicePanel>;
  error: string;
  isMobileConsole: boolean;
  mobileDeviceListProps: ComponentProps<typeof MobileDeviceList>;
  mobilePane: MobilePane;
  mobileProjectPanelProps: ComponentProps<typeof ProjectPanel>;
  sessionListProps: ComponentProps<typeof SessionList>;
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
}: ConsoleLayoutProps) {
  return (
    <AppShell.Main className="app-main">
      <Container fluid px={{ base: "md", sm: "xl" }} py={{ base: "md", sm: "xl" }}>
        {error && <Alert color="red" title="Request failed" mb="md">{error}</Alert>}

        {isMobileConsole ? (
          <Box className="mobile-console-pane">
            {mobilePane === "devices" && <MobileDeviceList {...mobileDeviceListProps} />}
            {mobilePane === "projects" && <ProjectPanel {...mobileProjectPanelProps} />}
            {mobilePane === "sessions" && <SessionList {...sessionListProps} />}
            {mobilePane === "messages" && <ChatPanel {...chatPanelProps} />}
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
