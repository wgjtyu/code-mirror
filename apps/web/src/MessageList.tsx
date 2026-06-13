import { ReactNode, RefObject } from "react";
import { Badge, Card, ScrollArea, Stack } from "@mantine/core";
import { MessageBundle } from "./api";

export function MessageList({
  messages,
  viewportRef,
  renderBlocks,
}: {
  messages: MessageBundle[];
  viewportRef: RefObject<HTMLDivElement | null>;
  renderBlocks: (message: MessageBundle) => ReactNode[];
}) {
  return (
    <ScrollArea h={{ base: 420, lg: "58vh" }} offsetScrollbars viewportRef={viewportRef}>
      <Stack gap="sm" pr="xs">
        {messages.length === 0 && (
          <div className="empty-state">
            <strong>No messages in this view</strong>
            <span>Select a session to load its latest messages.</span>
          </div>
        )}
        {messages.map((message) => {
          const blocks = renderBlocks(message);
          if (blocks.length === 0) return null;
          return (
            <Card key={message.info.id} className="message-card" withBorder>
              <Badge color={message.info.role === "assistant" ? "blue" : "cyan"} variant="light" mb="xs">{message.info.role || "message"}</Badge>
              <Stack gap="xs">{blocks}</Stack>
            </Card>
          );
        })}
      </Stack>
    </ScrollArea>
  );
}
