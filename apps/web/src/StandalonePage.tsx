import { useLocation, useNavigate } from "react-router";
import { ActionIcon, AppShell, Box, Group, ScrollArea, Title } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { parentRoute, parseRoute, routeToPath, isTrustedReturnTo } from "./routes";
import { useConsoleContext } from "./ConsoleContext";

export function StandalonePage({ title, children, onBack, backDisabled = false, fill = false }: { title: string; children: ReactNode; onBack?: () => void; backDisabled?: boolean; fill?: boolean }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { isMobileConsole } = useConsoleContext();

  const handleBack = () => {
    if (backDisabled) return;
    if (onBack) {
      onBack();
      return;
    }
    const route = parseRoute(location.pathname);
    if (route && route.name !== "devices" && route.name !== "admin") {
      if (route.name === "inbox" || route.name === "inboxInteraction" || route.name === "shares" || route.name === "notifications") {
        const returnTo = (location.state as { returnTo?: unknown } | null)?.returnTo;
        if (isTrustedReturnTo(returnTo)) {
          navigate(returnTo);
        } else {
          navigate("/");
        }
      } else {
        navigate(routeToPath(parentRoute(route as any)));
      }
    } else if (location.pathname.match(/^\/sessions\/[^/]+\/(todos|tools|thinking|subagents)/)) {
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
              disabled={backDisabled}
            >
              <IconArrowLeft size={20} stroke={2.3} />
            </ActionIcon>
            <Title order={1} className="standalone-page-title">{title}</Title>
          </Group>
        </div>
      )}
      {fill ? (
        <Box className="standalone-page-content standalone-page-content--fill">
          {children}
        </Box>
      ) : (
        <ScrollArea className="standalone-page-scroll" type="auto" offsetScrollbars>
          <Box className="standalone-page-content">
            {children}
          </Box>
        </ScrollArea>
      )}
    </AppShell.Main>
  );
}
