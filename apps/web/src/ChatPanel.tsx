import { RefObject, useState } from "react";
import { Badge, Box, Button, Card, Code, Group, Text, Title } from "@mantine/core";
import { MessageBundle, ModelInfo, Session } from "./api";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { ModelPickerModal } from "./ModelPickerModal";
import { ContextUsage, ContextUsageBadge } from "./contextUsage";
import { PromptAgent, SendShortcut } from "./store";

export function ChatPanel({
  busy,
  attachmentsDisabled,
  contextUsage,
  currentSessionPermissionCount,
  currentSessionQuestionCount,
  disabled,
  eventState,
  handlePromptKeyDown,
  messageBlocks,
  messageViewport,
  hasOlderMessages,
  messagesLoading,
  messages,
  models,
  modelSelectDisabled,
  olderMessagesLoading,
  onAgentChange,
  onAttachmentsChange,
  onLoadOlderMessages,
  onModelChange,
  onPromptChange,
  onSubmit,
  prompt,
  promptAttachments,
  promptAgent,
  promptInputRef,
  readOnlyNotice,
  selectedSession,
  selectedSessionId,
  selectedModelKey,
  sendShortcut,
  sendShortcutLabel,
  sessionStatus,
}: {
  busy: boolean;
  attachmentsDisabled: boolean;
  contextUsage: ContextUsage | null;
  currentSessionPermissionCount: number;
  currentSessionQuestionCount: number;
  disabled: boolean;
  eventState: "offline" | "connecting" | "live" | "reconnecting";
  handlePromptKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  messageBlocks: (message: MessageBundle) => React.ReactNode[];
  messageViewport: RefObject<HTMLDivElement | null>;
  hasOlderMessages: boolean;
  messagesLoading: boolean;
  messages: MessageBundle[];
  models: ModelInfo[];
  modelSelectDisabled: boolean;
  olderMessagesLoading: boolean;
  onAgentChange: (agent: PromptAgent) => void;
  onAttachmentsChange: (files: File[]) => void;
  onLoadOlderMessages: () => void;
  onModelChange: (modelKey: string | null) => void;
  onPromptChange: (prompt: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  prompt: string;
  promptAttachments: File[];
  promptAgent: PromptAgent;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  readOnlyNotice: string;
  selectedSession?: Session;
  selectedSessionId: string;
  selectedModelKey: string;
  sendShortcut: SendShortcut;
  sendShortcutLabel: (shortcut: SendShortcut) => string;
  sessionStatus: string;
}) {
  const safeMessages = Array.isArray(messages) ? messages : [];
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const selectedModel = models.find((model) => model.key === selectedModelKey);
  const modelButtonLabel = selectedModel?.name || selectedModelKey || "Model";
  const modelButtonMeta = selectedModel?.providerName || selectedModel?.providerID || "Prompt model";

  function selectModel(modelKey: string) {
    onModelChange(modelKey);
    setModelModalOpen(false);
  }

  return (
    <Card className="console-panel chat-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <ModelPickerModal
        disabled={modelSelectDisabled}
        models={models}
        opened={modelModalOpen}
        onChange={selectModel}
        onClose={() => setModelModalOpen(false)}
        selectedModelKey={selectedModelKey}
      />
      <Group justify="space-between" mb="md" className="session-header">
        <Box>
          <Title order={2} size="h4">{selectedSession?.title || "Session"}</Title>
          {selectedSessionId && <Text size="xs" c="dimmed"><Code>{selectedSessionId}</Code></Text>}
        </Box>
        <Group gap="xs">
          <Button
            aria-label="Choose model"
            className="model-select"
            disabled={modelSelectDisabled || models.length === 0}
            size="xs"
            variant="light"
            onClick={() => setModelModalOpen(true)}
          >
            <span className="model-trigger-content">
              <span className="model-trigger-label">{modelButtonLabel}</span>
              <span className="model-trigger-meta">{modelButtonMeta}</span>
            </span>
          </Button>
          {contextUsage && <ContextUsageBadge usage={contextUsage} />}
          <Badge color={eventState === "live" ? "green" : eventState === "reconnecting" ? "yellow" : "gray"} variant="light">{eventState}</Badge>
          <Badge color={sessionStatus === "attention" ? "orange" : sessionStatus === "busy" ? "yellow" : sessionStatus === "idle" ? "green" : sessionStatus === "retry" ? "orange" : "gray"} variant="light">{sessionStatus === "attention" ? "needs input" : sessionStatus}</Badge>
          {currentSessionQuestionCount > 0 && <Badge color="orange" variant="filled">{currentSessionQuestionCount} question</Badge>}
          {currentSessionPermissionCount > 0 && <Badge color="orange" variant="filled">{currentSessionPermissionCount} approval</Badge>}
          <Badge color="blue" variant="light">{safeMessages.length} loaded messages</Badge>
          {hasOlderMessages && (
            <Button size="xs" variant="light" color="blue" loading={olderMessagesLoading} onClick={onLoadOlderMessages}>
              Load older
            </Button>
          )}
        </Group>
      </Group>
      <MessageList
        loading={messagesLoading}
        messages={safeMessages}
        hasOlderMessages={hasOlderMessages}
        olderMessagesLoading={olderMessagesLoading}
        onLoadOlderMessages={onLoadOlderMessages}
        viewportRef={messageViewport}
        renderBlocks={messageBlocks}
      />
      {readOnlyNotice && <Text size="sm" c="dimmed" mt="sm">{readOnlyNotice}</Text>}
      <Composer
        busy={busy}
        attachmentsDisabled={attachmentsDisabled}
        disabled={disabled}
        onAgentChange={onAgentChange}
        onAttachmentsChange={onAttachmentsChange}
        onKeyDown={handlePromptKeyDown}
        onPromptChange={onPromptChange}
        onSubmit={onSubmit}
        prompt={prompt}
        promptAttachments={promptAttachments}
        promptAgent={promptAgent}
        promptInputRef={promptInputRef}
        sendShortcut={sendShortcut}
        sendShortcutLabel={sendShortcutLabel}
      />
    </Card>
  );
}
