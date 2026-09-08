import type { ReactNode, RefObject } from "react";
import { useCallback, useEffect, useState } from "react";
import { ActionIcon, Badge, Card, Group, Loader, ScrollArea, Stack, Text, Tooltip } from "@mantine/core";
import { IconArrowDown, IconCheck, IconCopy, IconPrinter } from "@tabler/icons-react";
import type { MessageBundle } from "./api";
import { canonicalPartOrder } from "./messageReducers";
import { messageTimeValue, printableMessageMarkdown } from "./messageUtils";

const SCROLL_TO_BOTTOM_THRESHOLD = 160;

export function MessageList({
  canPrintMessage,
  loading,
  messages,
    historyNotice,
  hasOlderMessages = false,
  autoLoadOlderDisabled = false,
  olderMessagesLoading = false,
  onLoadOlderMessages,
  onPrintMessage,
  onScrollToBottom,
  onViewportScroll,
  viewportRef,
  renderBlocks,
}: MessageListProps) {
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
      <ScrollArea className="message-scroll-area" offsetScrollbars viewportRef={viewportRef}>
            {historyNotice && !loading && safeMessages.length > 0 && <Text size="xs" c="dimmed" mb="sm">{historyNotice}</Text>}
        <MessageFeed
          canPrintMessage={canPrintMessage}
          loading={loading}
          messages={safeMessages}
          onPrintMessage={onPrintMessage}
          renderBlocks={renderBlocks}
        />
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

export type MessageListProps = {
  canPrintMessage?: (message: MessageBundle) => boolean;
  loading: boolean;
  messages: MessageBundle[];
    historyNotice?: string;
  hasOlderMessages?: boolean;
  autoLoadOlderDisabled?: boolean;
  olderMessagesLoading?: boolean;
  onLoadOlderMessages?: () => void;
  onPrintMessage?: (message: MessageBundle, contentHTML: string) => void;
  onScrollToBottom?: () => void;
  onViewportScroll?: () => void;
  viewportRef: RefObject<HTMLDivElement | null>;
  renderBlocks: (message: MessageBundle) => ReactNode[];
};

export function MessageFeed({
  canPrintMessage,
  className,
  emptyDescription,
  emptyTitle,
  loading,
  loadingLabel,
  messages,
  onPrintMessage,
  renderBlocks,
}: MessageFeedProps) {
  const safeMessages = canonicalMessageParts(messages);
  const messageGroups = groupMessages(safeMessages);
  const [copiedMessageId, setCopiedMessageId] = useState("");
  const resolvedEmptyTitle = emptyTitle ?? "No messages in this view";
  const resolvedEmptyDescription = emptyDescription ?? "Select a session to load its latest messages.";
  const resolvedLoadingLabel = loadingLabel ?? "Loading messages...";
  const stackClassName = className ? `message-feed ${className}` : "message-feed";

  return (
    <Stack gap="sm" className={stackClassName} pr="xs">
      {loading ? (
        <div className="empty-state">
          <Loader color="blue" size="sm" />
          <Text size="sm" c="dimmed">{resolvedLoadingLabel}</Text>
        </div>
      ) : safeMessages.length === 0 && (
        <div className="empty-state">
          <strong>{resolvedEmptyTitle}</strong>
          <span>{resolvedEmptyDescription}</span>
        </div>
      )}
      {!loading && messageGroups.map((group) => {
        const lastMessage = group.messages[group.messages.length - 1];
        const renderedMessages = group.messages.map((message) => ({ message, blocks: renderBlocks(message) })).filter((item) => item.blocks.length > 0);
        if (!lastMessage || renderedMessages.length === 0) return null;
        const timestamp = formatMessageTimestamp(lastMessage.info.time);
        const markdown = printableMessageMarkdown(lastMessage);
        const canPrint = Boolean(onPrintMessage && (!canPrintMessage || canPrintMessage(lastMessage)));
        return (
          <Card key={group.id} className={`message-card role-${group.role || "message"}`} data-message-id={lastMessage.info.id} withBorder>
            <Group justify="space-between" align="center" mb="xs">
              <Badge className="message-role-badge" color={group.role === "assistant" ? "blue" : "cyan"} variant="light">{group.role || "message"}</Badge>
              {timestamp && <Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>{timestamp}</Text>}
            </Group>
            <Stack gap="xs">
              {renderedMessages.map(({ message, blocks }) => (
                <Stack key={message.info.id} data-message-id={message.info.id} data-group-message-id={message.info.id} gap="xs">
                  {blocks}
                </Stack>
              ))}
            </Stack>
            {(markdown || canPrint) && (
              <Group justify="flex-end" gap="xs" mt="xs">
                {markdown && (
                  <Tooltip label={copiedMessageId === lastMessage.info.id ? "Copied" : "Copy markdown"} openDelay={400} withArrow>
                    <ActionIcon
                      aria-label="Copy markdown"
                      className="message-copy-button"
                      size="sm"
                      variant="subtle"
                      color={copiedMessageId === lastMessage.info.id ? "green" : "gray"}
                      onClick={() => void copyMarkdown(lastMessage.info.id, markdown, setCopiedMessageId)}
                    >
                      {copiedMessageId === lastMessage.info.id ? <IconCheck size={15} stroke={1.9} /> : <IconCopy size={15} stroke={1.8} />}
                    </ActionIcon>
                  </Tooltip>
                )}
                {canPrint && (
                  <Tooltip label="Print markdown" openDelay={400} withArrow>
                    <ActionIcon
                      aria-label="Print markdown"
                      className="message-print-button"
                      size="sm"
                      variant="subtle"
                      color="gray"
                      onClick={(event) => {
                        const lastMessageElement = event.currentTarget.closest(".message-card")?.querySelector(`[data-group-message-id="${cssEscape(lastMessage.info.id)}"]`);
                        const content = Array.from(lastMessageElement?.querySelectorAll(".markdown-content:not(.reasoning-text)") || [])
                          .map((node) => node.innerHTML.trim())
                          .filter(Boolean)
                          .join("<hr />");
                        onPrintMessage?.(lastMessage, content);
                      }}
                    >
                      <IconPrinter size={15} stroke={1.8} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </Group>
            )}
          </Card>
        );
      })}
    </Stack>
  );
}

export type MessageFeedProps = {
  canPrintMessage?: (message: MessageBundle) => boolean;
  className?: string;
  emptyDescription?: string;
  emptyTitle?: string;
  loading: boolean;
  loadingLabel?: string;
  messages: MessageBundle[];
  onPrintMessage?: (message: MessageBundle, contentHTML: string) => void;
  renderBlocks: (message: MessageBundle) => ReactNode[];
};

function canonicalMessageParts(messages: MessageBundle[]) {
  return Array.isArray(messages) ? messages.map((message) => ({ ...message, parts: canonicalPartOrder(message.parts) })) : [];
}

export function formatMessageTimestamp(value: unknown) {
  const time = messageTimeValue(value);
  if (!time) return "";
  const date = new Date(time);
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

type MessageGroup = {
  id: string;
  role?: string;
  messages: MessageBundle[];
};

export function groupMessages(messages: MessageBundle[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  for (const message of messages) {
    const parentID = message.info.parentID;
    const lastGroup = groups[groups.length - 1];
    if (message.info.role === "assistant" && parentID && lastGroup?.role === "assistant" && lastGroup.messages[0]?.info.parentID === parentID) {
      lastGroup.messages.push(message);
      continue;
    }
    groups.push({
      id: message.info.role === "assistant" && parentID ? assistantGroupId(parentID, message.info.id) : message.info.id,
      role: message.info.role,
      messages: [message],
    });
  }
  return groups;
}

function assistantGroupId(parentID: string, firstMessageID: string) {
  return `assistant:${parentID}:${firstMessageID}`;
}

function cssEscape(value: string) {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

async function copyMarkdown(messageId: string, markdown: string, setCopiedMessageId: (messageId: string) => void) {
  if (!navigator.clipboard?.writeText) return;
  try {
    await navigator.clipboard.writeText(markdown);
    setCopiedMessageId(messageId);
    window.setTimeout(() => setCopiedMessageId(""), 1200);
  } catch {
    // Clipboard access can be denied outside a user-activation context.
  }
}
