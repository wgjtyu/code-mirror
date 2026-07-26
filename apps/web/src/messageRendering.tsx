import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Alert, Anchor, Badge, Box, Button, Card, Code, Group, Loader, Modal, Progress, Stack, Text, UnstyledButton, VisuallyHidden } from "@mantine/core";
import { IconCheck, IconCircleDashed, IconDownload, IconMessage, IconRobot, IconX } from "@tabler/icons-react";
import { MessageBundle, attachmentPreviewURL, attachmentTokenPreviewURL, attachmentDownloadURL, isAttachmentImage, type CodeMirrorAttachmentEnvelope } from "./api";
import { extractAttachmentEnvelopes, formatAttachmentSize } from "./attachmentTokens";
import { formatTokenCount } from "./contextUsage";
import { booleanPartValue, formatJSON, formattedPartValue, normalizeTokens, numberValue, optionalNumberValue, partText, safeParts, shortSessionID, stringPartValue, tokenTotal, truncateText } from "./messageUtils";
import { useConsoleContext } from "./ConsoleContext";
import { useSubAgentMessages } from "./useSubAgentMessages";
import type { RegisterSubAgentMessageListener } from "./useSubAgentMessages";
import { subAgentMessageListenerKey } from "./messagePartLookup";
import { toolDetailPath, subAgentPath } from "./routes";
import { MessageBlobViewer, extractMessageBlobEntries, type MessageBlobLocation } from "./MessageBlobViewer";

export type { SubAgentMessageListener, RegisterSubAgentMessageListener } from "./useSubAgentMessages";
export { subAgentMessageListenerKey };

export function messageBlocks(message: MessageBundle, deviceId: string, projectId: string, projectPath: string, registerSubAgentMessageListener: RegisterSubAgentMessageListener, sessionId = "") {
  return safeParts(message).map((part, index) => renderPartBlock(part, index, deviceId, projectId, projectPath, true, registerSubAgentMessageListener, message.info.id, sessionId)).filter(Boolean);
}

function renderPartBlock(part: MessageBundle["parts"][number], index: number, deviceId: string, projectId: string, projectPath: string, allowSubAgentModal: boolean, registerSubAgentMessageListener: RegisterSubAgentMessageListener | undefined, messageId: string, sessionId: string) {
  const type = stringPartValue(part.type);
  if (type === "step-start") return null;
  if (type === "reasoning" && !partText(part).trim()) return null;
  if (type === "step-finish") return <StepFinishBlock key={partKey(part, index)} part={part} />;
  if (type === "patch") return <BlobAwarePart key={partKey(part, index)} part={part} content={<PatchBlock part={part} />} deviceId={deviceId} projectPath={projectPath} sessionId={sessionId} messageId={messageId} />;
  if (type === "tool") {
    const tool = stringPartValue(part.tool);
    const subAgentSessionId = subAgentTaskSessionId(part);
    if (allowSubAgentModal && tool === "task" && subAgentSessionId) {
      return <SubAgentTaskBlock key={partKey(part, index)} deviceId={deviceId} projectId={projectId} part={part} projectPath={projectPath} registerSubAgentMessageListener={registerSubAgentMessageListener} messageId={messageId} parentSessionId={sessionId} />;
    }
     return <ToolBlock key={partKey(part, index)} deviceId={deviceId} projectId={projectId} projectPath={projectPath} part={part} messageId={messageId} sessionId={sessionId} />;
  }
  if (type === "file") return <FileBlock key={partKey(part, index)} deviceId={deviceId} part={part} />;
  if (type === "subtask") return <SubtaskBlock key={partKey(part, index)} part={part} />;
  if (type === "agent") return <AgentBlock key={partKey(part, index)} part={part} />;
  if (type === "retry") return <RetryBlock key={partKey(part, index)} part={part} />;
  if (type === "compaction") return <CompactionBlock key={partKey(part, index)} part={part} />;
  if (type === "snapshot") return null;

  const text = partText(part);
  if (type === "text" && !text.trim()) return null;
  if (text.trim()) return <MarkdownBlock key={partKey(part, index)} text={text} muted={type === "reasoning"} />;
  return <BlobAwarePart key={partKey(part, index)} part={part} content={<UnknownPartBlock part={part} />} deviceId={deviceId} projectPath={projectPath} sessionId={sessionId} messageId={messageId} />;
}

function BlobAwarePart({ part, content, deviceId, projectPath, sessionId, messageId }: { part: Record<string, unknown>; content: React.ReactNode; deviceId: string; projectPath: string; sessionId: string; messageId: string }) {
  return <><>{content}</><MessageBlobViewer metadata={part} location={{ deviceId, projectPath, sessionId, messageId, partId: stringPartValue(part.id) }} rootLabel="" /></>;
}

function MarkdownBlock({ text, muted = false }: { text: string; muted?: boolean }) {
  return (
    <Box className={muted ? "markdown-content reasoning-text" : "markdown-content"}>
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </Box>
  );
}

function ToolBlock({ deviceId, projectId, projectPath, part, messageId, sessionId }: { deviceId: string; projectId: string; projectPath: string; part: MessageBundle["parts"][number]; messageId: string; sessionId: string }) {
  const tool = stringPartValue(part.tool) || "tool";
  const state = isObject(part.state) ? part.state : {};
  const status = stringPartValue(state.status) || "completed";
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const rawOutput = state.output ?? part.output;
  const output = formattedPartValue(rawOutput);
  const metadata = isObject(state.metadata) ? state.metadata : isObject(part.metadata) ? part.metadata : {};
  const blobSource = isObject(part) ? part : {};
  const title = stringPartValue(state.title) || toolTitle(tool, input);
  const failed = status === "failed" || status === "error";
  const hasDetails = Boolean(output) || Object.keys(input).length > 0 || extractMessageBlobEntries(blobSource, "").length > 0;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { isMobileConsole } = useConsoleContext();
  const navigate = useNavigate();
  const partId = stringPartValue(part.id);
  const isCodeMirrorMCP = tool === "upload_local_file" || tool === "code-mirror_upload_local_file";
  const attachments = isCodeMirrorMCP ? extractAttachmentEnvelopes(rawOutput) : [];

  const handleDetails = () => {
    if (isMobileConsole && deviceId && projectId && sessionId && messageId && partId) {
      navigate(toolDetailPath(deviceId, projectId, sessionId, messageId, partId));
      return;
    }
    setDetailsOpen(true);
  };

  return (
    <>
      <Card className="tool-card" withBorder>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Box>
            <Text fw={700} size="sm">{title}</Text>
            <Text size="xs" c="dimmed">{tool}</Text>
          </Box>
          <Group gap="xs" wrap="nowrap">
            {hasDetails && (
              <Button
                size="xs"
                variant="subtle"
                color="gray"
                onClick={handleDetails}
              >
                Details
              </Button>
            )}
            <Badge color={failed ? "red" : "green"} variant="light">{status}</Badge>
          </Group>
        </Group>
        {attachments.length > 0 && (
          <Stack gap="xs" mt="sm">
            {attachments.map((att, i) => (
              <AttachmentCard key={`${att.token}-${i}`} deviceId={deviceId} sessionId={sessionId} attachment={att} />
            ))}
          </Stack>
        )}
      </Card>
      <ToolDetailsModal
        input={input}
        opened={detailsOpen && !isMobileConsole}
        onClose={() => setDetailsOpen(false)}
        output={output}
        status={status}
        title={title}
        tool={tool}
        metadata={blobSource}
        location={{ deviceId, projectPath, sessionId, messageId, partId }}
        rootLabel=""
      />
    </>
  );
}

function AttachmentCard({ deviceId, sessionId, attachment }: { deviceId: string; sessionId: string; attachment: CodeMirrorAttachmentEnvelope }) {
  const isImage = isAttachmentImage(attachment.mime);
  const downloadHref = attachmentDownloadURL(deviceId, sessionId, attachment.token);
  if (isImage) {
    const previewURL = attachmentTokenPreviewURL(deviceId, sessionId, attachment.token);
    return (
      <ImagePreview
        filename={attachment.filename}
        sizeLabel={formatAttachmentSize(attachment.size)}
        previewURL={previewURL}
        downloadHref={downloadHref}
        nested
      />
    );
  }
  return (
    <Box className="attachment-download-inner">
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box className="attachment-meta">
          <Text fw={700} size="sm" className="attachment-filename" title={attachment.filename}>{attachment.filename}</Text>
          <Text size="xs" c="dimmed">{attachment.mime} · {formatAttachmentSize(attachment.size)}</Text>
        </Box>
        <Group gap="xs" wrap="nowrap">
          <Anchor href={downloadHref} size="xs" target="_blank" rel="noreferrer" download={attachment.filename}>
            Download
          </Anchor>
          <Badge color="teal" variant="light">file</Badge>
        </Group>
      </Group>
    </Box>
  );
}

type ImagePreviewProps = {
  filename: string;
  sizeLabel?: string;
  previewURL: string;
  downloadHref?: string;
  nested?: boolean;
};

function ImagePreview({ filename, sizeLabel, previewURL, downloadHref, nested = false }: ImagePreviewProps) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const { isMobileConsole } = useConsoleContext();
  const metaLine = sizeLabel ? `${filename} · ${sizeLabel}` : filename;

  if (previewFailed) {
    return (
      <Box className={nested ? "attachment-download-inner" : "image-preview-card"}>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Box className="attachment-meta">
            <Text fw={700} size="sm" className="attachment-filename" title={filename}>{filename}</Text>
            <Text size="xs" c="dimmed">Preview unavailable</Text>
          </Box>
          <Group gap="xs" wrap="nowrap">
            {downloadHref && (
              <Anchor href={downloadHref} size="xs" target="_blank" rel="noreferrer" download={filename}>
                Download
              </Anchor>
            )}
            <Badge color="cyan" variant="light">image</Badge>
          </Group>
        </Group>
      </Box>
    );
  }

  return (
    <>
      <Box className={nested ? "image-preview-inner" : "image-preview-card"}>
        <Box className="image-preview-meta">
          <Text size="xs" c="dimmed" className="image-preview-meta-text" title={metaLine}>
            {metaLine}
          </Text>
        </Box>
        <UnstyledButton
          type="button"
          className="image-preview-button"
          aria-label={`Open image ${filename} in full view`}
          onClick={() => setLightboxOpen(true)}
        >
          <img
            src={previewURL}
            alt={filename}
            loading="lazy"
            decoding="async"
            className="image-preview-img"
            onError={() => setPreviewFailed(true)}
          />
        </UnstyledButton>
      </Box>
      <Modal
        opened={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        title={filename}
        fullScreen={isMobileConsole}
        size="auto"
        centered
        classNames={{ body: "image-lightbox-body", content: "image-lightbox-content" }}
        closeButtonProps={{ "aria-label": `Close ${filename} preview` }}
      >
        <Stack align="center" gap="sm" className="image-lightbox-stack">
          <img
            src={previewURL}
            alt={filename}
            className="image-lightbox-img"
            onError={() => setPreviewFailed(true)}
          />
          {downloadHref && (
            <Button
              component="a"
              href={downloadHref}
              target="_blank"
              rel="noreferrer"
              download={filename}
              size="sm"
              leftSection={<IconDownload size={16} />}
              variant="light"
            >
              Download
            </Button>
          )}
        </Stack>
      </Modal>
    </>
  );
}

function ToolDetailsModal({ input, opened, onClose, output, status, title, tool, metadata = {}, location, rootLabel = "metadata" }: { input: Record<string, unknown>; opened: boolean; onClose: () => void; output: string; status: string; title: string; tool: string; metadata?: Record<string, unknown>; location?: MessageBlobLocation; rootLabel?: string }) {
  const hasInput = Object.keys(input).length > 0;
  return (
    <Modal opened={opened} onClose={onClose} title={title} size="xl" centered closeButtonProps={{ "aria-label": `Close ${title} details` }}>
      <Stack gap="sm">
        <Group gap="xs">
          <Badge color="gray" variant="light">{tool}</Badge>
          <Badge color={status === "failed" || status === "error" ? "red" : "green"} variant="light">{status}</Badge>
        </Group>
        {output && (
          <Box>
            <Text fw={700} size="sm" mb={6}>Output</Text>
            <Code block>{truncateText(output, 12000)}</Code>
          </Box>
        )}
        {hasInput && (
          <Box>
            <Text fw={700} size="sm" mb={6}>Input</Text>
            <Code block>{truncateText(formatJSON(input), 12000)}</Code>
          </Box>
        )}
        {location && <MessageBlobViewer metadata={metadata} location={location} rootLabel={rootLabel} />}
      </Stack>
    </Modal>
  );
}

function SubAgentTaskBlock({ deviceId, projectId, part, projectPath, registerSubAgentMessageListener, messageId, parentSessionId }: { deviceId: string; projectId: string; part: MessageBundle["parts"][number]; projectPath: string; registerSubAgentMessageListener?: RegisterSubAgentMessageListener; messageId: string; parentSessionId: string }) {
  const state = isObject(part.state) ? part.state : {};
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const metadata = isObject(state.metadata) ? state.metadata : {};
  const status = stringPartValue(state.status) || "running";
  const output = formattedPartValue(state.output ?? part.output);
  const title = stringPartValue(state.title) || stringPartValue(input.description) || "Sub-agent task";
  const subagentType = stringPartValue(input.subagent_type) || stringPartValue(input.subagentType) || "sub-agent";
  const sessionId = subAgentTaskSessionId(part);
  const parentSessionIdFromMetadata = stringPartValue(metadata.parentSessionId) || stringPartValue(metadata.parentSessionID) || stringPartValue(metadata.parent_session_id);
  const effectiveParentSessionId = parentSessionId || parentSessionIdFromMetadata;
  const model = isObject(metadata.model) ? metadata.model : {};
  const modelLabel = [stringPartValue(model.providerID), stringPartValue(model.modelID) || stringPartValue(model.id)].filter(Boolean).join(" / ");
  const failed = status === "failed" || status === "error";
  const completed = status === "completed";
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { isMobileConsole } = useConsoleContext();
  const navigate = useNavigate();
  const partId = stringPartValue(part.id);

  const [modalOpened, setModalOpened] = useState(false);
  const { messages: subMessages, loading, error } = useSubAgentMessages({
    active: !isMobileConsole && modalOpened,
    deviceId,
    projectPath,
    sessionId: sessionId || "",
    registerSubAgentMessageListener,
  });
  const subAgentViewportRef = useRef<HTMLDivElement | null>(null);
  const subAgentStickToBottomRef = useRef(true);
  const subAgentScrollFrameRef = useRef<number | null>(null);

  const statusClass = failed ? "status-failed" : completed ? "status-completed" : "status-running";
  const statusLabel = failed ? "Failed" : completed ? "Completed" : "Running";

  function scrollSubAgentToBottom() {
    if (subAgentScrollFrameRef.current !== null) window.cancelAnimationFrame(subAgentScrollFrameRef.current);
    subAgentScrollFrameRef.current = window.requestAnimationFrame(() => {
      subAgentScrollFrameRef.current = null;
      const viewport = subAgentViewportRef.current;
      if (viewport) viewport.scrollTop = viewport.scrollHeight;
    });
  }

  useEffect(() => {
    const viewport = subAgentViewportRef.current;
    if (!viewport || !modalOpened) return;
    const handleScroll = () => {
      subAgentStickToBottomRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 80;
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    if (subAgentStickToBottomRef.current) scrollSubAgentToBottom();
    return () => viewport.removeEventListener("scroll", handleScroll);
  }, [modalOpened, subMessages.length > 0]);

  useEffect(() => {
    if (modalOpened && subAgentStickToBottomRef.current) scrollSubAgentToBottom();
  }, [modalOpened, subMessages]);

  useEffect(() => () => {
    if (subAgentScrollFrameRef.current !== null) window.cancelAnimationFrame(subAgentScrollFrameRef.current);
  }, []);

  const handleViewMessages = () => {
    if (isMobileConsole && deviceId && projectId && effectiveParentSessionId && sessionId) {
      navigate(subAgentPath(deviceId, projectId, effectiveParentSessionId, sessionId));
      return;
    }
    setModalOpened(true);
  };

  const handleDetails = () => {
    if (isMobileConsole && deviceId && projectId && effectiveParentSessionId && messageId && partId) {
      navigate(toolDetailPath(deviceId, projectId, effectiveParentSessionId, messageId, partId));
      return;
    }
    setDetailsOpen(true);
  };

  const StatusIcon = failed ? IconX : completed ? IconCheck : IconCircleDashed;

  return (
    <Card className="tool-card sub-agent-task-card" withBorder role="region" aria-label={`Sub-agent task: ${title}`}>
      <Group justify="space-between" gap="xs" wrap="nowrap" align="flex-start">
        <Box className="sub-agent-task-head" style={{ flex: "1 1 auto", minWidth: 0 }}>
          <Box className="sub-agent-eyebrow">
            <span className="sub-agent-eyebrow-icon">
              <IconRobot size={12} stroke={2.4} />
            </span>
            Sub-agent execution
          </Box>
          <Text className="sub-agent-task-title" title={title}>{title}</Text>
          <Box className="sub-agent-status-row">
            <span className={`sub-agent-status-dot ${statusClass}`} aria-hidden="true" />
            <StatusIcon size={12} stroke={2.2} style={{ color: failed ? "#dc2626" : completed ? "#16a34a" : "#2563eb" }} />
            <span className={`sub-agent-status-text ${statusClass}`}>{statusLabel}</span>
          </Box>
        </Box>
      </Group>

      <Box className="sub-agent-meta-chips">
        <span className="sub-agent-meta-chip">
          <span className="sub-agent-meta-chip-label">Agent</span>
          <span className="sub-agent-meta-chip-value" title={subagentType}>{subagentType}</span>
        </span>
        {sessionId && (
          <span className="sub-agent-meta-chip">
            <span className="sub-agent-meta-chip-label">Session</span>
            <span className="sub-agent-meta-chip-value" title={sessionId}>{shortSessionID(sessionId)}</span>
          </span>
        )}
        {modelLabel && (
          <span className="sub-agent-meta-chip">
            <span className="sub-agent-meta-chip-label">Model</span>
            <span className="sub-agent-meta-chip-value" title={modelLabel}>{modelLabel.split(" / ").pop() || modelLabel}</span>
          </span>
        )}
      </Box>

      {!completed && !failed && (
        <Progress
          className="sub-agent-task-progress"
          aria-hidden="true"
          animated
          color="blue"
          radius="xl"
          size="xs"
          striped
          value={100}
        />
      )}

      <Group className="sub-agent-task-actions" gap="xs">
        <Button
          className="sub-agent-view-btn"
          size="xs"
          leftSection={<IconMessage size={14} stroke={2} />}
          onClick={handleViewMessages}
          aria-label="View sub-agent messages"
        >
          View messages
        </Button>
        {(output || Object.keys(input).length > 0 || extractMessageBlobEntries(metadata).length > 0) && (
          <Button
            size="xs"
            variant="subtle"
            color="gray"
            onClick={handleDetails}
            aria-label="View sub-agent task details"
          >
            Details
          </Button>
        )}
      </Group>

      <ToolDetailsModal
        input={input}
        opened={detailsOpen && !isMobileConsole}
        onClose={() => setDetailsOpen(false)}
        output={output}
        status={status}
        title={title}
        tool={subagentType}
        metadata={part}
        location={{ deviceId, projectPath, sessionId: effectiveParentSessionId, messageId, partId }}
        rootLabel=""
      />

      <Modal
        opened={modalOpened && !isMobileConsole}
        onClose={() => setModalOpened(false)}
        title={
          <Box style={{ minWidth: 0 }}>
            <Box className="sub-agent-eyebrow" style={{ marginBottom: 4 }}>
              <span className="sub-agent-eyebrow-icon">
                <IconRobot size={12} stroke={2.4} />
              </span>
              Sub-agent execution
            </Box>
            <Text className="sub-agent-modal-title" title={title}>{title}</Text>
          </Box>
        }
        size="auto"
        centered
        closeButtonProps={{ "aria-label": `Close sub-agent execution: ${title}` }}
        classNames={{
          content: "sub-agent-modal-content",
          header: "sub-agent-modal-header",
          body: "sub-agent-modal-body",
          title: "sub-agent-modal-title",
        }}
        radius="lg"
      >
        <Box className="sub-agent-modal-toolbar">
          <Box className="sub-agent-modal-toolbar-left">
            <span className={`sub-agent-status-dot ${statusClass}`} aria-hidden="true" />
            <span className={`sub-agent-modal-status ${statusClass}`}>
              <StatusIcon size={12} stroke={2.2} />
              {statusLabel}
            </span>
            <span className="sub-agent-session-label" title={sessionId || ""}>
              {sessionId ? `session ${shortSessionID(sessionId)}` : ""}
            </span>
            {loading && subMessages.length > 0 && (
              <span className="sub-agent-refresh-indicator">
                <span className="sub-agent-refresh-dot" aria-hidden="true" />
                Refreshing
              </span>
            )}
          </Box>
        </Box>

        <VisuallyHidden role="status" aria-live="polite">
          {loading && subMessages.length === 0 && "Loading sub-agent messages"}
          {loading && subMessages.length > 0 && "Refreshing sub-agent messages"}
          {error && `Error loading sub-agent messages: ${error}`}
          {!loading && !error && subMessages.length === 0 && "No sub-agent messages"}
        </VisuallyHidden>

        {loading && subMessages.length === 0 && (
          <div className="sub-agent-loading-state">
            <Loader color="blue" size="sm" />
            <Text size="sm" c="dimmed">Loading sub-agent messages...</Text>
          </div>
        )}

        {error && (
          <Alert color="red" title="Failed to load sub-agent messages" variant="light">
            {error}
          </Alert>
        )}

        {!loading && !error && subMessages.length === 0 && (
          <div className="sub-agent-empty-state">
            <Text size="sm" c="dimmed">No sub-agent messages loaded.</Text>
          </div>
        )}

        {!error && subMessages.length > 0 && (
          <Box ref={subAgentViewportRef} className="sub-agent-modal-viewport">
            <Box className="sub-agent-execution-list">
              {subMessages.map((message) => {
                const blocks = safeParts(message).map((messagePart, index) => renderPartBlock(messagePart, index, deviceId, projectId, projectPath, false, undefined, message.info.id, sessionId || "")).filter(Boolean);
                if (blocks.length === 0) return null;
                const role = message.info.role || "message";
                return (
                  <Box key={message.info.id} className={`sub-agent-message-item role-${role}`}>
                    <span className="sub-agent-message-dot" aria-hidden="true" />
                    <Card className="sub-agent-message-card" withBorder>
                      <Box className="sub-agent-message-role-tag">
                        {role === "assistant" ? "Assistant" : role === "user" ? "User" : "Message"}
                      </Box>
                      <Stack gap="xs">{blocks}</Stack>
                    </Card>
                  </Box>
                );
              })}
            </Box>
          </Box>
        )}
      </Modal>
    </Card>
  );
}

function subAgentTaskSessionId(part: MessageBundle["parts"][number]) {
  const state = isObject(part.state) ? part.state : {};
  const metadata = isObject(state.metadata) ? state.metadata : {};
  return stringPartValue(metadata.sessionId) || stringPartValue(metadata.sessionID) || stringPartValue(metadata.session_id);
}

function PatchBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const files = Array.isArray(part.files) ? part.files.map((file) => stringPartValue(file)).filter(Boolean) : [];
  return (
    <Card className="patch-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Changed files</Text>
          <Text size="xs" c="dimmed">{files.length ? files.join(", ") : "Patch recorded"}</Text>
        </Box>
        <Badge color="blue" variant="light">patch</Badge>
      </Group>
    </Card>
  );
}

function StepFinishBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const reason = stringPartValue(part.reason) || "completed";
  const tokens = normalizeTokens(part.tokens);
  const total = tokenTotal(tokens);
  const cost = optionalNumberValue(part.cost);
  const failed = reason === "error";
  const tokenDetail = total > 0 ? `${formatTokenCount(total)} context tokens` : "token usage unavailable";
  if (!failed) {
    return (
      <Box className="step-meta-row">
        <Text size="xs" c="dimmed">
          {stepReasonLabel(reason)}
          {total > 0 ? ` · ${tokenDetail}` : ""}
          {cost !== undefined && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}
        </Text>
      </Box>
    );
  }
  const detail = total > 0 ? `Assistant step failed after ${tokenDetail}` : "Assistant step failed before reporting token usage";
  return (
    <Card className="event-card step-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Step failed</Text>
          <Text size="xs" c="dimmed">
            {detail}
            {cost !== undefined && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}
          </Text>
        </Box>
        <Badge color={failed ? "red" : "gray"} variant="light">step</Badge>
      </Group>
    </Card>
  );
}

function stepReasonLabel(reason: string) {
  if (reason === "stop") return "Completed";
  if (reason === "tool-calls") return "Tool calls";
  if (reason === "length") return "Context limit reached";
  if (reason === "cancelled" || reason === "canceled") return "Cancelled";
  return `Step ${reason}`;
}

function FileBlock({ deviceId, part }: { deviceId: string; part: MessageBundle["parts"][number] }) {
  const filename = stringPartValue(part.filename) || shortPath(stringPartValue(part.url)) || "file";
  const mime = stringPartValue(part.mime);
  const url = stringPartValue(part.url);
  const sessionID = stringPartValue(part.sessionID);
  const isImage = Boolean(mime) && mime.startsWith("image/");

  if (isImage) {
    const isDataImage = url.startsWith("data:image/");
    const isFileImage = url.startsWith("file://") && Boolean(deviceId) && Boolean(sessionID);
    if (isDataImage) {
      return (
        <ImagePreview
          filename={filename}
          previewURL={url}
          downloadHref={url}
        />
      );
    }
    if (isFileImage) {
      const previewURL = attachmentPreviewURL(deviceId, sessionID, url);
      return (
        <ImagePreview
          filename={filename}
          previewURL={previewURL}
        />
      );
    }
  }

  return <EventBlock title={filename} detail={mime || "File attached"} badge="file" color="cyan" />;
}

function SubtaskBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const description = stringPartValue(part.description) || stringPartValue(part.prompt) || "Subtask started";
  const agent = stringPartValue(part.agent);
  return <EventBlock title={description} detail={agent ? `Agent ${agent}` : "Subtask"} badge="subtask" color="violet" />;
}

function AgentBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const name = stringPartValue(part.name) || "agent";
  return <EventBlock title={`Agent ${name}`} detail="Generated agent context" badge="agent" color="violet" />;
}

function RetryBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const attempt = numberValue(part.attempt);
  const error = isObject(part.error) ? stringPartValue(part.error.message) : stringPartValue(part.error);
  return <EventBlock title={attempt ? `Retry ${attempt}` : "Retrying"} detail={error || "The assistant retried this step"} badge="retry" color="orange" />;
}

function CompactionBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const automatic = booleanPartValue(part.auto) === true ? "Automatic" : "Manual";
  const overflow = booleanPartValue(part.overflow) === true ? " · context overflow" : "";
  return <EventBlock title={`${automatic} compaction`} detail={`Conversation context compacted${overflow}`} badge="compact" color="blue" />;
}

function EventBlock({ title, detail, badge, color }: { title: string; detail: string; badge: string; color: string }) {
  return (
    <Card className="event-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">{title}</Text>
          <Text size="xs" c="dimmed">{detail}</Text>
        </Box>
        <Badge color={color} variant="light">{badge}</Badge>
      </Group>
    </Card>
  );
}

function UnknownPartBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const type = stringPartValue(part.type) || "unknown";
  const extractedText = partText(part).trim();
  const diff = stringPartValue(part.diff) || stringPartValue(part.patch);
  if (extractedText) return <MarkdownBlock text={extractedText} muted={type === "reasoning"} />;
  return (
    <Card className="event-card unknown-part-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Additional message event</Text>
          <Text size="xs" c="dimmed">Type: {type}</Text>
        </Box>
        <Badge color="gray" variant="light">raw</Badge>
      </Group>
      {diff && (
        <details className="tool-output" open>
          <summary>Diff</summary>
          <Code block>{truncateText(diff, 6000)}</Code>
        </details>
      )}
      <details className="tool-output">
        <summary>Details</summary>
        <Code block>{truncateText(formatJSON(redactMessagePart(part)), 6000)}</Code>
      </details>
    </Card>
  );
}

function partKey(part: MessageBundle["parts"][number], index: number) {
  return stringPartValue(part.id) || `part_${index}`;
}

function toolTitle(tool: string, input: Record<string, unknown>) {
  if (tool === "read") return `Read ${shortPath(stringPartValue(input.filePath))}`;
  if (tool === "apply_patch") return "Edited files";
  if (tool === "bash") return stringPartValue(input.description) || truncateText(stringPartValue(input.command), 90);
  if (tool === "todowrite") return "Updated task list";
  if (tool === "skill") return `Loaded ${stringPartValue(input.name) || "skill"}`;
  if (tool === "task") return stringPartValue(input.description) || "Ran subagent task";
  return `Used ${tool}`;
}

function shortPath(path: string) {
  if (!path) return "file";
  const marker = "/code-mirror/";
  const markerIndex = path.indexOf(marker);
  if (markerIndex >= 0) return path.slice(markerIndex + marker.length);
  return path.split("/").filter(Boolean).slice(-3).join("/") || path;
}

function isElementNearBottom(element: HTMLElement | null, threshold = 120) {
  if (!element) return true;
  return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function redactMessagePart(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactMessagePart);
  if (!isObject(value)) return value;
  const redacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (/password|passwd|secret|token|api[_-]?key|authorization|credential/i.test(key)) {
      redacted[key] = typeof item === "string" ? `[redacted, ${item.length} chars]` : "[redacted]";
      continue;
    }
    if (key === "reasoningEncryptedContent") {
      redacted[key] = typeof item === "string" ? `[redacted encrypted reasoning, ${item.length} chars]` : "[redacted encrypted reasoning]";
      continue;
    }
    redacted[key] = redactMessagePart(item);
  }
  return redacted;
}
