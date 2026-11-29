import { RefObject, useCallback, useRef, useState } from "react";
import { Link } from "react-router";
import { ActionIcon, Box, Button, Card, Group, Progress, Stack, Text, ThemeIcon, Title, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconCircleCheck, IconCircleDashed, IconCopyPlus, IconPlugConnected, IconPlugConnectedX, IconProgress, IconRefresh, IconPlayerStopFilled, IconTrash } from "@tabler/icons-react";
import { MessageBundle, ModelInfo, PiThinkingLevel, Session } from "./api";
import { Composer } from "./Composer";
import type { PromptAttachment } from "./promptAttachments";
import { MessageBlockSegment, MessageList, type MessageListProps } from "./MessageList";
import { ModelPickerModal } from "./ModelPickerModal";
import type { PiModelCatalogStatus } from "./usePiModelManagement";
import { SessionApprovalHistoryModal } from "./SessionApprovalHistoryModal";
import { SessionStorageInfoPopover } from "./SessionStorageInfoPopover";
import { SessionTokenSpeedPopover } from "./SessionTokenSpeedPopover";
import { ContextUsage, ContextUsageBadge } from "./contextUsage";
import { InboxHistoryItem, SendShortcut, useWebStore } from "./store";
import { SessionStatusDetail } from "./sessionStatus";
import { sessionHasTerminalError } from "./messageUtils";
import { formatLocalTime } from "./timeUtils";

export function ChatPanel({
  busy,
  canPrintMessage,
  clonePending = false,
  approvalHistory = [],
  branchPending = false,
  contextCompactDisabled,
  contextCompactDisabledReason,
  contextCompactPending,
  contextUsage,
  deviceId,
  disabled,
  eventState,
  handlePromptKeyDown,
  messageBlocks,
  messageRenderContextKey = "",
  messageViewport,
  hasOlderMessages,
  messagesLoading,
  messagesRefreshing,
  messages,
  models,
    modelCatalogStatus,
  thinkingLevel,
  thinkingLevelEnabled = false,
  modelPickerInspectable = false,
  modelSelectDisabled,
  olderMessagesLoading,
  onCloneSession,
  onCompactContext,
  onForkMessage,
  onModelPickerOpen,
  onLoadOlderMessages,
  onModelChange,
  onPrintMessage,
  onPromptAttachmentsChange,
  onPromptChange,
  onScrollMessagesToEnd,
  onViewedSelectedSession,
  onStopSession,
  onDeleteSession,
  deletePendingSessionIds,
  onSubmit,
  projectId,
  prompt,
  promptAttachments = [],
  promptInputRef,
  piContextWindow,
  readOnlyNotice,
  selectedSession,
  selectedModelKey,
  sendShortcut,
  sendShortcutLabel,
  sessionStatus,
  sessionStatusDetail,
  sessionTerminalError,
  stopSessionBusy,
  stopSessionDisabled,
  isMobileConsole = false,
}: {
  busy: boolean;
  canPrintMessage: (message: MessageBundle) => boolean;
  clonePending?: boolean;
  approvalHistory?: InboxHistoryItem[];
  contextCompactDisabled: boolean;
  contextCompactDisabledReason?: string;
  contextCompactPending: boolean;
  contextUsage: ContextUsage | null;
  deviceId: string;
  disabled: boolean;
  eventState: "offline" | "connecting" | "live" | "reconnecting" | "syncing";
  handlePromptKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  messageBlocks: (messages: MessageBundle[], streamingMessageId: string) => MessageBlockSegment[];
  /** Render context (device, project, workspace, session) of `messageBlocks`. */
  messageRenderContextKey?: string;
  messageViewport: RefObject<HTMLDivElement | null>;
  hasOlderMessages: boolean;
  messagesLoading: boolean;
  messagesRefreshing?: boolean;
  /** 仅测试注入；生产环境由聊天面板自己订阅 store，避免 App 随 token 重渲染。 */
  messages?: MessageBundle[];
  models: ModelInfo[];
    modelCatalogStatus?: PiModelCatalogStatus;
  thinkingLevel?: PiThinkingLevel;
  thinkingLevelEnabled?: boolean;
  modelPickerInspectable?: boolean;
  modelSelectDisabled: boolean;
  olderMessagesLoading: boolean;
  onCloneSession?: () => void;
  onCompactContext: () => void;
  onForkMessage?: (messageId: string) => void;
  branchPending?: boolean;
  onModelPickerOpen?: () => void;
  onLoadOlderMessages: () => void;
  onModelChange: (modelKey: string | null, thinkingLevel?: PiThinkingLevel) => void;
  onPrintMessage: (message: MessageBundle, contentHTML: string) => void;
  onPromptAttachmentsChange: (attachments: PromptAttachment[]) => void;
  onPromptChange: (prompt: string) => void;
  onScrollMessagesToEnd: () => void;
  onViewedSelectedSession?: (reason: "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change") => void;
  onStopSession: () => void;
  onDeleteSession?: (session: Session) => void;
  deletePendingSessionIds?: Set<string>;
  onSubmit: (event: React.FormEvent) => void;
  projectId: string;
  prompt: string;
  promptAttachments?: PromptAttachment[];
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  /** Pi bridge 报告的上下文窗口；tokens 未知时徽标仍可展示它。 */
  piContextWindow?: number;
  readOnlyNotice: string;
  selectedSession?: Session;
  selectedModelKey: string;
  sendShortcut: SendShortcut;
  sendShortcutLabel: (shortcut: SendShortcut) => string;
  sessionStatus: string;
  sessionStatusDetail: SessionStatusDetail;
  sessionTerminalError?: boolean;
  stopSessionBusy: boolean;
  stopSessionDisabled: boolean;
  isMobileConsole?: boolean;
}) {
  const piTextOnly = true;
  // 生产环境不订阅消息列表：列表、速度徽章与终态错误各自订阅所需片段，
  // 流式 token 只重渲染这些叶子组件，聊天面板本身保持稳定。
  const storedTerminalError = useWebStore((state) => sessionHasTerminalError(state.messages));
  const resolvedTerminalError = sessionTerminalError
    ?? (storedTerminalError && sessionStatus !== "busy" && sessionStatus !== "retry");
  const [modelModalOpen, setModelModalOpen] = useState(false);
  // fork 入口的可见性随会话状态变化，但回调本身必须保持稳定。
  // 消息列表按回调身份做 memo；不稳定的身份会让每次父组件渲染都重新解析
  // 全部 Markdown，输入法编辑时会出现明显卡顿。
  const onForkMessageRef = useRef(onForkMessage);
  onForkMessageRef.current = onForkMessage;
  const stableForkMessage = useCallback((messageId: string) => {
    onForkMessageRef.current?.(messageId);
  }, []);
  const forkMessageHandler = onForkMessage ? stableForkMessage : undefined;
  const selectedModel = models.find((model) => model.key === selectedModelKey);
  const modelButtonLabel = selectedModel?.name || selectedModelKey || "Model";
  const modelButtonMeta = selectedModel?.providerName || selectedModel?.providerID || "Prompt model";

  function selectModel(modelKey: string, nextThinkingLevel?: PiThinkingLevel) {
    onModelChange(modelKey, nextThinkingLevel);
    setModelModalOpen(false);
  }

  const contextUsageBadge = (
    <ContextUsageBadge
      usage={contextUsage}
      contextWindow={piTextOnly ? (piContextWindow ?? selectedModel?.context) : undefined}
      unavailableReason={piTextOnly && !contextUsage ? (piContextWindow ? "Pi has not reported context tokens yet" : "Pi does not provide context usage") : undefined}
      onCompact={onCompactContext}
      compacting={contextCompactPending}
      compactDisabled={contextCompactDisabled}
      compactDisabledReason={contextCompactDisabledReason}
    />
  );
  // Pi 会话展示所有已测量生成的平均输出速度，点击徽章查看每轮明细。
  const tokenSpeedBadge = piTextOnly
    ? (messages ? <SessionTokenSpeedPopover messages={messages} /> : <ConnectedTokenSpeedPopover />)
    : null;

  return (
    <Card className="console-panel chat-panel" shadow="sm" padding="md" radius="xl" withBorder>
      <ModelPickerModal
        disabled={modelSelectDisabled}
        models={models}
        catalogStatus={modelCatalogStatus}
        onRetry={onModelPickerOpen}
        opened={modelModalOpen}
        onChange={selectModel}
        onClose={() => setModelModalOpen(false)}
        selectedModelKey={selectedModelKey}
        thinkingLevel={thinkingLevel}
        thinkingLevelEnabled={thinkingLevelEnabled}
      />
      <Group justify="space-between" mb={8} className="session-header" wrap="nowrap">
        <Group className="chat-title-group" gap="xs" wrap="nowrap">
          <Title className="chat-session-title" order={2} size="h4">{selectedSession?.title || "Session"}</Title>
          {piTextOnly && !isMobileConsole && (
            <SessionStorageInfoPopover
              key={`${deviceId}:${selectedSession?.id || ""}`}
              deviceId={deviceId}
              piTextOnly
              sessionId={selectedSession?.id}
            />
          )}
          {!isMobileConsole && (
            <Group className="chat-title-status" gap={6} wrap="nowrap">
              {contextUsageBadge}
              {tokenSpeedBadge}
            </Group>
          )}
        </Group>
        <Group className="chat-header-actions" gap="xs" wrap="nowrap">
          <Tooltip label={`${modelButtonLabel} · ${modelButtonMeta}`} openDelay={300} withArrow>
            <Button
              aria-label="Choose model"
              className="model-select"
              disabled={!modelPickerInspectable && (models.length === 0 || modelSelectDisabled)}
              size="xs"
              variant="light"
              onClick={() => {
                onModelPickerOpen?.();
                setModelModalOpen(true);
              }}
            >
              <span className="model-trigger-content">
                <span className="model-trigger-label">{modelButtonLabel}</span>
              </span>
            </Button>
          </Tooltip>
          {isMobileConsole && piTextOnly && (
            <SessionStorageInfoPopover
              key={`${deviceId}:${selectedSession?.id || ""}`}
              deviceId={deviceId}
              piTextOnly
              sessionId={selectedSession?.id}
            />
          )}
          <Group className="chat-status-icons" gap={6} wrap="nowrap">
            {isMobileConsole && contextUsageBadge}
            {isMobileConsole && tokenSpeedBadge}
            <StatusIcon {...eventStatusIcon(eventState)} />
            <SessionStatusControl
              detail={sessionStatusDetail}
              disabled={stopSessionDisabled}
              loading={stopSessionBusy}
              onStop={onStopSession}
              status={sessionStatus}
              terminalError={resolvedTerminalError}
            />
            {selectedSession?.id && (!piTextOnly || selectedSession.accessRole !== "viewer") && (
              <SessionApprovalHistoryModal
                agentHistory={piTextOnly}
                deviceId={deviceId}
                history={approvalHistory}
                sessionId={selectedSession.id}
              />
            )}
            {onCloneSession && selectedSession?.id && selectedSession.messageCount !== 0 && (
              <Tooltip
                label={clonePending ? "Cloning session…" : "Clone session"}
                openDelay={300}
                withArrow
              >
                <ActionIcon
                  size="sm"
                  variant="subtle"
                  color="gray"
                  className="session-clone-action"
                  aria-label={`Clone session ${selectedSession.title || selectedSession.id}`}
                  disabled={clonePending || branchPending || stopSessionDisabled}
                  loading={clonePending}
                  onClick={onCloneSession}
                >
                  <IconCopyPlus size={15} stroke={2} />
                </ActionIcon>
              </Tooltip>
            )}
            {onDeleteSession && selectedSession?.id && !stopSessionDisabled && (
              <Tooltip
                label={
                  deletePendingSessionIds?.has(selectedSession.id)
                    ? "Deleting session…"
                    : sessionStatus === "busy" || sessionStatus === "retry"
                      ? "Stop the session before deleting"
                      : "Delete session"
                }
                openDelay={300}
                withArrow
              >
                <ActionIcon
                  size="sm"
                  variant="subtle"
                  color="red"
                  className="session-delete-action"
                  aria-label={`Delete session ${selectedSession.title || selectedSession.id}`}
                  disabled={
                    deletePendingSessionIds?.has(selectedSession.id) ||
                    sessionStatus === "busy" ||
                    sessionStatus === "retry"
                  }
                  loading={deletePendingSessionIds?.has(selectedSession.id)}
                  onClick={() => onDeleteSession(selectedSession)}
                >
                  <IconTrash size={15} stroke={2} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        </Group>
      </Group>
      {messagesRefreshing && <Progress aria-label="Refreshing messages" animated color="blue" mb="sm" radius="xl" size="xs" striped value={100} />}
      {messages ? (
        <MessageList
          autoLoadOlderDisabled={Boolean(messagesRefreshing)}
          canPrintMessage={canPrintMessage}
          branchPending={branchPending}
          loading={messagesLoading}
          messages={messages}
          historyNotice={piTextOnly ? "Pi history snapshot. Earlier messages and some tool details may not be available." : undefined}
          hasOlderMessages={hasOlderMessages}
          olderMessagesLoading={olderMessagesLoading}
          onForkMessage={forkMessageHandler}
          onLoadOlderMessages={onLoadOlderMessages}
          onPrintMessage={onPrintMessage}
          onScrollToBottom={onScrollMessagesToEnd}
          onViewportScroll={() => onViewedSelectedSession?.("message-scroll")}
          viewportRef={messageViewport}
          renderBlocks={(groupMessages) => messageBlocks(groupMessages, "")}
          renderContextKey={messageRenderContextKey}
        />
      ) : (
        <ConnectedMessageList
          autoLoadOlderDisabled={Boolean(messagesRefreshing)}
          canPrintMessage={canPrintMessage}
          branchPending={branchPending}
          loading={messagesLoading}
          historyNotice={piTextOnly ? "Pi history snapshot. Earlier messages and some tool details may not be available." : undefined}
          hasOlderMessages={hasOlderMessages}
          messageBlocks={messageBlocks}
          messageRenderContextKey={messageRenderContextKey}
          olderMessagesLoading={olderMessagesLoading}
          onForkMessage={forkMessageHandler}
          onLoadOlderMessages={onLoadOlderMessages}
          onPrintMessage={onPrintMessage}
          onScrollToBottom={onScrollMessagesToEnd}
          onViewedSelectedSession={onViewedSelectedSession}
          sessionStatus={sessionStatus}
          viewportRef={messageViewport}
        />
      )}
      {readOnlyNotice && <Text size="sm" c="dimmed" mt="sm">{readOnlyNotice}</Text>}
      {selectedSession?.commands && selectedSession.commands.length > 0 && (
        <div className="session-command-chips">
          {selectedSession.commands.slice(0, 12).map((command) => (
            <button
              key={command.name}
              type="button"
              className="session-command-chip"
              title={command.description}
              onClick={() => onPromptChange(prompt.trim() ? `${prompt.trim()} /${command.name} ` : `/${command.name} `)}
            >
              /{command.name}
            </button>
          ))}
        </div>
      )}
      <Composer
        attachments={promptAttachments}
        attachmentsDisabled={busy || Boolean(readOnlyNotice) || !selectedSession?.id}
        busy={busy}
        disabled={disabled}
        isMobile={isMobileConsole}
        onAttachmentsChange={onPromptAttachmentsChange}
        onPromptBlur={() => onViewedSelectedSession?.("prompt-blur")}
        onPromptFocus={() => onViewedSelectedSession?.("prompt-focus")}
        onKeyDown={handlePromptKeyDown}
        onPromptChange={(value) => {
          onPromptChange(value);
          onViewedSelectedSession?.("prompt-change");
        }}
        onSubmit={onSubmit}
        prompt={prompt}
        promptInputRef={promptInputRef}
        sendShortcut={sendShortcut}
        sendShortcutLabel={sendShortcutLabel}
      />
    </Card>
  );
}

function todoStatusColor(status: string) {
  if (status === "completed") return "green";
  if (status === "in_progress") return "blue";
  if (status === "interrupted") return "red";
  if (status === "cancelled") return "red";
  return "gray";
}

function todoPriorityColor(priority: string) {
  if (priority === "high") return "red";
  if (priority === "medium") return "yellow";
  return "gray";
}

function StatusIcon({ color, icon, label }: { color: string; icon: React.ReactNode; label: string }) {
  return (
    <Tooltip label={label} openDelay={250} withArrow>
      <ThemeIcon className="chat-status-icon" color={color} variant="light" radius="xl" aria-label={label}>
        {icon}
      </ThemeIcon>
    </Tooltip>
  );
}

function SessionStatusControl({ detail, disabled, loading, onStop, status, terminalError }: { detail: SessionStatusDetail; disabled: boolean; loading: boolean; onStop: () => void; status: string; terminalError: boolean }) {
  const icon = sessionStatusIcon(status, detail, terminalError);
  const canStop = (status === "busy" || status === "retry") && !disabled;
  const className = `session-status-control status-${terminalError ? "error" : status}${canStop ? " stoppable" : ""}`;
  return (
    <Group className={className} gap={4} wrap="nowrap">
      <StatusIcon {...icon} />
      {canStop && (
        <Tooltip label="Stop current run" openDelay={250} withArrow>
          <ActionIcon
            aria-label="Stop current run"
            className="session-stop-button"
            color="red"
            loading={loading}
            onClick={onStop}
            radius="xl"
            size="sm"
            variant="light"
          >
            <IconPlayerStopFilled size={11} />
          </ActionIcon>
        </Tooltip>
      )}
    </Group>
  );
}

function eventStatusIcon(eventState: "offline" | "connecting" | "live" | "reconnecting" | "syncing") {
  if (eventState === "live") return { color: "green", icon: <IconPlugConnected size={15} stroke={2} />, label: "Live" };
  if (eventState === "syncing") return { color: "yellow", icon: <IconRefresh size={15} stroke={2} />, label: "Syncing messages" };
  if (eventState === "reconnecting") return { color: "yellow", icon: <IconRefresh size={15} stroke={2} />, label: "Reconnecting" };
  if (eventState === "connecting") return { color: "yellow", icon: <IconPlugConnected size={15} stroke={2} />, label: "Connecting" };
  return { color: "gray", icon: <IconPlugConnectedX size={15} stroke={2} />, label: "Offline" };
}

function sessionStatusIcon(sessionStatus: string, detail: SessionStatusDetail, terminalError: boolean) {
  if (terminalError) return { color: "red", icon: <IconAlertTriangle size={15} stroke={2} />, label: "Error" };
  if (sessionStatus === "idle") return { color: "green", icon: <IconCircleCheck size={15} stroke={2} />, label: "Idle" };
  // 忙碌用静态进度图标。旋转动画会让主线程持续重算样式（ADR-0111）。
  if (sessionStatus === "busy") return { color: "yellow", icon: <IconProgress size={15} stroke={2} />, label: "Busy" };
  if (sessionStatus === "attention") return { color: "orange", icon: <IconAlertTriangle size={15} stroke={2} />, label: "Needs input" };
  if (sessionStatus === "retry") return { color: "orange", icon: <IconRefresh size={15} stroke={2} />, label: retryStatusLabel(detail) };
  return { color: "gray", icon: <IconCircleDashed size={15} stroke={2} />, label: "Unknown" };
}

function retryStatusLabel(detail: SessionStatusDetail) {
  const parts = ["Retrying"];
  if (detail.attempt !== undefined) parts.push(`attempt ${detail.attempt}`);
  if (detail.message) parts.push(detail.message);
  if (detail.next) parts.push(`next ${formatRetryTime(detail.next)}`);
  return parts.join(" · ");
}

function formatRetryTime(value: number) {
  return formatLocalTime(value, { seconds: true });
}

type ConnectedMessageListProps = Omit<
  MessageListProps,
  "messages" | "renderBlocks" | "renderContextKey" | "onViewportScroll"
> & {
  messageBlocks: (messages: MessageBundle[], streamingMessageId: string) => MessageBlockSegment[];
  messageRenderContextKey: string;
  onViewedSelectedSession?: (reason: "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change") => void;
  sessionStatus: string;
};

/**
 * 消息列表自行订阅 store。流式 token 只重渲染这里与受影响的消息分组，
 * 不会把整棵控制台树带入渲染。
 */
function ConnectedMessageList({
  messageBlocks,
  messageRenderContextKey,
  onViewedSelectedSession,
  sessionStatus,
  ...listProps
}: ConnectedMessageListProps) {
  const messages = useWebStore((state) => state.messages);
  const streamingMessageId = streamingAssistantMessageId(messages, sessionStatus);
  const renderBlocks = useCallback(
    (groupMessages: MessageBundle[]) => messageBlocks(groupMessages, streamingMessageId),
    [messageBlocks, streamingMessageId],
  );
  return (
    <MessageList
      {...listProps}
      messages={messages}
      onViewportScroll={() => onViewedSelectedSession?.("message-scroll")}
      renderBlocks={renderBlocks}
      renderContextKey={`${messageRenderContextKey}\u0000${streamingMessageId}`}
    />
  );
}

function ConnectedTokenSpeedPopover() {
  const messages = useWebStore((state) => state.messages);
  return <SessionTokenSpeedPopover messages={messages} />;
}

// 只有最后一条消息是助手消息且会话仍在生成时，thinking 才处于流式状态。
function streamingAssistantMessageId(messages: MessageBundle[], sessionStatus: string) {
  if (sessionStatus !== "busy" && sessionStatus !== "retry") return "";
  const lastMessage = Array.isArray(messages) ? messages.at(-1) : undefined;
  return lastMessage?.info.role === "assistant" ? lastMessage.info.id : "";
}
