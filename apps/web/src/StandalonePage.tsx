import { useLocation, useNavigate } from "react-router";
import { ActionIcon, AppShell, Box, Group, ScrollArea, Title } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { parentRoute, parseRoute, routeToPath } from "./routes";
import { useConsoleContext } from "./ConsoleContext";

export function StandalonePage({ title, children }: { title: string; children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { isMobileConsole } = useConsoleContext();

  const handleBack = () => {
    const route = parseRoute(location.pathname);
    if (route && route.name !== "devices" && route.name !== "admin") {
      if (route.name === "inbox" || route.name === "shares" || route.name === "notifications") {
        const returnTo = (location.state as { returnTo?: string } | null)?.returnTo;
        if (typeof returnTo === "string" && returnTo.startsWith("/") && !returnTo.startsWith("//") && parseRoute(returnTo)) {
          navigate(returnTo);
        } else {
          navigate("/");
        }
      } else {
        navigate(routeToPath(parentRoute(route as any)));
      }
    } else if (location.pathname.match(/^\/sessions\/[^/]+\/(todos|tools|subagents)/)) {
      navigate("/");
    } else {
      navigate(-1);
    }
  };

  return (
    <AppShell.Main component="main" className="app-main standalone-page-main">
      {!isMobileConsole && (
        <div className="standalone-page-nav" role="navigation" aria-label="Page navigation">
          <Group gap="sm" align="center" wrap="nowrap">
            <ActionIcon
              aria-label="Back"
              className="standalone-page-back-button"
              color="blue"
              variant="light"
              onClick={handleBack}
            >
              <IconArrowLeft size={20} stroke={2.3} />
            </ActionIcon>
            <Title order={1} className="standalone-page-title">{title}</Title>
          </Group>
        </div>
      )}
      <ScrollArea className="standalone-page-scroll" type="auto" offsetScrollbars>
        <Box className="standalone-page-content">
          {children}
        </Box>
      </ScrollArea>
    </AppShell.Main>
  );
}
