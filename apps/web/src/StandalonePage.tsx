import { useLocation, useNavigate } from "react-router";
import { ActionIcon, AppShell, Box, Group, ScrollArea, Title } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { parentRoute, parseRoute, routeToPath } from "./routes";

export function StandalonePage({ title, children }: { title: string; children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();

  const handleBack = () => {
    const route = parseRoute(location.pathname);
    if (route && route.name !== "devices" && route.name !== "inbox" && route.name !== "shares" && route.name !== "notifications" && route.name !== "admin") {
      navigate(routeToPath(parentRoute(route as any)));
    } else if (route && (route.name === "inbox" || route.name === "shares" || route.name === "notifications")) {
      navigate("/");
    } else if (location.pathname.match(/^\/sessions\/[^/]+\/(todos|tools|subagents)/)) {
      navigate("/");
    } else if (location.pathname.match(/^\/devices\/[^/]+\/projects\/[^/]+\/sessions\/[^/]+\/(todos|tools|subagents)/)) {
      const match = location.pathname.match(/^\/devices\/([^/]+)\/projects\/([^/]+)\/sessions\/([^/]+)/);
      if (match) {
        navigate(routeToPath({ name: "chat", deviceId: decodeURIComponent(match[1]), projectId: decodeURIComponent(match[2]), sessionId: decodeURIComponent(match[3]) }));
      } else {
        navigate(-1);
      }
    } else {
      navigate(-1);
    }
  };

  return (
    <AppShell.Main component="main" className="app-main standalone-page-main">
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
      <ScrollArea className="standalone-page-scroll" type="auto" offsetScrollbars>
        <Box className="standalone-page-content">
          {children}
        </Box>
      </ScrollArea>
    </AppShell.Main>
  );
}
