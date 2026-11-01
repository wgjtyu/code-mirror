import { useId, useState } from "react";
import { useNavigate } from "react-router";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Anchor, Badge, Box, Button, Card, Code, Group, Modal, Progress, Stack, Text, UnstyledButton } from "@mantine/core";
import { IconCheck, IconChevronRight, IconChevronUp, IconCircleDashed, IconDownload, IconMessage, IconRobot, IconX } from "@tabler/icons-react";
import { MessageBundle } from "./api";
import { formatTokenCount } from "./contextUsage";
import { booleanPartValue, formatCompletedTime, formatJSON, formattedPartValue, normalizeTokens, numberValue, optionalNumberValue, partText, safeParts, shortPath, shortSessionID, stringPartValue, tokenTotal, toolTitle, truncateText } from "./messageUtils";
import { useConsoleContext } from "./ConsoleContext";
import { thinkingDetailPath, toolDetailPath } from "./routes";
import { ThinkingDetailContent } from "./ThinkingDetailContent";
import { ToolDetailContent } from "./ToolDetailContent";


// Every tool call collapses to a one-line summary and batches with its
// neighbors like Codex. Exclusions keep their own blocks: `task` opens the
// interactive sub-agent view, and the upload tools render attachment cards.
const NON_COMPACT_TOOL_NAMES = new Set(["task", "upload_local_file", "code-mirror_upload_local_file"]);

export function messageBlocks(message: MessageBundle, deviceId: string, projectId: string, projectPath: string, sessionId = "") {
  return messageGroupSegments([message], deviceId, projectId, projectPath, sessionId).map((segment) => segment.node);
}

type MessagePartItem = { messageId: string; part: MessageBundle["parts"][number]; completedTime: string };

// A run of tool calls and visible thinking collapses into one batch card.
// Runs span the messages of one assistant group, because agent transcripts
// usually carry a single tool call per assistant message; any visible non-batch
// part ends the run so text and other cards keep their position.
type ToolLocation = { deviceId: string; projectPath: string; sessionId: string; messageId: string; partId: string };

function ImagePreviewPlaceholder() { return null; }

export function messageGroupSegments(messages: MessageBundle[], deviceId: string, projectId: string, projectPath: string, sessionId = "", streamingMessageId = "") {
  const items: MessagePartItem[] = [];
  for (const message of messages) {
    const completedTime = formatCompletedTime(message.info.completedTime);
    for (const part of safeParts(message)) items.push({ messageId: message.info.id, part, completedTime });
  }
  // 只有当前流式消息的最后一个可见部分仍在生成，用于 thinking 的 live 状态。
  const lastVisibleIndex = items.reduce((last, item, index) => rendersNoBlock(item.part) ? last : index, -1);
  const segments: Array<{ messageId: string; node: React.ReactNode }> = [];
  let batch: Array<MessagePartItem & { index: number }> = [];
  const isActivePart = (item: MessagePartItem, index: number) => streamingMessageId !== "" && item.messageId === streamingMessageId && index === lastVisibleIndex;
  const render = (item: MessagePartItem, index: number) => renderPartBlock(
    item.part,
    index,
    deviceId,
    projectId,
    projectPath,
    item.messageId,
    sessionId,
    item.completedTime,
    isActivePart(item, index),
  );
  const flushBatch = () => {
    if (batch.length === 1) segments.push({ messageId: batch[0].messageId, node: render(batch[0], batch[0].index) });
    // Batch contents are one-line rows. Each row opens its own detail view.
    if (batch.length > 1) {
      const entries = batch.map((entry) => ({ part: entry.part, node: render(entry, entry.index) }));
      segments.push({ messageId: batch[0].messageId, node: <ToolBatchBlock key={`batch_${partKey(batch[0].part, batch[0].index)}`} entries={entries} /> });
    }
    batch = [];
  };
  items.forEach((item, index) => {
    const type = stringPartValue(item.part.type);
    if (isBatchablePart(item.part)) {
      batch.push({ ...item, index });
      return;
    }
    // Parts that render nothing, such as step markers or empty reasoning, do
    // not visually separate two runs and therefore keep a batch together.
    if (rendersNoBlock(item.part)) return;
    // A clean step finish between two compact calls is noise inside a batch, so
    // it is dropped there; failed steps stay visible and end the run.
    if (type === "step-finish" && stringPartValue(item.part.reason) !== "error" && nextVisiblePartIsBatchable(items, index + 1)) return;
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

function isBatchablePart(part: MessageBundle["parts"][number]) {
  const type = stringPartValue(part.type);
  // thinking 与工具调用同组展示；正文、步骤和其他事件仍然切断批次。
  if (isThinkingPart(part)) return Boolean(partText(part).trim());
  return type === "tool" && !NON_COMPACT_TOOL_NAMES.has(stringPartValue(part.tool));
}

function isThinkingPart(part: MessageBundle["parts"][number]) {
  return stringPartValue(part.type) === "reasoning";
}

function nextVisiblePartIsBatchable(items: MessagePartItem[], start: number) {
  for (let index = start; index < items.length; index++) {
    const part = items[index].part;
    if (rendersNoBlock(part)) continue;
    return isBatchablePart(part);
  }
  return false;
}

function renderPartBlock(part: MessageBundle["parts"][number], index: number, deviceId: string, projectId: string, projectPath: string, messageId: string, sessionId: string, completedTime = "", activeReasoning = false) {
  const type = stringPartValue(part.type);
  if (type === "step-start") return null;
  if (type === "reasoning") {
    const thinking = partText(part);
    return thinking.trim() ? <ThinkingBlock key={partKey(part, index)} active={activeReasoning} deviceId={deviceId} messageId={messageId} partId={stringPartValue(part.id)} projectId={projectId} sessionId={sessionId} text={thinking} /> : null;
  }
  if (type === "step-finish") return <StepFinishBlock key={partKey(part, index)} part={part} completedTime={completedTime} />;
  if (type === "patch") return <PatchBlock key={partKey(part, index)} part={part} />;
  if (type === "tool") {
    return <ToolBlock key={partKey(part, index)} deviceId={deviceId} projectId={projectId} projectPath={projectPath} part={part} messageId={messageId} sessionId={sessionId} />;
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
  return <UnknownPartBlock key={partKey(part, index)} part={part} />;
}

function MarkdownBlock({ text, muted = false }: { text: string; muted?: boolean }) {
  return (
    <Box className={muted ? "markdown-content reasoning-text" : "markdown-content"}>
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </Box>
  );
}

/**
 * thinking 与工具调用保持同样的单行入口。桌面端在弹窗中展示完整内容，手机端
 * 跳转到独立的 thinking 详情页。
 */
function ThinkingBlock({ active, deviceId, messageId, partId, projectId, sessionId, text }: { active: boolean; deviceId: string; messageId: string; partId: string; projectId: string; sessionId: string; text: string }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { isMobileConsole } = useConsoleContext();
  const navigate = useNavigate();
  const navigatesToDetail = isMobileConsole && Boolean(deviceId && projectId && sessionId && messageId && partId);

  const handleOpen = () => {
    if (navigatesToDetail) {
      navigate(thinkingDetailPath(deviceId, projectId, sessionId, messageId, partId));
      return;
    }
    setDetailsOpen(true);
  };

  return (
    <>
      <Card className="tool-card tool-card-compact thinking-card" withBorder>
        <UnstyledButton
          type="button"
          className="tool-card-summary"
          onClick={handleOpen}
          aria-haspopup={navigatesToDetail ? undefined : "dialog"}
          aria-label="Open thinking details"
        >
          <Box component="span" className="tool-card-summary-text">
            <Text component="span" fw={700} size="sm">Thinking</Text>
          </Box>
          <Badge component="span" color={active ? "blue" : "gray"} variant="light">{active ? "live" : "complete"}</Badge>
        </UnstyledButton>
      </Card>
      {!navigatesToDetail && (
        <Modal
          opened={detailsOpen}
          onClose={() => setDetailsOpen(false)}
          title="Thinking"
          size="xl"
          centered
          classNames={{ body: "thinking-detail-modal-body" }}
        >
          <ThinkingDetailContent text={text} />
        </Modal>
      )}
    </>
  );
}

function ToolBlock({ deviceId, projectId, projectPath, part, messageId, sessionId }: { deviceId: string; projectId: string; projectPath: string; part: MessageBundle["parts"][number]; messageId: string; sessionId: string }) {
  const tool = stringPartValue(part.tool) || "tool";
  const state = isObject(part.state) ? part.state : {};
  const status = stringPartValue(state.status) || "completed";
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const rawOutput = state.output ?? part.output;
  const output = formattedPartValue(rawOutput);
  const title = toolRowTitle(tool, stringPartValue(state.title), input);
  const failed = status === "failed" || status === "error";
  const hasDetails = Boolean(output) || Object.keys(input).length > 0;
  const partId = stringPartValue(part.id);

  return (
    <CompactToolCard
      failed={failed}
      hasDetails={hasDetails}
      input={input}
      location={{ deviceId, projectId, projectPath, sessionId, messageId, partId }}
      output={output}
      status={status}
      title={title}
      tool={tool}
    />
  );
}

// One row for a run of adjacent tool calls and thinking. Expanding the batch
// reveals one-line rows; clicking any row opens its own detail view.
function ToolBatchBlock({ entries }: { entries: { part: MessageBundle["parts"][number]; node: React.ReactNode }[] }) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const entryCounts = new Map<string, number>();
  let failed = false;
  let running = false;
  let toolCount = 0;
  let thinkingCount = 0;
  for (const entry of entries) {
    const thinkingEntry = isThinkingPart(entry.part);
    const entryLabel = thinkingEntry ? "thinking" : stringPartValue(entry.part.tool) || "tool";
    entryCounts.set(entryLabel, (entryCounts.get(entryLabel) || 0) + 1);
    if (thinkingEntry) {
      thinkingCount++;
      continue;
    }
    toolCount++;
    const state = isObject(entry.part.state) ? entry.part.state : {};
    const status = stringPartValue(state.status) || "completed";
    failed = failed || status === "failed" || status === "error";
    running = running || status === "running";
  }
  const statusLabel = failed ? "failed" : running ? "running" : "completed";
  const breakdown = [...entryCounts.entries()].map(([entryLabel, count]) => `${entryLabel} ×${count}`).join(" · ");
  const label = batchLabel(toolCount, thinkingCount);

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
        <Box component="span" className="tool-batch-summary-text" miw={0} title={`${label} · ${breakdown}`}>
          <Text component="span" fw={700} size="sm" className="tool-batch-summary-label">{label}</Text>
          <Text component="span" size="xs" c="dimmed" className="tool-batch-summary-breakdown">{breakdown}</Text>
        </Box>
        <Badge component="span" color={failed ? "red" : "green"} variant="light">{statusLabel}</Badge>
      </UnstyledButton>
      {expanded && (
        <Box className="tool-batch-list" id={bodyId}>
          <Box className="tool-batch-collapse">
            <UnstyledButton
              type="button"
              className="tool-batch-collapse-button"
              onClick={() => setExpanded(false)}
              aria-label={`Collapse ${label} list`}
            >
              <IconChevronUp aria-hidden="true" size={12} stroke={2.2} />
              Collapse
            </UnstyledButton>
          </Box>
          <Stack gap={0}>
            {entries.map((entry) => entry.node)}
          </Stack>
        </Box>
      )}
    </Card>
  );
}

function batchLabel(toolCount: number, thinkingCount: number) {
  if (thinkingCount === 0) return `${toolCount} tool calls`;
  if (toolCount === 0) return `${thinkingCount} thinking`;
  return `${toolCount} ${toolCount === 1 ? "tool call" : "tool calls"} + ${thinkingCount} thinking`;
}

// 工具行只保留一行可识别的摘要：bash 显示命令，read/write/edit 补齐工具
// 前缀，其他工具沿用已有标题。
const TOOL_ROW_PREFIXES: Record<string, string> = { read: "Read", write: "Write", edit: "Edit" };

function toolRowTitle(tool: string, stateTitle: string, input: Record<string, unknown>) {
  const baseTitle = tool === "bash"
    ? truncateText(stringPartValue(input.command), 90) || stateTitle || toolTitle(tool, input)
    : stateTitle || toolTitle(tool, input);
  const prefix = TOOL_ROW_PREFIXES[tool];
  if (!prefix) return baseTitle;
  const trimmed = baseTitle.trim();
  if (!trimmed) return prefix;
  const lower = trimmed.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lower === lowerPrefix || lower.startsWith(`${lowerPrefix} `)) return trimmed;
  return `${prefix} ${trimmed}`;
}

// One-line tool row. Desktop clicks open a modal; mobile clicks open the tool
// detail route.
function CompactToolCard({ failed, hasDetails, input, location, output, status, title, tool }: { failed: boolean; hasDetails: boolean; input: Record<string, unknown>; location: ToolLocation & { projectId: string }; output: string; status: string; title: string; tool: string }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { isMobileConsole } = useConsoleContext();
  const navigate = useNavigate();
  const navigatesToDetail = isMobileConsole && Boolean(location.deviceId && location.projectId && location.sessionId && location.messageId && location.partId);

  const handleOpen = () => {
    if (navigatesToDetail) {
      navigate(toolDetailPath(location.deviceId, location.projectId, location.sessionId, location.messageId, location.partId));
      return;
    }
    setDetailsOpen(true);
  };

  const summary = (
    <>
      <Box component="span" className="tool-card-summary-text" miw={0}>
        <Text component="span" fw={700} size="sm" lineClamp={1} title={title}>{title}</Text>
      </Box>
      <Badge component="span" color={failed ? "red" : "green"} variant="light">{status}</Badge>
    </>
  );

  return (
    <>
      <Card className="tool-card tool-card-compact" withBorder>
        {hasDetails ? (
          <UnstyledButton
            type="button"
            className="tool-card-summary"
            onClick={handleOpen}
            aria-haspopup={navigatesToDetail ? undefined : "dialog"}
            aria-label={`Open ${title} details`}
          >
            {summary}
          </UnstyledButton>
        ) : (
          <Box className="tool-card-summary tool-card-summary-static">{summary}</Box>
        )}
      </Card>
      {!navigatesToDetail && (
        <ToolDetailsModal
          input={input}
          opened={detailsOpen}
          onClose={() => setDetailsOpen(false)}
          output={output}
          status={status}
          title={title}
          tool={tool}
        />
      )}
    </>
  );
}

type ImagePreviewProps = { filename: string; sizeLabel?: string; previewURL: string; downloadHref?: string; nested?: boolean };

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

function ToolDetailsModal({ input, opened, onClose, output, status, title, tool }: { input: Record<string, unknown>; opened: boolean; onClose: () => void; output: string; status: string; title: string; tool: string }) {
    return (
        <Modal opened={opened} onClose={onClose} title={title} size="xl" centered classNames={{ body: "tool-detail-modal-body" }} closeButtonProps={{ "aria-label": `Close ${title} details` }}>
            <ToolDetailContent input={input} output={output} status={status} tool={tool} showHeader={false} />
        </Modal>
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
    if (isDataImage) {
      return (
        <ImagePreview
          filename={filename}
          previewURL={url}
          downloadHref={url}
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
  const summary = stringPartValue(part.summary).trim();
  const tokensBefore = numberValue(part.tokensBefore);
  const automatic = booleanPartValue(part.auto) === true ? "Automatic" : "Manual";
  const overflow = booleanPartValue(part.overflow) === true ? " · context overflow" : "";
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  // 旧版 OpenCode 压缩事件只有标记，没有摘要，保持原有卡片。
  if (!summary) return <EventBlock title={`${automatic} compaction`} detail={`Conversation context compacted${overflow}`} badge="compact" color="blue" />;
  const detail = tokensBefore > 0 ? `Earlier context summarized from ${formatTokenCount(tokensBefore)} tokens` : "Earlier context summarized";
  return (
    <Card className="event-card compaction-card" withBorder>
      <UnstyledButton
        type="button"
        className="tool-card-summary"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-controls={expanded ? bodyId : undefined}
        aria-label={expanded ? "Collapse compaction summary" : "Expand compaction summary"}
      >
        <IconChevronRight aria-hidden="true" className={expanded ? "tool-card-chevron is-expanded" : "tool-card-chevron"} size={14} stroke={2.2} />
        <Box component="span" className="tool-card-summary-text" miw={0}>
          <Text component="span" fw={700} size="sm">Context compacted</Text>
          <Text component="span" size="xs" c="dimmed">{detail}</Text>
        </Box>
        <Badge component="span" color="blue" variant="light">summary</Badge>
      </UnstyledButton>
      {expanded && (
        <Box className="markdown-content compaction-summary-content" id={bodyId} mt="xs">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{summary}</ReactMarkdown>
        </Box>
      )}
    </Card>
  );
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
