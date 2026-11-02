import type { ReactNode, RefObject } from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionIcon, Badge, Card, Group, Loader, ScrollArea, Stack, Text, Tooltip } from "@mantine/core";
import { IconArrowDown, IconCheck, IconCopy, IconGitFork, IconPrinter } from "@tabler/icons-react";
import type { MessageBundle } from "./api";
import { canonicalPartOrder } from "./messageReducers";
import { messageTimeValue, printableMessageMarkdown } from "./messageUtils";

/** One rendered block plus the message it belongs to; batches spanning several
 * messages of a group attach to their first contributing message. */
export type MessageBlockSegment = { messageId: string; node: ReactNode };

const SCROLL_TO_BOTTOM_THRESHOLD = 160;

function MessageListBase({
  canPrintMessage,
  branchPending = false,
  loading,
  messages,
    historyNotice,
  hasOlderMessages = false,
  autoLoadOlderDisabled = false,
  olderMessagesLoading = false,
  onForkMessage,
  onLoadOlderMessages,
  onPrintMessage,
  onScrollToBottom,
  onViewportScroll,
  viewportRef,
  renderBlocks,
  renderContextKey = "",
}: MessageListProps) {
  const safeMessages = Array.isArray(messages) ? messages : [];
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // Scroll handlers only run after a commit, so they read the newest callbacks
  // from a ref. Keeping their identity out of the effect below avoids tearing
  // down and re-adding the listener whenever the parent re-renders.
  const scrollCallbacksRef = useRef({ onLoadOlderMessages, onViewportScroll });
  scrollCallbacksRef.current = { onLoadOlderMessages, onViewportScroll };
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
    if (!viewport) return;
    const handleScroll = () => {
      updateScrollToBottomVisibility();
      scrollCallbacksRef.current.onViewportScroll?.();
      if (loading || autoLoadOlderDisabled || olderMessagesLoading || !hasOlderMessages || safeMessages.length === 0) return;
      if (viewport.scrollTop <= 80) scrollCallbacksRef.current.onLoadOlderMessages?.();
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", handleScroll);
  }, [autoLoadOlderDisabled, hasOlderMessages, loading, olderMessagesLoading, safeMessages.length, updateScrollToBottomVisibility, viewportRef]);

  useEffect(() => {
    updateScrollToBottomVisibility();
  }, [loading, safeMessages.length, updateScrollToBottomVisibility]);

  return (
    <div className="message-list-shell">
      <ScrollArea className="message-scroll-area" offsetScrollbars viewportRef={viewportRef}>
            {historyNotice && !loading && safeMessages.length > 0 && <Text size="xs" c="dimmed" mb="sm">{historyNotice}</Text>}
        <MessageFeed
          canPrintMessage={canPrintMessage}
          branchPending={branchPending}
          loading={loading}
          messages={safeMessages}
          onForkMessage={onForkMessage}
          onPrintMessage={onPrintMessage}
          renderBlocks={renderBlocks}
          renderContextKey={renderContextKey}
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
  branchPending?: boolean;
  loading: boolean;
  messages: MessageBundle[];
    historyNotice?: string;
  hasOlderMessages?: boolean;
  autoLoadOlderDisabled?: boolean;
  olderMessagesLoading?: boolean;
  onForkMessage?: (messageId: string) => void;
  onLoadOlderMessages?: () => void;
  onPrintMessage?: (message: MessageBundle, contentHTML: string) => void;
  onScrollToBottom?: () => void;
  onViewportScroll?: () => void;
  viewportRef: RefObject<HTMLDivElement | null>;
  renderBlocks: (messages: MessageBundle[]) => MessageBlockSegment[];
  /**
   * Identifies everything the bound `renderBlocks` closure depends on besides
   * the message itself (device, project, workspace, session). Cards reuse their
   * previous render while this key and their own messages stay equal.
   */
  renderContextKey?: string;
};

/**
 * The shell only re-renders for message data changes. Event callbacks and the
 * bound block renderer may change identity: cards call the newest renderer
 * whenever their own message or render context key changes.
 */
export const MessageList = memo(MessageListBase, (previous, next) => (
  previous.branchPending === next.branchPending
  && previous.loading === next.loading
  && previous.messages === next.messages
  && previous.historyNotice === next.historyNotice
  && previous.hasOlderMessages === next.hasOlderMessages
  && previous.autoLoadOlderDisabled === next.autoLoadOlderDisabled
  && previous.olderMessagesLoading === next.olderMessagesLoading
  && previous.viewportRef === next.viewportRef
  && previous.renderContextKey === next.renderContextKey
  && previous.canPrintMessage === next.canPrintMessage
  && previous.onForkMessage === next.onForkMessage
  && previous.onPrintMessage === next.onPrintMessage
));

export function MessageFeed({
  canPrintMessage,
  className,
  emptyDescription,
  emptyTitle,
  branchPending = false,
  loading,
  loadingLabel,
  messages,
  onForkMessage,
  onPrintMessage,
  renderBlocks,
  renderContextKey = "",
}: MessageFeedProps) {
  const safeMessages = useMemo(() => canonicalMessageParts(messages), [messages]);
  const messageGroups = useStableMessageGroups(safeMessages);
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
      {!loading && messageGroups.map((group) => (
        <MessageGroupCard
          key={group.id}
          canPrintMessage={canPrintMessage}
          branchPending={branchPending}
          group={group}
          onForkMessage={onForkMessage}
          onPrintMessage={onPrintMessage}
          renderBlocks={renderBlocks}
          renderContextKey={renderContextKey}
        />
      ))}
    </Stack>
  );
}

export type MessageFeedProps = {
  canPrintMessage?: (message: MessageBundle) => boolean;
  className?: string;
  emptyDescription?: string;
  emptyTitle?: string;
  branchPending?: boolean;
  loading: boolean;
  loadingLabel?: string;
  messages: MessageBundle[];
  onForkMessage?: (messageId: string) => void;
  onPrintMessage?: (message: MessageBundle, contentHTML: string) => void;
  renderBlocks: (messages: MessageBundle[]) => MessageBlockSegment[];
  renderContextKey?: string;
};

type MessageGroupCardProps = {
  canPrintMessage?: (message: MessageBundle) => boolean;
  branchPending?: boolean;
  group: MessageGroup;
  onForkMessage?: (messageId: string) => void;
  onPrintMessage?: (message: MessageBundle, contentHTML: string) => void;
  renderBlocks: (messages: MessageBundle[]) => MessageBlockSegment[];
  renderContextKey: string;
};

function MessageGroupCardBase({
  canPrintMessage,
  branchPending = false,
  group,
  onForkMessage,
  onPrintMessage,
  renderBlocks,
}: MessageGroupCardProps) {
  const [copied, setCopied] = useState(false);
  const lastMessage = group.messages[group.messages.length - 1];
  // Merge consecutive segments of one message into a single wrapper so the
  // per-message DOM shape (and the print button's lookup) stays unchanged.
  const rows: Array<{ messageId: string; nodes: ReactNode[] }> = [];
  for (const segment of renderBlocks(group.messages)) {
    if (!segment || !segment.node) continue;
    const lastRow = rows[rows.length - 1];
    if (lastRow && lastRow.messageId === segment.messageId) lastRow.nodes.push(segment.node);
    else rows.push({ messageId: segment.messageId, nodes: [segment.node] });
  }
  if (!lastMessage || rows.length === 0) return null;
  const timestamp = formatMessageTimestamp(lastMessage.info.time);
  const markdown = printableMessageMarkdown(lastMessage);
  const canPrint = Boolean(onPrintMessage && (!canPrintMessage || canPrintMessage(lastMessage)));
  // 只有用户消息可以作为 fork 起点；消息 id 就是公开聊天 id。
  const canFork = group.role === "user" && Boolean(onForkMessage) && Boolean(lastMessage.info.id);
  return (
    <Card className={`message-card role-${group.role || "message"}`} data-message-id={lastMessage.info.id} withBorder>
      <Group justify="space-between" align="center" mb="xs">
        <Badge className="message-role-badge" color={group.role === "user" ? "cyan" : "blue"} variant="light">{group.role || "message"}</Badge>
        {timestamp && <Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>{timestamp}</Text>}
      </Group>
      <Stack gap="xs">
        {rows.map((row) => (
          <Stack key={row.messageId} data-message-id={row.messageId} data-group-message-id={row.messageId} gap="xs">
            {row.nodes}
          </Stack>
        ))}
      </Stack>
      {(markdown || canPrint || canFork) && (
        <Group justify="flex-end" gap="xs" mt="xs">
          {canFork && (
            <Tooltip label={branchPending ? "Branching session…" : "Fork from this message"} openDelay={400} withArrow>
              <ActionIcon
                aria-label="Fork session from this message"
                className="message-fork-button"
                disabled={branchPending}
                size="sm"
                variant="subtle"
                color="gray"
                onClick={() => onForkMessage?.(lastMessage.info.id)}
              >
                <IconGitFork size={15} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
          )}
          {markdown && (
            <Tooltip label={copied ? "Copied" : "Copy markdown"} openDelay={400} withArrow>
              <ActionIcon
                aria-label="Copy markdown"
                className="message-copy-button"
                size="sm"
                variant="subtle"
                color={copied ? "green" : "gray"}
                onClick={() => void copyMarkdown(markdown, setCopied)}
              >
                {copied ? <IconCheck size={15} stroke={1.9} /> : <IconCopy size={15} stroke={1.8} />}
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
}

/**
 * A group re-renders only when its own messages or the render context change.
 * `renderBlocks` is deliberately excluded: it closes over the render context,
 * so it is paired with `renderContextKey`, and a skipped render never observes
 * the new closure.
 */
const MessageGroupCard = memo(MessageGroupCardBase, (previous, next) => (
  previous.group === next.group
  && previous.renderContextKey === next.renderContextKey
  && previous.canPrintMessage === next.canPrintMessage
  && previous.onForkMessage === next.onForkMessage
  && previous.onPrintMessage === next.onPrintMessage
));

function canonicalMessageParts(messages: MessageBundle[]) {
  if (!Array.isArray(messages)) return [];
  let changed = false;
  const canonical = messages.map((message) => {
    const parts = canonicalPartOrder(message.parts);
    if (parts === message.parts) return message;
    changed = true;
    return { ...message, parts };
  });
  return changed ? canonical : messages;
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

export type MessageGroup = {
  id: string;
  role?: string;
  messages: MessageBundle[];
};

export function groupMessages(messages: MessageBundle[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  for (const message of messages) {
    const parentID = message.info.parentID;
    const lastGroup = groups[groups.length - 1];
    // parentID can be undefined for every assistant message: pi compaction drops
    // the user message that started the turn. Keep merging those messages into
    // one group, otherwise each renders alone and adjacent tools stop batching.
    if (message.info.role === "assistant" && lastGroup?.role === "assistant" && lastGroup.messages[0]?.info.parentID === parentID) {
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

/**
 * Reuses previous groups whose identity and message references are unchanged,
 * so one streaming message update only re-renders the affected group.
 */
export function stabilizeMessageGroups(previous: MessageGroup[], next: MessageGroup[]): MessageGroup[] {
  if (previous.length !== next.length) return next;
  let reusedAll = true;
  const stable = next.map((group, index) => {
    const candidate = previous[index];
    if (candidate && candidate.id === group.id && sameMessageReferences(candidate.messages, group.messages)) {
      return candidate;
    }
    reusedAll = false;
    return group;
  });
  return reusedAll ? previous : stable;
}

function sameMessageReferences(left: MessageBundle[], right: MessageBundle[]) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function useStableMessageGroups(messages: MessageBundle[]) {
  const previousGroupsRef = useRef<MessageGroup[]>([]);
  return useMemo(() => {
    const stable = stabilizeMessageGroups(previousGroupsRef.current, groupMessages(messages));
    previousGroupsRef.current = stable;
    return stable;
  }, [messages]);
}

function assistantGroupId(parentID: string, firstMessageID: string) {
  return `assistant:${parentID}:${firstMessageID}`;
}

function cssEscape(value: string) {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

async function copyMarkdown(markdown: string, setCopied: (copied: boolean) => void) {
  if (!navigator.clipboard?.writeText) return;
  try {
    await navigator.clipboard.writeText(markdown);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  } catch {
    // Clipboard access can be denied outside a user-activation context.
  }
}
