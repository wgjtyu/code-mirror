import { ReactNode, RefObject, useCallback, useEffect, useState } from "react";
import { ActionIcon, Badge, Card, Group, Loader, ScrollArea, Stack, Text, Tooltip } from "@mantine/core";
import { IconArrowDown, IconPrinter } from "@tabler/icons-react";
import { MessageBundle } from "./api";

const SCROLL_TO_BOTTOM_THRESHOLD = 160;

export function MessageList({
  canPrintMessage,
  loading,
  messages,
  hasOlderMessages = false,
  autoLoadOlderDisabled = false,
  olderMessagesLoading = false,
  onLoadOlderMessages,
  onPrintMessage,
  onScrollToBottom,
  onViewportScroll,
  viewportRef,
  renderBlocks,
}: {
  canPrintMessage?: (message: MessageBundle) => boolean;
  loading: boolean;
  messages: MessageBundle[];
  hasOlderMessages?: boolean;
  autoLoadOlderDisabled?: boolean;
  olderMessagesLoading?: boolean;
  onLoadOlderMessages?: () => void;
  onPrintMessage?: (message: MessageBundle, contentHTML: string) => void;
  onScrollToBottom?: () => void;
  onViewportScroll?: () => void;
  viewportRef: RefObject<HTMLDivElement | null>;
  renderBlocks: (message: MessageBundle) => ReactNode[];
}) {
  const safeMessages = Array.isArray(messages) ? messages : [];
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const updateScrollToBottomVisibility = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || safeMessages.length === 0) {
      setShowScrollToBottom(false);
      return;
    }
    const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    setShowScrollToBottom(distanceFromBottom > SCROLL_TO_BOTTOM_THRESHOLD);
  }, [safeMessages.length, viewportRef]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || (!onLoadOlderMessages && !onScrollToBottom && !onViewportScroll)) return;
    const handleScroll = () => {
      updateScrollToBottomVisibility();
      onViewportScroll?.();
      if (loading || autoLoadOlderDisabled || olderMessagesLoading || !hasOlderMessages || safeMessages.length === 0) return;
      if (viewport.scrollTop <= 80) onLoadOlderMessages?.();
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", handleScroll);
  }, [autoLoadOlderDisabled, hasOlderMessages, loading, olderMessagesLoading, onLoadOlderMessages, onScrollToBottom, onViewportScroll, safeMessages.length, updateScrollToBottomVisibility, viewportRef]);

  useEffect(() => {
    updateScrollToBottomVisibility();
  }, [loading, safeMessages.length, updateScrollToBottomVisibility]);

  return (
    <div className="message-list-shell">
      <ScrollArea className="message-scroll-area" h={{ base: 420, lg: "58vh" }} offsetScrollbars viewportRef={viewportRef}>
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
            const timestamp = formatMessageTimestamp(message.info.time);
            if (blocks.length === 0) return null;
            return (
              <Card key={message.info.id} className={`message-card role-${message.info.role || "message"}`} data-message-id={message.info.id} withBorder>
                <Group justify="space-between" align="center" mb="xs">
                  <Badge className="message-role-badge" color={message.info.role === "assistant" ? "blue" : "cyan"} variant="light">{message.info.role || "message"}</Badge>
                  <Group gap="xs" wrap="nowrap">
                    {timestamp && <Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>{timestamp}</Text>}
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
                </Group>
                <Stack gap="xs">{blocks}</Stack>
              </Card>
            );
          })}
        </Stack>
      </ScrollArea>
      {showScrollToBottom && onScrollToBottom && (
        <Tooltip label="Scroll to bottom" openDelay={300} withArrow>
          <ActionIcon
            aria-label="Scroll to bottom"
            className="message-scroll-bottom-button"
            color="blue"
            radius="xl"
            size="lg"
            variant="filled"
            onClick={() => {
              onScrollToBottom();
              setShowScrollToBottom(false);
            }}
          >
            <IconArrowDown size={18} stroke={2.2} />
          </ActionIcon>
        </Tooltip>
      )}
    </div>
  );
}

export function formatMessageTimestamp(value?: number) {
  if (!value || !Number.isFinite(value)) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const year = String(date.getFullYear()).slice(-2);
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

function pad2(value: number) {
  return String(value).padStart(2, "0");
}
