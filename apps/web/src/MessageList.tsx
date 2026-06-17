import { ReactNode, RefObject, useEffect } from "react";
import { Badge, Card, Loader, ScrollArea, Stack, Text } from "@mantine/core";
import { MessageBundle } from "./api";

export function MessageList({
  loading,
  messages,
  hasOlderMessages = false,
  olderMessagesLoading = false,
  onLoadOlderMessages,
  viewportRef,
  renderBlocks,
}: {
  loading: boolean;
  messages: MessageBundle[];
  hasOlderMessages?: boolean;
  olderMessagesLoading?: boolean;
  onLoadOlderMessages?: () => void;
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
                <Badge className="message-role-badge" color={message.info.role === "assistant" ? "blue" : "cyan"} variant="light" mb="xs">{message.info.role || "message"}</Badge>
              <Stack gap="xs">{blocks}</Stack>
            </Card>
          );
        })}
      </Stack>
    </ScrollArea>
  );
}
