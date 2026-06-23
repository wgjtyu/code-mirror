import { ReactNode, RefObject, useEffect } from "react";
import { ActionIcon, Badge, Card, Group, Loader, Progress, ScrollArea, Stack, Text, Tooltip } from "@mantine/core";
import { IconPrinter } from "@tabler/icons-react";
import { MessageBundle } from "./api";

export function MessageList({
  canPrintMessage,
  loading,
  messages,
  hasOlderMessages = false,
  olderMessagesLoading = false,
  onLoadOlderMessages,
  onPrintMessage,
  refreshing = false,
  viewportRef,
  renderBlocks,
}: {
  canPrintMessage?: (message: MessageBundle) => boolean;
  loading: boolean;
  messages: MessageBundle[];
  hasOlderMessages?: boolean;
  olderMessagesLoading?: boolean;
  onLoadOlderMessages?: () => void;
  onPrintMessage?: (message: MessageBundle, contentHTML: string) => void;
  refreshing?: boolean;
  viewportRef: RefObject<HTMLDivElement | null>;
  renderBlocks: (message: MessageBundle) => ReactNode[];
}) {
  const safeMessages = Array.isArray(messages) ? messages : [];
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !onLoadOlderMessages) return;
    const handleScroll = () => {
      if (loading || olderMessagesLoading || !hasOlderMessages || safeMessages.length === 0) return;
      if (viewport.scrollTop <= 80) onLoadOlderMessages();
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", handleScroll);
  }, [hasOlderMessages, loading, olderMessagesLoading, onLoadOlderMessages, safeMessages.length, viewportRef]);

  return (
    <ScrollArea h={{ base: 420, lg: "58vh" }} offsetScrollbars viewportRef={viewportRef}>
      <Stack gap="sm" pr="xs">
        {refreshing && <Progress aria-label="Refreshing messages" animated color="blue" radius="xl" size="xs" striped value={100} />}
        {loading ? (
          <div className="empty-state">
            <Loader color="blue" size="sm" />
            <Text size="sm" c="dimmed">Loading messages...</Text>
          </div>
        ) : safeMessages.length === 0 && (
          <div className="empty-state">
            <strong>No messages in this view</strong>
            <span>Select a session to load its latest messages.</span>
          </div>
        )}
        {!loading && safeMessages.map((message) => {
          const blocks = renderBlocks(message);
          if (blocks.length === 0) return null;
          return (
            <Card key={message.info.id} className={`message-card role-${message.info.role || "message"}`} withBorder>
              <Group justify="space-between" align="center" mb="xs">
                <Badge className="message-role-badge" color={message.info.role === "assistant" ? "blue" : "cyan"} variant="light">{message.info.role || "message"}</Badge>
                {onPrintMessage && (!canPrintMessage || canPrintMessage(message)) && (
                  <Tooltip label="Print markdown" openDelay={400} withArrow>
                    <ActionIcon
                      aria-label="Print markdown"
                      className="message-print-button"
                      size="sm"
                      variant="subtle"
                      color="gray"
                      onClick={(event) => {
                        const card = event.currentTarget.closest(".message-card");
                        const content = Array.from(card?.querySelectorAll(".markdown-content:not(.reasoning-text)") || [])
                          .map((node) => node.innerHTML.trim())
                          .filter(Boolean)
                          .join("<hr />");
                        onPrintMessage(message, content);
                      }}
                    >
                      <IconPrinter size={15} stroke={1.8} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </Group>
              <Stack gap="xs">{blocks}</Stack>
            </Card>
          );
        })}
      </Stack>
    </ScrollArea>
  );
}
