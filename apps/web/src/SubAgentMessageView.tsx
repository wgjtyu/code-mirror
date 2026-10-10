import type { ReactNode, RefObject } from "react";
import { Alert, Box, Group, Progress, Text, VisuallyHidden } from "@mantine/core";
import type { MessageBundle } from "./api";
import { MessageBlockSegment, MessageFeed } from "./MessageList";
import { shortSessionID } from "./messageUtils";

export type SubAgentExecutionStatusTone = "running" | "completed" | "failed" | "neutral";

export type SubAgentCompactStatus = {
  label: string;
  tone: SubAgentExecutionStatusTone;
};

export type SubAgentMessageViewProps = {
  className?: string;
  error?: string;
  loading: boolean;
  messages: MessageBundle[];
  renderBlocks: (messages: MessageBundle[]) => MessageBlockSegment[];
  sessionId: string;
  status?: SubAgentCompactStatus;
  viewportClassName?: string;
  viewportRef?: RefObject<HTMLDivElement | null>;
};

export function SubAgentMessageView({
  className,
  error,
  loading,
  messages,
  renderBlocks,
  sessionId,
  status,
  viewportClassName,
  viewportRef,
}: SubAgentMessageViewProps) {
  const safeMessages = Array.isArray(messages) ? messages : [];
  const hasMessages = safeMessages.length > 0;
  const compactStatus = status ?? deriveCompactStatus(loading, safeMessages.length, error);
  const refreshing = loading && hasMessages;
  const initialLoading = loading && !hasMessages;
  const showErrorAlert = Boolean(error);
  const showFeed = !showErrorAlert || hasMessages;
  const useViewport = Boolean(viewportClassName || viewportRef);

  const feed = (
    <MessageFeed
      emptyDescription="Messages will appear here as the sub-task runs."
      emptyTitle="No sub-task messages yet"
      loading={initialLoading}
      loadingLabel="Loading sub-task messages..."
      messages={safeMessages}
      renderBlocks={renderBlocks}
    />
  );

  return (
    <Box className={className ? `sub-agent-message-view ${className}` : "sub-agent-message-view"}>
      <Group className="sub-agent-compact-meta" gap="xs" wrap="nowrap" justify="space-between" align="center">
        <Group className="sub-agent-compact-status" gap={6} wrap="nowrap" align="center">
          <span className={`sub-agent-status-dot status-${compactStatus.tone}`} aria-hidden="true" />
          <span className={`sub-agent-status-text status-${compactStatus.tone}`}>{compactStatus.label}</span>
        </Group>
        {sessionId && (
          <Text className="sub-agent-compact-session" title={sessionId}>
            session {shortSessionID(sessionId)}
          </Text>
        )}
      </Group>
      {refreshing && (
        <Progress
          aria-hidden="true"
          className="sub-agent-message-progress"
          color="blue"
          radius="xl"
          size="xs"
          striped
          animated
          value={100}
        />
      )}

      <VisuallyHidden role="status" aria-live="polite">
        {initialLoading && "Loading sub-agent messages"}
        {refreshing && "Refreshing sub-agent messages"}
        {error && `Error loading sub-agent messages: ${error}`}
        {!loading && !error && !hasMessages && "No sub-agent messages"}
        {!loading && !error && hasMessages && subAgentLoadedMessage(safeMessages.length)}
      </VisuallyHidden>

      {showErrorAlert && (
        <Alert color="red" className="sub-agent-compact-alert" title="Load failed" variant="light">
          {error}
        </Alert>
      )}

      {showFeed && (useViewport ? <Box ref={viewportRef} className={viewportClassName}>{feed}</Box> : feed)}
    </Box>
  );
}

function deriveCompactStatus(loading: boolean, messageCount: number, error?: string): SubAgentCompactStatus {
  if (error) return { label: "Load failed", tone: "failed" };
  if (loading && messageCount === 0) return { label: "Loading", tone: "running" };
  if (loading && messageCount > 0) return { label: "Refreshing", tone: "running" };
  if (messageCount > 0) return { label: subAgentCountLabel(messageCount), tone: "neutral" };
  return { label: "No messages", tone: "neutral" };
}

function subAgentCountLabel(messageCount: number): string {
  return messageCount === 1 ? "1 message" : `${messageCount} messages`;
}

function subAgentLoadedMessage(messageCount: number): string {
  return messageCount === 1 ? "1 sub-agent message loaded" : `${messageCount} sub-agent messages loaded`;
}