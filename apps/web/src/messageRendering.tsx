import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Anchor, Badge, Box, Button, Card, Code, Group, Modal, Progress, Stack, Text, UnstyledButton } from "@mantine/core";
import { IconCheck, IconChevronRight, IconCircleDashed, IconDownload, IconMessage, IconRobot, IconX } from "@tabler/icons-react";
import { MessageBundle, attachmentPreviewURL, attachmentTokenPreviewURL, attachmentDownloadURL, isAttachmentImage, type CodeMirrorAttachmentEnvelope } from "./api";
import { extractAttachmentEnvelopes, formatAttachmentSize } from "./attachmentTokens";
import { formatTokenCount } from "./contextUsage";
import { booleanPartValue, formatCompletedTime, formatJSON, formattedPartValue, normalizeTokens, numberValue, optionalNumberValue, partText, safeParts, shortPath, shortSessionID, stringPartValue, tokenTotal, toolTitle, truncateText } from "./messageUtils";
import { useConsoleContext } from "./ConsoleContext";
import { useSubAgentMessages } from "./useSubAgentMessages";
import type { RegisterSubAgentMessageListener } from "./useSubAgentMessages";
import { subAgentMessageListenerKey } from "./messagePartLookup";
import { toolDetailPath, subAgentPath } from "./routes";
import { MessageBlobViewer, extractMessageBlobEntries, type MessageBlobLocation } from "./MessageBlobViewer";
import { SubAgentMessageView } from "./SubAgentMessageView";
import { ToolDetailContent } from "./ToolDetailContent";

export type { SubAgentMessageListener, RegisterSubAgentMessageListener } from "./useSubAgentMessages";
export { subAgentMessageListenerKey };

// Every tool call collapses to a one-line summary and batches with its
// neighbors like Codex. Exclusions keep their own blocks: `task` opens the
// interactive sub-agent view, and the upload tools render attachment cards.
const NON_COMPACT_TOOL_NAMES = new Set(["task", "upload_local_file", "code-mirror_upload_local_file"]);

export function messageBlocks(message: MessageBundle, deviceId: string, projectId: string, projectPath: string, registerSubAgentMessageListener: RegisterSubAgentMessageListener, sessionId = "") {
  return messageGroupSegments([message], deviceId, projectId, projectPath, true, registerSubAgentMessageListener, sessionId).map((segment) => segment.node);
}

type MessagePartItem = { messageId: string; part: MessageBundle["parts"][number]; completedTime: string };

// A run of bash/read/write/grep calls collapses into one batch card. Runs span
// the messages of one assistant group, because agent transcripts usually carry
// a single tool call per assistant message; any visible non-tool part ends the
// run so text and other cards keep their position.
export function messageGroupSegments(messages: MessageBundle[], deviceId: string, projectId: string, projectPath: string, allowSubAgentModal: boolean, registerSubAgentMessageListener: RegisterSubAgentMessageListener | undefined, sessionId = "") {
  const items: MessagePartItem[] = [];
  for (const message of messages) {
    const completedTime = formatCompletedTime(message.info.completedTime);
    for (const part of safeParts(message)) items.push({ messageId: message.info.id, part, completedTime });
  }
  const segments: Array<{ messageId: string; node: React.ReactNode }> = [];
  let batch: Array<MessagePartItem & { index: number }> = [];
  const render = (item: MessagePartItem, index: number, detailsExpanded = false) => renderPartBlock(item.part, index, deviceId, projectId, projectPath, allowSubAgentModal, registerSubAgentMessageListener, item.messageId, sessionId, item.completedTime, detailsExpanded);
  const flushBatch = () => {
    if (batch.length === 1) segments.push({ messageId: batch[0].messageId, node: render(batch[0], batch[0].index) });
    // Batch contents open already expanded: the batch itself is the single
    // collapse boundary, and each entry can still be collapsed individually.
    if (batch.length > 1) segments.push({ messageId: batch[0].messageId, node: <ToolBatchBlock key={`batch_${partKey(batch[0].part, batch[0].index)}`} entries={batch.map((entry) => ({ index: entry.index, part: entry.part, node: render(entry, entry.index, true) }))} /> });
    batch = [];
  };
  items.forEach((item, index) => {
    const type = stringPartValue(item.part.type);
    if (isBatchableToolPart(item.part)) {
      batch.push({ ...item, index });
      return;
    }
    // Parts that render nothing, such as step markers or empty reasoning, do
    // not visually separate two runs and therefore keep a batch together.
    if (rendersNoBlock(item.part)) return;
    // A clean step finish between two compact calls is noise inside a batch, so
    // it is dropped there; failed steps stay visible and end the run.
    if (type === "step-finish" && stringPartValue(item.part.reason) !== "error" && nextVisiblePartIsBatchedTool(items, index + 1)) return;
    flushBatch();
    segments.push({ messageId: item.messageId, node: render(item, index) });
  });
  flushBatch();
  return segments;
}

function rendersNoBlock(part: MessageBundle["parts"][number]) {
  const type = stringPartValue(part.type);
  if (type === "step-start" || type === "snapshot") return true;
  if ((type === "reasoning" || type === "text") && !partText(part).trim()) return true;
  return false;
}

function isBatchableToolPart(part: MessageBundle["parts"][number]) {
  return stringPartValue(part.type) === "tool" && !NON_COMPACT_TOOL_NAMES.has(stringPartValue(part.tool));
}

function nextVisiblePartIsBatchedTool(items: MessagePartItem[], start: number) {
  for (let index = start; index < items.length; index++) {
    const part = items[index].part;
    if (rendersNoBlock(part)) continue;
    return isBatchableToolPart(part);
  }
  return false;
}

function renderPartBlock(part: MessageBundle["parts"][number], index: number, deviceId: string, projectId: string, projectPath: string, allowSubAgentModal: boolean, registerSubAgentMessageListener: RegisterSubAgentMessageListener | undefined, messageId: string, sessionId: string, completedTime = "", compactDetailsExpanded = false) {
  const type = stringPartValue(part.type);
  if (type === "step-start") return null;
  if (type === "reasoning" && !partText(part).trim()) return null;
  if (type === "step-finish") return <StepFinishBlock key={partKey(part, index)} part={part} completedTime={completedTime} />;
  if (type === "patch") return <BlobAwarePart key={partKey(part, index)} part={part} content={<PatchBlock part={part} />} deviceId={deviceId} projectPath={projectPath} sessionId={sessionId} messageId={messageId} />;
  if (type === "tool") {
    const tool = stringPartValue(part.tool);
    const subAgentSessionId = subAgentTaskSessionId(part);
    if (allowSubAgentModal && tool === "task" && subAgentSessionId) {
      return <SubAgentTaskBlock key={partKey(part, index)} deviceId={deviceId} projectId={projectId} part={part} projectPath={projectPath} registerSubAgentMessageListener={registerSubAgentMessageListener} messageId={messageId} parentSessionId={sessionId} />;
    }
     return <ToolBlock key={partKey(part, index)} deviceId={deviceId} projectId={projectId} projectPath={projectPath} part={part} messageId={messageId} sessionId={sessionId} defaultCompactExpanded={compactDetailsExpanded} />;
  }
  if (type === "file") return <FileBlock key={partKey(part, index)} deviceId={deviceId} part={part} />;
  if (type === "subtask") return <SubtaskBlock key={partKey(part, index)} part={part} />;
  if (type === "agent") return <AgentBlock key={partKey(part, index)} part={part} />;
  if (type === "retry") return <RetryBlock key={partKey(part, index)} part={part} />;
  if (type === "pi-error") return <PiErrorBlock key={partKey(part, index)} part={part} />;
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

function ToolBlock({ deviceId, projectId, projectPath, part, messageId, sessionId, defaultCompactExpanded = false }: { deviceId: string; projectId: string; projectPath: string; part: MessageBundle["parts"][number]; messageId: string; sessionId: string; defaultCompactExpanded?: boolean }) {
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

  if (!NON_COMPACT_TOOL_NAMES.has(tool)) {
    return (
      <CompactToolCard
        failed={failed}
        hasDetails={hasDetails}
        input={input}
        location={{ deviceId, projectId, projectPath, sessionId, messageId, partId }}
        metadata={blobSource}
        output={output}
        status={status}
        title={title}
        tool={tool}
        defaultExpanded={defaultCompactExpanded}
      />
    );
  }

  return (
    <>
      <Card className="tool-card" withBorder>
        <Group justify="space-between" gap="xs" wrap="nowrap">
            <Box miw={0}>
                <Text fw={700} size="sm" lineClamp={2} title={title}>{title}</Text>
            <Text size="xs" c="dimmed">{tool}</Text>
          </Box>
            <Group gap="xs" wrap="nowrap" style={{ flexShrink: 0 }}>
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

// One collapsed row for a run of adjacent tool calls. Expanding it shows the
// individual cards with their details already open; each entry can still be
// collapsed on its own.
function ToolBatchBlock({ entries }: { entries: { index: number; part: MessageBundle["parts"][number]; node: React.ReactNode }[] }) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const toolCounts = new Map<string, number>();
  let failed = false;
  let running = false;
  for (const entry of entries) {
    const tool = stringPartValue(entry.part.tool) || "tool";
    toolCounts.set(tool, (toolCounts.get(tool) || 0) + 1);
    const state = isObject(entry.part.state) ? entry.part.state : {};
    const status = stringPartValue(state.status) || "completed";
    failed = failed || status === "failed" || status === "error";
    running = running || status === "running";
  }
  const statusLabel = failed ? "failed" : running ? "running" : "completed";
  const breakdown = [...toolCounts.entries()].map(([tool, count]) => `${tool} ×${count}`).join(" · ");
  const label = `${entries.length} tool calls`;

  return (
    <Card className="tool-card tool-batch-card" withBorder>
      <UnstyledButton
        type="button"
        className="tool-card-summary"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-controls={expanded ? bodyId : undefined}
        aria-label={expanded ? `Collapse ${label}` : `Expand ${label}`}
      >
        <IconChevronRight aria-hidden="true" className={expanded ? "tool-card-chevron is-expanded" : "tool-card-chevron"} size={14} stroke={2.2} />
        <Box component="span" className="tool-card-summary-text" miw={0}>
          <Text component="span" fw={700} size="sm" lineClamp={1}>{label}</Text>
          <Text component="span" size="xs" c="dimmed" lineClamp={1} title={breakdown}>{breakdown}</Text>
        </Box>
        <Badge component="span" color={failed ? "red" : "green"} variant="light">{statusLabel}</Badge>
      </UnstyledButton>
      {expanded && (
        <Stack gap="xs" className="tool-batch-list" id={bodyId}>
          {entries.map((entry) => entry.node)}
        </Stack>
      )}
    </Card>
  );
}

// Codex-style compact tool card: a one-line summary that stays collapsed until
// the reader expands it. Mobile taps keep opening the detail route instead,
// which is the existing small-screen behavior.
function CompactToolCard({ failed, hasDetails, input, location, metadata, output, status, title, tool, defaultExpanded = false }: { failed: boolean; hasDetails: boolean; input: Record<string, unknown>; location: MessageBlobLocation & { projectId: string }; metadata: Record<string, unknown>; output: string; status: string; title: string; tool: string; defaultExpanded?: boolean }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const { isMobileConsole } = useConsoleContext();
  const navigate = useNavigate();
  const bodyId = useId();
  const navigatesToDetail = isMobileConsole && Boolean(location.deviceId && location.projectId && location.sessionId && location.messageId && location.partId);

  const handleToggle = () => {
    if (navigatesToDetail) {
      navigate(toolDetailPath(location.deviceId, location.projectId, location.sessionId, location.messageId, location.partId));
      return;
    }
    setExpanded((value) => !value);
  };

  const summary = (
    <>
      {hasDetails && !navigatesToDetail && (
        <IconChevronRight aria-hidden="true" className={expanded ? "tool-card-chevron is-expanded" : "tool-card-chevron"} size={14} stroke={2.2} />
      )}
      <Box component="span" className="tool-card-summary-text" miw={0}>
        <Text component="span" fw={700} size="sm" lineClamp={1} title={title}>{title}</Text>
        <Text component="span" size="xs" c="dimmed">{tool}</Text>
      </Box>
      <Badge component="span" color={failed ? "red" : "green"} variant="light">{status}</Badge>
    </>
  );

  return (
    <Card className="tool-card tool-card-compact" withBorder>
      {hasDetails ? (
        <UnstyledButton
          type="button"
          className="tool-card-summary"
          onClick={handleToggle}
          aria-expanded={navigatesToDetail ? undefined : expanded}
          aria-controls={!navigatesToDetail && expanded ? bodyId : undefined}
          aria-label={navigatesToDetail ? `Open ${title} details` : expanded ? `Collapse ${title}` : `Expand ${title}`}
        >
          {summary}
        </UnstyledButton>
      ) : (
        <Box className="tool-card-summary tool-card-summary-static">{summary}</Box>
      )}
      {expanded && !navigatesToDetail && (
        <Box className="tool-card-expanded" id={bodyId}>
          <ToolDetailContent input={input} output={output} status={status} tool={tool} showHeader={false}>
            <MessageBlobViewer metadata={metadata} location={location} rootLabel="" />
          </ToolDetailContent>
        </Box>
      )}
    </Card>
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
    return (
        <Modal opened={opened} onClose={onClose} title={title} size="xl" centered closeButtonProps={{ "aria-label": `Close ${title} details` }}>
            <ToolDetailContent input={input} output={output} status={status} tool={tool}>
                {location && <MessageBlobViewer metadata={metadata} location={location} rootLabel={rootLabel} />}
            </ToolDetailContent>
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
            <span className={`sub-agent-status-icon ${statusClass}`} aria-hidden="true">
              <StatusIcon size={12} stroke={2.2} />
            </span>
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
        <SubAgentMessageView
          error={error}
          loading={loading}
          messages={subMessages}
          renderBlocks={(messages) => messageGroupSegments(messages, deviceId, projectId, projectPath, false, undefined, sessionId || "")}
          sessionId={sessionId}
          status={{ label: statusLabel, tone: failed ? "failed" : completed ? "completed" : "running" }}
          viewportClassName="sub-agent-modal-viewport"
          viewportRef={subAgentViewportRef}
        />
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

function StepFinishBlock({ part, completedTime }: { part: MessageBundle["parts"][number]; completedTime: string }) {
  const reason = stringPartValue(part.reason) || "completed";
  const tokens = normalizeTokens(part.tokens);
  const total = tokenTotal(tokens);
  const cost = optionalNumberValue(part.cost);
  const failed = reason === "error";
  const tokenDetail = total > 0 ? `${formatTokenCount(total)} context tokens` : "token usage unavailable";
  const completedLabel = completedTime ? ` · ${completedTime}` : "";
  if (!failed) {
    return (
      <Box className="step-meta-row">
        <Text size="xs" c="dimmed">
          {stepReasonLabel(reason)}
          {total > 0 ? ` · ${tokenDetail}` : ""}
          {cost !== undefined && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}
          {completedLabel}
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
            {completedLabel}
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

// PiErrorBlock 展示 pi 助手回复的终态失败或截断。reason 为 error 时表示生成
// 失败，为 length 时表示模型在完成前停止；两种都只展示 bridge 提供的有限文本。
function PiErrorBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const truncated = stringPartValue(part.reason) === "length";
  const message = stringPartValue(part.message);
  const detail = message || (truncated ? "The model stopped before finishing the response" : "Pi reported an error before completing the response");
  return (
    <Card className={`event-card pi-error-card${truncated ? " pi-error-card-warning" : ""}`} withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">{truncated ? "Response truncated" : "Response failed"}</Text>
          <Text size="xs" c="dimmed" className="pi-error-detail">{detail}</Text>
        </Box>
        <Badge color={truncated ? "orange" : "red"} variant="light">{truncated ? "length" : "error"}</Badge>
      </Group>
    </Card>
  );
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
