import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Alert, Badge, Box, Button, Card, Code, Group, Loader, Modal, Progress, Stack, Text } from "@mantine/core";
import { MessageBundle, attachmentPreviewURL, opencode } from "./api";
import { formatTokenCount } from "./contextUsage";
import { getCachedSessionMessages } from "./messageCacheDb";
import { mergeMessageBundles, removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";
import { booleanPartValue, formatJSON, formattedPartValue, messageTimeValue, normalizeTokens, numberValue, optionalNumberValue, partText, redactMessagePart, safeParts, shortSessionID, stringPartValue, tokenTotal, truncateText } from "./messageUtils";
import { useWebStore } from "./store";
import { OpencodeEvent } from "./useOpencodeEvents";

export type SubAgentMessageListener = (event: OpencodeEvent) => void;
export type RegisterSubAgentMessageListener = (deviceId: string, sessionId: string, listener: SubAgentMessageListener) => () => void;

export function messageBlocks(message: MessageBundle, deviceId: string, projectPath: string, registerSubAgentMessageListener: RegisterSubAgentMessageListener) {
  return safeParts(message).map((part, index) => renderPartBlock(part, index, deviceId, projectPath, true, registerSubAgentMessageListener)).filter(Boolean);
}

function renderPartBlock(part: MessageBundle["parts"][number], index: number, deviceId: string, projectPath: string, allowSubAgentModal: boolean, registerSubAgentMessageListener?: RegisterSubAgentMessageListener) {
  const type = stringPartValue(part.type);
  if (type === "step-start") return null;
  if (type === "reasoning" && !partText(part).trim()) return null;
  if (type === "step-finish") return <StepFinishBlock key={partKey(part, index)} part={part} />;
  if (type === "patch") return <PatchBlock key={partKey(part, index)} part={part} />;
  if (type === "tool") {
    const tool = stringPartValue(part.tool);
    const subAgentSessionId = subAgentTaskSessionId(part);
    if (allowSubAgentModal && tool === "task" && subAgentSessionId) {
      return <SubAgentTaskBlock key={partKey(part, index)} deviceId={deviceId} part={part} projectPath={projectPath} registerSubAgentMessageListener={registerSubAgentMessageListener} />;
    }
    return <ToolBlock key={partKey(part, index)} part={part} />;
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
  return <UnknownPartBlock key={partKey(part, index)} part={part} />;
}

function MarkdownBlock({ text, muted = false }: { text: string; muted?: boolean }) {
  return (
    <Box className={muted ? "markdown-content reasoning-text" : "markdown-content"}>
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </Box>
  );
}

function ToolBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const tool = stringPartValue(part.tool) || "tool";
  const state = isObject(part.state) ? part.state : {};
  const status = stringPartValue(state.status) || "completed";
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const output = formattedPartValue(state.output ?? part.output);
  const title = stringPartValue(state.title) || toolTitle(tool, input);
  const failed = status === "failed" || status === "error";
  const hasDetails = Boolean(output) || Object.keys(input).length > 0;
  const [detailsOpen, setDetailsOpen] = useState(false);

  return (
    <>
      <Card className="tool-card" withBorder>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Box>
            <Text fw={700} size="sm">{title}</Text>
            <Text size="xs" c="dimmed">{tool}</Text>
          </Box>
          <Group gap="xs" wrap="nowrap">
            {hasDetails && <Button size="xs" variant="subtle" color="gray" onClick={() => setDetailsOpen(true)}>Details</Button>}
            <Badge color={failed ? "red" : "green"} variant="light">{status}</Badge>
          </Group>
        </Group>
      </Card>
      <ToolDetailsModal
        input={input}
        opened={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        output={output}
        status={status}
        title={title}
        tool={tool}
      />
    </>
  );
}

function ToolDetailsModal({ input, opened, onClose, output, status, title, tool }: { input: Record<string, unknown>; opened: boolean; onClose: () => void; output: string; status: string; title: string; tool: string }) {
  const hasInput = Object.keys(input).length > 0;
  return (
    <Modal opened={opened} onClose={onClose} title={title} size="xl" centered>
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
      </Stack>
    </Modal>
  );
}

function SubAgentTaskBlock({ deviceId, part, projectPath, registerSubAgentMessageListener }: { deviceId: string; part: MessageBundle["parts"][number]; projectPath: string; registerSubAgentMessageListener?: RegisterSubAgentMessageListener }) {
  const state = isObject(part.state) ? part.state : {};
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const metadata = isObject(state.metadata) ? state.metadata : {};
  const status = stringPartValue(state.status) || "running";
  const output = formattedPartValue(state.output ?? part.output);
  const title = stringPartValue(state.title) || stringPartValue(input.description) || "Sub-agent task";
  const subagentType = stringPartValue(input.subagent_type) || stringPartValue(input.subagentType) || "sub-agent";
  const sessionId = subAgentTaskSessionId(part);
  const parentSessionId = stringPartValue(metadata.parentSessionId) || stringPartValue(metadata.parentSessionID) || stringPartValue(metadata.parent_session_id);
  const model = isObject(metadata.model) ? metadata.model : {};
  const modelLabel = [stringPartValue(model.providerID), stringPartValue(model.modelID) || stringPartValue(model.id)].filter(Boolean).join(" / ");
  const failed = status === "failed" || status === "error";
  const completed = status === "completed";
  const [opened, setOpened] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [subMessages, setSubMessages] = useState<MessageBundle[]>([]);
  const subAgentViewportRef = useRef<HTMLDivElement | null>(null);
  const subAgentStickToBottomRef = useRef(true);
  const subAgentScrollFrameRef = useRef<number | null>(null);

  function markSubAgentStickToBottom() {
    subAgentStickToBottomRef.current = isElementNearBottom(subAgentViewportRef.current, 80);
  }

  function scrollSubAgentToBottom() {
    if (subAgentScrollFrameRef.current !== null) window.cancelAnimationFrame(subAgentScrollFrameRef.current);
    subAgentScrollFrameRef.current = window.requestAnimationFrame(() => {
      subAgentScrollFrameRef.current = null;
      const viewport = subAgentViewportRef.current;
      if (viewport) viewport.scrollTop = viewport.scrollHeight;
    });
  }

  async function openMessages() {
    setOpened(true);
    subAgentStickToBottomRef.current = true;
    const requestDeviceId = deviceId || useWebStore.getState().selectedDeviceId;
    if (!requestDeviceId || !sessionId || loading) return;
    const cacheKey = subAgentMessageListenerKey(requestDeviceId, sessionId);
    const runtimeCachedMessages = cacheKey ? useWebStore.getState().messagesBySessionKey[cacheKey] || [] : [];
    if (runtimeCachedMessages.length > 0) setSubMessages(runtimeCachedMessages);
    setLoading(true);
    setError("");
    try {
      if (runtimeCachedMessages.length === 0 && cacheKey) {
        const cachedMessages = await getCachedSessionMessages(cacheKey);
        if (cachedMessages.length > 0) setSubMessages(cachedMessages);
      }
      const data = await opencode<MessageBundle[]>(requestDeviceId, {
        method: "GET",
        path: `/session/${sessionId}/message`,
        query: "cmTail=30",
        projectPath,
      });
      const fetchedMessages = normalizeSubAgentMessages(data);
      markSubAgentStickToBottom();
      setSubMessages((current) => {
        const nextMessages = mergeMessageBundles(current, fetchedMessages);
        if (cacheKey) useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
        return nextMessages;
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const requestDeviceId = deviceId || useWebStore.getState().selectedDeviceId;
    if (!opened || !requestDeviceId || !sessionId || !registerSubAgentMessageListener) return;
    const cacheKey = subAgentMessageListenerKey(requestDeviceId, sessionId);
    const updateSubMessages = (updater: (messages: MessageBundle[]) => MessageBundle[]) => {
      markSubAgentStickToBottom();
      setSubMessages((current) => {
        const nextMessages = updater(current);
        if (cacheKey) useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
        return nextMessages;
      });
    };
    return registerSubAgentMessageListener(requestDeviceId, sessionId, (event) => {
      if (event.type === "message.updated" && event.messageInfo) {
        updateSubMessages((current) => upsertMessageInfo(current, event.messageInfo!));
        return;
      }
      if (event.type === "message.part.updated" && event.part) {
        updateSubMessages((current) => upsertMessagePart(current, normalizedSubAgentMessagePart(event), event.delta));
        return;
      }
      if (event.type === "message.part.removed" && event.messageID && event.partID) {
        updateSubMessages((current) => removeMessagePart(current, event.messageID!, event.partID!));
        return;
      }
      if (event.type === "message.removed" && event.messageID) {
        updateSubMessages((current) => current.filter((message) => message.info.id !== event.messageID));
      }
    });
  }, [deviceId, opened, registerSubAgentMessageListener, sessionId]);

  useEffect(() => {
    if (opened && subAgentStickToBottomRef.current) scrollSubAgentToBottom();
  }, [opened, subMessages]);

  useEffect(() => () => {
    if (subAgentScrollFrameRef.current !== null) window.cancelAnimationFrame(subAgentScrollFrameRef.current);
  }, []);

  return (
    <Card className="tool-card sub-agent-task-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">{title}</Text>
          <Text size="xs" c="dimmed">{subagentType}{sessionId ? ` · ${shortSessionID(sessionId)}` : ""}</Text>
        </Box>
        <Badge color={failed ? "red" : completed ? "green" : "blue"} variant="light">{status}</Badge>
      </Group>
      <Stack gap={4} mt="xs">
        {modelLabel && <Text size="xs" c="dimmed">Model {modelLabel}</Text>}
        {parentSessionId && <Text size="xs" c="dimmed">Parent {shortSessionID(parentSessionId)}</Text>}
      </Stack>
      {!completed && !failed && <Progress aria-label="Sub-agent task running" animated color="blue" mt="sm" radius="xl" size="xs" striped value={100} />}
      <Group gap="xs" mt="sm">
        <Button size="xs" variant="light" onClick={openMessages}>View sub-agent messages</Button>
        {(output || Object.keys(input).length > 0) && <Button size="xs" variant="subtle" color="gray" onClick={() => setDetailsOpen(true)}>Details</Button>}
      </Group>
      <ToolDetailsModal
        input={input}
        opened={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        output={output}
        status={status}
        title={title}
        tool={subagentType}
      />
      <Modal opened={opened} onClose={() => setOpened(false)} title={title} size="xl" centered>
        <Stack gap="sm">
          <Group justify="space-between" gap="xs">
            <Text size="xs" c="dimmed">Sub-agent session {shortSessionID(sessionId)}</Text>
            <Badge color={failed ? "red" : completed ? "green" : "blue"} variant="light">{status}</Badge>
          </Group>
          {loading && subMessages.length === 0 && (
            <div className="empty-state">
              <Loader color="blue" size="sm" />
              <Text size="sm" c="dimmed">Loading sub-agent messages...</Text>
            </div>
          )}
          {loading && subMessages.length > 0 && <Text size="xs" c="dimmed">Refreshing sub-agent messages...</Text>}
          {error && <Alert color="red" title="Failed to load sub-agent messages">{error}</Alert>}
          {!loading && !error && subMessages.length === 0 && <Text size="sm" c="dimmed">No sub-agent messages loaded.</Text>}
          {!error && subMessages.length > 0 && (
            <Box ref={subAgentViewportRef} className="sub-agent-message-viewport">
              <Stack gap="sm">
              {subMessages.map((message) => {
                const blocks = safeParts(message).map((messagePart, index) => renderPartBlock(messagePart, index, deviceId, projectPath, false)).filter(Boolean);
                if (blocks.length === 0) return null;
                return (
                  <Card key={message.info.id} className={`message-card role-${message.info.role || "message"}`} withBorder>
                    <Badge className="message-role-badge" color={message.info.role === "assistant" ? "blue" : "cyan"} mb="xs" variant="light">{message.info.role || "message"}</Badge>
                    <Stack gap="xs">{blocks}</Stack>
                  </Card>
                );
              })}
              </Stack>
            </Box>
          )}
        </Stack>
      </Modal>
    </Card>
  );
}

function subAgentTaskSessionId(part: MessageBundle["parts"][number]) {
  const state = isObject(part.state) ? part.state : {};
  const metadata = isObject(state.metadata) ? state.metadata : {};
  return stringPartValue(metadata.sessionId) || stringPartValue(metadata.sessionID) || stringPartValue(metadata.session_id);
}

function normalizeSubAgentMessages(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isObject(item) || !isObject(item.info)) return [];
    return [{ info: { id: stringPartValue(item.info.id) || `msg_${Math.random().toString(36).slice(2)}`, parentID: stringPartValue(item.info.parentID) || stringPartValue(item.info.parentId) || stringPartValue(item.info.parent_id) || undefined, role: stringPartValue(item.info.role), time: messageTimeValue(item.info.time) }, parts: Array.isArray(item.parts) ? item.parts : [] }];
  });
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
  const [previewFailed, setPreviewFailed] = useState(false);
  const filename = stringPartValue(part.filename) || shortPath(stringPartValue(part.url)) || "file";
  const mime = stringPartValue(part.mime);
  const url = stringPartValue(part.url);
  const sessionID = stringPartValue(part.sessionID);
  const isImage = mime.startsWith("image/");
  const dataImageURL = isImage && url.startsWith("data:image/") ? url : "";
  const previewURL = dataImageURL || (deviceId && sessionID && url.startsWith("file://") && isImage && !previewFailed ? attachmentPreviewURL(deviceId, sessionID, url) : "");
  if (!previewURL) return <EventBlock title={filename} detail={mime || "File attached"} badge="file" color="cyan" />;
  return (
    <Card className="image-file-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap" mb="xs">
        <Box>
          <Text fw={700} size="sm">{filename}</Text>
          <Text size="xs" c="dimmed">{mime || "Image attached"}</Text>
        </Box>
        <Badge color="cyan" variant="light">image</Badge>
      </Group>
      <img src={previewURL} alt={filename} onError={() => setPreviewFailed(true)} />
    </Card>
  );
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

export function subAgentMessageListenerKey(deviceId: string, sessionId: string) {
  return deviceId && sessionId ? `${deviceId}:${sessionId}` : "";
}

function normalizedSubAgentMessagePart(event: OpencodeEvent) {
  const part = { ...(event.part || {}) };
  if (!stringPartValue(part.sessionID) && event.sessionID) part.sessionID = event.sessionID;
  if (!stringPartValue(part.messageID) && event.messageID) part.messageID = event.messageID;
  if (!stringPartValue(part.id) && event.partID) part.id = event.partID;
  return part;
}

function partKey(part: MessageBundle["parts"][number], index: number) {
  return stringPartValue(part.id) || `part_${index}`;
}

function toolTitle(tool: string, input: Record<string, unknown>) {
  if (tool === "read") return `Read ${shortPath(stringPartValue(input.filePath))}`;
  if (tool === "apply_patch") return "Edited files";
  if (tool === "bash") return stringPartValue(input.description) || `Ran ${truncateText(stringPartValue(input.command), 90)}`;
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

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
