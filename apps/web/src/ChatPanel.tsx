import { RefObject, useState } from "react";
import { Link } from "react-router";
import { ActionIcon, Badge, Box, Button, Card, Group, Popover, Progress, Stack, Text, ThemeIcon, Title, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconCircleCheck, IconCircleDashed, IconPlugConnected, IconPlugConnectedX, IconProgress, IconRefresh, IconPlayerStopFilled, IconTrash } from "@tabler/icons-react";
import { MessageBundle, ModelInfo, PiThinkingLevel, Session, Todo } from "./api";
import { Composer } from "./Composer";
import { MessageBlockSegment, MessageList } from "./MessageList";
import { ModelPickerModal } from "./ModelPickerModal";
import { SessionApprovalHistoryModal } from "./SessionApprovalHistoryModal";
import { SessionStorageInfoPopover } from "./SessionStorageInfoPopover";
import { ContextUsage, ContextUsageBadge, formatTokenCount } from "./contextUsage";
import { latestPiTokenSpeed } from "./piEvent";
import { InboxHistoryItem, PromptAgent, SendShortcut } from "./store";
import { SessionStatusDetail } from "./useOpencodeEvents";
import { todosPath } from "./routes";
import { formatLocalTime } from "./timeUtils";

export function ChatPanel({
  busy,
  canPrintMessage,
  approvalHistory = [],
  attachmentsDisabled,
  contextUsage,
  currentSessionPermissionCount,
  currentSessionQuestionCount,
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
  thinkingLevel,
  thinkingLevelEnabled = false,
  modelPickerInspectable = false,
  modelSelectDisabled,
  olderMessagesLoading,
  onModelPickerOpen,
  onAgentChange,
  onAttachmentsChange,
  onAttachmentError,
  onLoadOlderMessages,
  onModelChange,
  onPrintMessage,
  onPromptChange,
  onScrollMessagesToEnd,
  onViewedSelectedSession,
  onStopSession,
  onDeleteSession,
  deletePendingSessionIds,
  onSubmit,
  projectId,
  prompt,
  promptAttachments,
  promptAgent,
  promptInputRef,
  piTextOnly = false,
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
  todos = [],
  isMobileConsole = false,
}: {
  busy: boolean;
  canPrintMessage: (message: MessageBundle) => boolean;
  approvalHistory?: InboxHistoryItem[];
  attachmentsDisabled: boolean;
  contextUsage: ContextUsage | null;
  currentSessionPermissionCount: number;
  currentSessionQuestionCount: number;
  deviceId: string;
  disabled: boolean;
  eventState: "offline" | "connecting" | "live" | "reconnecting";
  handlePromptKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  messageBlocks: (messages: MessageBundle[]) => MessageBlockSegment[];
  /** Render context (device, project, workspace, session) of `messageBlocks`. */
  messageRenderContextKey?: string;
  messageViewport: RefObject<HTMLDivElement | null>;
  hasOlderMessages: boolean;
  messagesLoading: boolean;
  messagesRefreshing?: boolean;
  messages: MessageBundle[];
  models: ModelInfo[];
  thinkingLevel?: PiThinkingLevel;
  thinkingLevelEnabled?: boolean;
  modelPickerInspectable?: boolean;
  modelSelectDisabled: boolean;
  olderMessagesLoading: boolean;
  onModelPickerOpen?: () => void;
  onAgentChange: (agent: PromptAgent) => void;
  onAttachmentsChange: (files: File[]) => void;
  onAttachmentError?: (message: string) => void;
  onLoadOlderMessages: () => void;
  onModelChange: (modelKey: string | null, thinkingLevel?: PiThinkingLevel) => void;
  onPrintMessage: (message: MessageBundle, contentHTML: string) => void;
  onPromptChange: (prompt: string) => void;
  onScrollMessagesToEnd: () => void;
  onViewedSelectedSession?: (reason: "message-scroll" | "prompt-focus" | "prompt-blur" | "prompt-change") => void;
  onStopSession: () => void;
  onDeleteSession?: (session: Session) => void;
  deletePendingSessionIds?: Set<string>;
  onSubmit: (event: React.FormEvent) => void;
  projectId: string;
  prompt: string;
  promptAttachments: File[];
  promptAgent: PromptAgent;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  piTextOnly?: boolean;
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
  todos?: Todo[];
  isMobileConsole?: boolean;
}) {
  const safeMessages = Array.isArray(messages) ? messages : [];
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const selectedModel = models.find((model) => model.key === selectedModelKey);
  const modelButtonLabel = selectedModel?.name || selectedModelKey || "Model";
  const modelButtonMeta = selectedModel?.providerName || selectedModel?.providerID || "Prompt model";

  function selectModel(modelKey: string, nextThinkingLevel?: PiThinkingLevel) {
    onModelChange(modelKey, nextThinkingLevel);
    setModelModalOpen(false);
  }

  const loadedRecordsBadge = (
    <Tooltip
      events={{ hover: true, focus: true, touch: true }}
      label={piTextOnly
        ? "Loaded records include tool calls. Pi provides a bounded history snapshot; earlier messages and some tool details may not be available."
        : "Number of message records loaded, including tool calls."}
      multiline
      withArrow
      w={280}
    >
      <Badge className="chat-loaded-count" color="gray" variant="light" tabIndex={0} aria-label={`${safeMessages.length} message records loaded`}>{safeMessages.length} loaded</Badge>
    </Tooltip>
  );
  const contextUsageBadge = (
    <ContextUsageBadge
      usage={contextUsage}
      contextWindow={piTextOnly ? (piContextWindow ?? selectedModel?.context) : undefined}
      unavailableReason={piTextOnly && !contextUsage ? (piContextWindow ? "Pi has not reported context tokens yet" : "Pi does not provide context usage") : undefined}
    />
  );
  // Pi 会话展示最近一次生成的真实输出速度（tok/s）。
  const tokenSpeed = piTextOnly ? latestPiTokenSpeed(safeMessages) : null;
  const tokenSpeedBadge = tokenSpeed ? (
    <Tooltip
      events={{ hover: true, focus: true, touch: true }}
      label={
        tokenSpeed.outputTokens !== undefined
          ? `${formatTokenCount(tokenSpeed.outputTokens)} output tokens · ${tokenSpeed.tokensPerSecond.toFixed(1)} tok/s`
          : `Latest generation · ${tokenSpeed.tokensPerSecond.toFixed(1)} tok/s`
      }
      withArrow
    >
      <Badge className="chat-token-speed" color="gray" variant="light" tabIndex={0} aria-label={`Token speed ${formatTokenSpeed(tokenSpeed.tokensPerSecond)} tokens per second`}>
        {formatTokenSpeed(tokenSpeed.tokensPerSecond)} tok/s
      </Badge>
    </Tooltip>
  ) : null;

  return (
    <Card className="console-panel chat-panel" shadow="sm" padding="md" radius="xl" withBorder>
      <ModelPickerModal
        disabled={modelSelectDisabled}
        models={models}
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
              deviceId={deviceId}
              piTextOnly
              sessionId={selectedSession?.id}
            />
          )}
          {!isMobileConsole && (
            <Group className="chat-title-status" gap={6} wrap="nowrap">
              {loadedRecordsBadge}
              {contextUsageBadge}
              {tokenSpeedBadge}
            </Group>
          )}
          {currentSessionQuestionCount > 0 && <Badge color="orange" variant="filled" size="sm">{currentSessionQuestionCount} question</Badge>}
          {currentSessionPermissionCount > 0 && <Badge color="orange" variant="filled" size="sm">{currentSessionPermissionCount} approval</Badge>}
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
              deviceId={deviceId}
              piTextOnly
              sessionId={selectedSession?.id}
            />
          )}
          {isMobileConsole && loadedRecordsBadge}
          <Group className="chat-status-icons" gap={6} wrap="nowrap">
            <TodoProgressPopover deviceId={deviceId} interrupted={Boolean(sessionTerminalError)} isMobileConsole={isMobileConsole} projectId={projectId} sessionId={selectedSession?.id || ""} todos={todos} />
            {isMobileConsole && contextUsageBadge}
            {isMobileConsole && tokenSpeedBadge}
            <StatusIcon {...eventStatusIcon(eventState)} />
            <SessionStatusControl
              detail={sessionStatusDetail}
              disabled={stopSessionDisabled}
              loading={stopSessionBusy}
              onStop={onStopSession}
              status={sessionStatus}
              terminalError={Boolean(sessionTerminalError)}
            />
            {selectedSession?.id && (!piTextOnly || selectedSession.accessRole !== "viewer") && (
              <SessionApprovalHistoryModal
                agentHistory={piTextOnly}
                deviceId={deviceId}
                history={approvalHistory}
                sessionId={selectedSession.id}
              />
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
      <MessageList
        autoLoadOlderDisabled={Boolean(messagesRefreshing)}
        canPrintMessage={canPrintMessage}
        loading={messagesLoading}
        messages={safeMessages}
        historyNotice={piTextOnly ? "Pi history snapshot. Earlier messages and some tool details may not be available." : undefined}
        hasOlderMessages={hasOlderMessages}
        olderMessagesLoading={olderMessagesLoading}
        onLoadOlderMessages={onLoadOlderMessages}
        onPrintMessage={onPrintMessage}
        onScrollToBottom={onScrollMessagesToEnd}
        onViewportScroll={() => onViewedSelectedSession?.("message-scroll")}
        viewportRef={messageViewport}
        renderBlocks={messageBlocks}
        renderContextKey={messageRenderContextKey}
      />
      {readOnlyNotice && <Text size="sm" c="dimmed" mt="sm">{readOnlyNotice}</Text>}
      <Composer
        busy={busy}
        attachmentsDisabled={attachmentsDisabled}
        disabled={disabled}
        isMobile={isMobileConsole}
        onAgentChange={onAgentChange}
        onAttachmentsChange={onAttachmentsChange}
        onAttachmentError={onAttachmentError}
        onPromptBlur={() => onViewedSelectedSession?.("prompt-blur")}
        onPromptFocus={() => onViewedSelectedSession?.("prompt-focus")}
        onKeyDown={handlePromptKeyDown}
        onPromptChange={(value) => {
          onPromptChange(value);
          onViewedSelectedSession?.("prompt-change");
        }}
        onSubmit={onSubmit}
        prompt={prompt}
        promptAttachments={promptAttachments}
        promptAgent={promptAgent}
        promptInputRef={promptInputRef}
        piTextOnly={piTextOnly}
        sendShortcut={sendShortcut}
        sendShortcutLabel={sendShortcutLabel}
      />
    </Card>
  );
}

function TodoProgressPopover({ deviceId, interrupted, isMobileConsole, projectId, sessionId, todos }: { deviceId: string; interrupted: boolean; isMobileConsole: boolean; projectId: string; sessionId: string; todos: Todo[] }) {
  const safeTodos = Array.isArray(todos) ? todos : [];
  if (safeTodos.length === 0) return null;
  const completed = safeTodos.filter((todo) => todo.status === "completed").length;
  const hasInterruptedTodo = interrupted && safeTodos.some((todo) => todo.status === "in_progress");
  const value = Math.round((completed / safeTodos.length) * 100);
  const progressColor = hasInterruptedTodo ? "red" : value === 100 ? "green" : "blue";
  const ariaLabel = `Todo progress ${completed}/${safeTodos.length}`;

  if (isMobileConsole && sessionId && deviceId && projectId) {
    return (
      <Link
        to={todosPath(deviceId, projectId, sessionId)}
        className="todo-progress-trigger"
        aria-label={ariaLabel}
        role="button"
      >
        <Progress aria-hidden="true" color={progressColor} radius="xl" size="lg" value={value} />
        <Text className="todo-progress-label" fw={700} size="xs">{completed}/{safeTodos.length}</Text>
      </Link>
    );
  }

  return (
    <Popover position="bottom-end" shadow="md" width={340} withArrow>
      <Popover.Target>
        <Button
          aria-label={ariaLabel}
          className="todo-progress-trigger"
          variant="subtle"
          color="gray"
          px={0}
        >
          <Progress aria-hidden="true" color={progressColor} radius="xl" size="lg" value={value} />
          <Text className="todo-progress-label" fw={700} size="xs">{completed}/{safeTodos.length}</Text>
        </Button>
      </Popover.Target>
      <Popover.Dropdown>
        <Group justify="space-between" mb="xs">
          <Text fw={700} size="sm">Todo</Text>
          <Badge color={progressColor} variant="light">{hasInterruptedTodo ? "interrupted" : `${completed}/${safeTodos.length} completed`}</Badge>
        </Group>
        <Stack gap="xs">
          {safeTodos.map((todo) => {
            const displayStatus = interrupted && todo.status === "in_progress" ? "interrupted" : todo.status;
            return (
              <Box key={todo.id} className={todo.status === "in_progress" && !interrupted ? "todo-popover-item active" : "todo-popover-item"}>
                <Group gap="xs" mb={4} wrap="nowrap">
                  <Badge color={todoStatusColor(displayStatus)} size="xs" variant={todo.status === "in_progress" && !interrupted ? "filled" : "light"}>{displayStatus}</Badge>
                  <Badge color={todoPriorityColor(todo.priority)} size="xs" variant="light">{todo.priority}</Badge>
                </Group>
                <Text size="sm">{todo.content || "Untitled todo"}</Text>
              </Box>
            );
          })}
        </Stack>
      </Popover.Dropdown>
    </Popover>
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

function eventStatusIcon(eventState: "offline" | "connecting" | "live" | "reconnecting") {
  if (eventState === "live") return { color: "green", icon: <IconPlugConnected size={15} stroke={2} />, label: "Live" };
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

function formatTokenSpeed(value: number) {
  // 流式速度每次快照都会变化，10 tok/s 以上取整避免徽章抖动。
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1);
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
