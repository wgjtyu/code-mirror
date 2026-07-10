import type { ReactNode } from "react";
import { ActionIcon, Box, Drawer, Group, ScrollArea, Stack, Text } from "@mantine/core";
import { IconX } from "@tabler/icons-react";

export type MobileBottomSheetProps = {
  opened: boolean;
  onClose: () => void;
  title: string;
  subtitle?: ReactNode;
  headerExtra?: ReactNode;
  children: ReactNode;
};

export function MobileBottomSheet({
  opened,
  onClose,
  title,
  subtitle,
  headerExtra,
  children,
}: MobileBottomSheetProps) {
  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      position="bottom"
      size="82dvh"
      withinPortal
      withOverlay
      overlayProps={{ backgroundOpacity: 0.45, blur: 2 }}
      withCloseButton={false}
      closeOnEscape
      closeOnClickOutside
      lockScroll
      trapFocus
      returnFocus
      transitionProps={{ duration: 180 }}
      radius={20}
      offset={0}
      keepMounted={false}
      classNames={{ content: "mobile-bottom-sheet-content", body: "mobile-bottom-sheet-body", header: "mobile-bottom-sheet-mantine-header", title: "mobile-bottom-sheet-mantine-title" }}
      title={<span className="mobile-bottom-sheet-mantine-title-text">{title}</span>}
    >
      <Stack gap={0} className="mobile-bottom-sheet-shell" aria-label={title}>
        <Group justify="space-between" align="center" gap="sm" className="mobile-bottom-sheet-header" wrap="nowrap">
          <Box className="mobile-bottom-sheet-heading" miw={0}>
            <Text fw={900} size="md" lh={1.15} className="mobile-bottom-sheet-title">{title}</Text>
            {subtitle && <Text size="xs" c="dimmed" mt={2}>{subtitle}</Text>}
          </Box>
          <Group gap="xs" wrap="nowrap" className="mobile-bottom-sheet-header-actions">
            {headerExtra}
            <ActionIcon aria-label={`Close ${title}`} className="mobile-bottom-sheet-close" variant="light" color="blue" size="lg" onClick={onClose}>
              <IconX size={20} stroke={2.2} />
            </ActionIcon>
          </Group>
        </Group>
        <ScrollArea.Autosize type="auto" offsetScrollbars scrollbarSize={6} className="mobile-bottom-sheet-scroll">
          <Box className="mobile-bottom-sheet-body-inner">{children}</Box>
        </ScrollArea.Autosize>
      </Stack>
    </Drawer>
  );
}
