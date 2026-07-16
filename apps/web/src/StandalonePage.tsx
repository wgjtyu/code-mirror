import { useNavigate } from "react-router";
import { ActionIcon, AppShell, Box, Group, ScrollArea, Title } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import type { ReactNode } from "react";

export function StandalonePage({ title, children }: { title: string; children: ReactNode }) {
  const navigate = useNavigate();

  const handleBack = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate("/");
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
