import { isValidPiSessionId, type MessageBundle, type PiChatMessage, type PiChatMessageError, type PiContextUsage, type PiToolCall } from "./api";
import { truncateText } from "./messageUtils";

const MAX_PI_TOOL_COMMAND_BYTES = 4096;
// 与 Go 协议包的上限保持一致；越界值视为非法帧。
const MAX_PI_CONTEXT_WINDOW_TOKENS = 1 << 24;
const MAX_PI_CONTEXT_TOKENS = 1 << 26;
const MAX_PI_MESSAGE_ERROR_BYTES = 2048;
// 与 Go 协议包的 MaxPiThinkingBytes 保持一致；越界值视为非法帧。
const MAX_PI_THINKING_BYTES = 32 << 10;

export type PiEventCursor = { epoch: string; sequence: number };
export type PiEventMessage = PiChatMessage & { id: string };
export type PiChatReplacement = PiEventCursor & {
  // chat.delta 是增量；chat.replaced 只用于兼容旧版 bridge 的整窗替换。
  type: "chat.delta" | "chat.replaced" | "chat.resync" | "chat.patch";
  sessionId: string;
  status: "busy" | "idle";
  messages: PiEventMessage[];
  // 增量基线：上一次已发送窗口的最后一条消息 id。
  baseMessageId?: string;
  // 增量删除的消息 id。
  removals?: string[];
  // null 表示 bridge 明确报告暂不可知；旧版 bridge 缺省该字段。
  contextUsage: PiContextUsage | null;
  // 事件编号只在 bridge 真正发送事件时递增，用于检测漏事件。
  // 旧版 bridge 两个字段都缺失。
  eventId?: number;
  prevEventId?: number;
  appendText?: boolean;
  appendThinking?: boolean;
};

// 增量帧可能是部分消息；整窗帧只用于旧版 bridge。拒绝形状非法的帧，
// 让调用方改走 chat.history 修复。
export function parsePiChatReplacement(data: string): PiChatReplacement | null {
  try {
    const outer = JSON.parse(data) as { body?: unknown };
    const value = outer.body && typeof outer.body === "object" ? outer.body as Record<string, unknown> : outer as Record<string, unknown>;
    if ((value.type !== "chat.delta" && value.type !== "chat.replaced" && value.type !== "chat.resync" && value.type !== "chat.patch") || !isValidPiSessionId(value.sessionId) || typeof value.epoch !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value.epoch) || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1 || (value.status !== "busy" && value.status !== "idle") || !Array.isArray(value.messages) || value.messages.length > 1000 || (value.type === "chat.resync" && value.messages.length !== 0)) return null;
    const baseMessageId = parsePiMessageID(value.baseMessageId);
    const removals = parsePiRemovals(value.removals);
    if (baseMessageId === null || removals === null) return null;
    if (value.type === "chat.resync" && removals !== undefined && removals.length > 0) return null;
    const messages: PiEventMessage[] = [];
    for (const raw of value.messages) {
      if (!raw || typeof raw !== "object") return null;
      const message = raw as Record<string, unknown>;
      if (typeof message.id !== "string" || !message.id || (message.role !== "user" && message.role !== "assistant" && message.role !== "compaction") || typeof message.createdAt !== "string" || Number.isNaN(Date.parse(message.createdAt))) return null;
      const text = message.text === undefined ? undefined : typeof message.text === "string" && message.text.length > 0 && utf8Bytes(message.text) <= 32 * 1024 ? message.text : null;
      if (text === null) return null;
      const thinking = message.thinking === undefined ? undefined : typeof message.thinking === "string" && message.thinking.length > 0 && utf8Bytes(message.thinking) <= MAX_PI_THINKING_BYTES && !message.thinking.includes("\u0000") ? message.thinking : null;
      if (thinking === null) return null;
      const tools = message.tools === undefined ? undefined : parsePiTools(message.tools);
      const error = parsePiMessageError(message.error);
      const tokensBefore = parsePiTokensBefore(message.tokensBefore);
      if (tools === null || error === null || tokensBefore === null) return null;
      if (message.role !== "assistant" && thinking !== undefined) return null;
      if (message.role === "user" && (!text || tools !== undefined || error !== undefined)) return null;
      if (message.role === "assistant" && !text && !thinking && !tools?.length && !error) return null;
      const outputTokens = parsePiOutputTokens(message.outputTokens);
      const outputTokensPerSecond = parsePiOutputTokensPerSecond(message.outputTokensPerSecond);
      if (outputTokens === null || outputTokensPerSecond === null) return null;
      if (message.role === "user" && (outputTokens !== undefined || outputTokensPerSecond !== undefined)) return null;
      // 压缩消息只有摘要文本，可带压缩前 token 数；不能混入工具、错误或生成指标。
      if (message.role === "compaction" && (!text || tools !== undefined || error !== undefined || outputTokens !== undefined || outputTokensPerSecond !== undefined)) return null;
      if (message.role !== "compaction" && tokensBefore !== undefined) return null;
      messages.push({
        id: message.id, role: message.role, ...(text ? { text } : {}), ...(thinking ? { thinking } : {}), ...(tools?.length ? { tools } : {}), createdAt: message.createdAt,
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(outputTokensPerSecond !== undefined ? { outputTokensPerSecond } : {}),
        ...(error ? { error } : {}),
      });
    }
    const usage = parsePiContextUsage(value.contextUsage);
    if (!usage.ok) return null;
    const eventId = parsePiEventID(value.eventId);
    const prevEventId = parsePiEventID(value.prevEventId);
    if (eventId === null || prevEventId === null) return null;
    // 两个字段必须同时存在或同时缺失。
    if ((eventId === undefined) !== (prevEventId === undefined)) return null;
    if (eventId !== undefined && (eventId < 1 || prevEventId === undefined || prevEventId >= eventId)) return null;
    if (value.type === "chat.patch") {
      if (eventId === undefined || prevEventId !== eventId - 1 || baseMessageId || messages.length > 1
          || (value.appendText !== undefined && typeof value.appendText !== "boolean")
          || (value.appendThinking !== undefined && typeof value.appendThinking !== "boolean")
          || ((value.appendText || value.appendThinking) && messages[0]?.role !== "assistant")
          || (value.appendText && !messages[0]?.text) || (value.appendThinking && !messages[0]?.thinking)) return null;
    } else if (value.appendText !== undefined || value.appendThinking !== undefined) return null;
    return {
      type: value.type, sessionId: value.sessionId, epoch: value.epoch, sequence: Number(value.sequence), status: value.status, messages, contextUsage: usage.usage,
      ...(value.appendText ? { appendText: true } : {}),
      ...(value.appendThinking ? { appendThinking: true } : {}),
      ...(baseMessageId !== undefined ? { baseMessageId } : {}),
      ...(removals !== undefined ? { removals } : {}),
      ...(eventId !== undefined ? { eventId, prevEventId } : {}),
    };
  } catch { return null; }
}

// 消息 id 与 Go 协议保持同样的字符与长度约束。缺失表示旧版字段。
function parsePiMessageID(value: unknown): string | undefined | null {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) return null;
  return value;
}

// removals 必须是不重复的消息 id 数组。
function parsePiRemovals(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 1000) return null;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const id = parsePiMessageID(raw);
    if (id === null || id === undefined || seen.has(id)) return null;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

// 事件编号必须是非负安全整数。缺失表示旧版 bridge。
function parsePiEventID(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

// 压缩前 token 数只接受正的安全整数，并与 Go 协议使用同一上限。
function parsePiTokensBefore(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_PI_CONTEXT_TOKENS) return null;
  return value;
}

// parsePiContextUsage 校验可选的 contextUsage 字段。缺失或 null 统一归为
// "暂不可知"；形状非法时拒绝整帧，让调用方改走 chat.history 修复。
function parsePiContextUsage(value: unknown): { ok: true; usage: PiContextUsage | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, usage: null };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false };
  const record = value as Record<string, unknown>;
  const contextWindow = record.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow < 1 || contextWindow > MAX_PI_CONTEXT_WINDOW_TOKENS) return { ok: false };
  if (record.tokens === null || record.tokens === undefined) return { ok: true, usage: { tokens: null, contextWindow } };
  const tokens = record.tokens;
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0 || tokens > MAX_PI_CONTEXT_TOKENS) return { ok: false };
  return { ok: true, usage: { tokens, contextWindow } };
}

// 事件编号不连续表示中间有事件丢失。旧版 bridge 没有编号时无法判断。
export function piChatEventGap(lastEventId: number | undefined, replacement: PiChatReplacement): boolean {
  return replacement.eventId !== undefined && lastEventId !== undefined
    && replacement.eventId > lastEventId && replacement.prevEventId !== lastEventId;
}

export function reducePiChatReplacement(previous: PiChatReplacement | undefined, next: PiChatReplacement): PiChatReplacement | undefined {
  if (next.type !== "chat.replaced") return undefined;
  if (!previous) return next;
  if (previous.sessionId !== next.sessionId || previous.epoch !== next.epoch || next.sequence !== previous.sequence + 1) return undefined;
  return next;
}

// parsePiMessageError 校验可选的错误元数据。reason 只允许 error 与 length；
// 形状非法时拒绝整帧，让调用方改走 chat.history 修复。
function parsePiMessageError(value: unknown): PiChatMessageError | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.reason !== "error" && record.reason !== "length") return null;
  const message = record.message === undefined ? undefined : typeof record.message === "string" && record.message.length > 0 && utf8Bytes(record.message) <= MAX_PI_MESSAGE_ERROR_BYTES && !record.message.includes("\u0000") ? record.message : null;
  if (message === null) return null;
  return { reason: record.reason, ...(message !== undefined ? { message } : {}) };
}

// 生成指标只接受非负安全整数输出 token 与有限正速度，其他值整帧拒绝。
function parsePiOutputTokens(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1 << 30) return null;
  return value;
}

function parsePiOutputTokensPerSecond(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1e6) return null;
  return value;
}

// initialParentID 用于增量追加：增量首条若是助手消息，需要沿用本地最后一条
// user 消息的 id，分组才不会断开。
export function piChatMessagesToBundles(messages: PiChatMessage[], initialParentID?: string): MessageBundle[] {
    let parentID: string | undefined = initialParentID;
    return messages.map((message) => {
        if (message.role === "user") parentID = message.id;
        return {
            info: {
                id: message.id,
                role: message.role,
                ...(message.role === "assistant" && parentID ? { parentID } : {}),
                time: Date.parse(message.createdAt) || undefined,
                ...(message.outputTokens !== undefined ? { outputTokens: message.outputTokens } : {}),
                ...(message.outputTokensPerSecond !== undefined ? { outputTokensPerSecond: message.outputTokensPerSecond } : {}),
            },
            parts: message.role === "compaction"
                ? [{
                    id: `${message.id}:compaction`,
                    type: "compaction",
                    ...(message.text ? { summary: message.text } : {}),
                    ...(message.tokensBefore !== undefined ? { tokensBefore: message.tokensBefore } : {}),
                }]
                : [
                    ...(message.thinking ? [{ id: `${message.id}:reasoning`, type: "reasoning", text: message.thinking }] : []),
                    ...(message.text ? [{ id: `${message.id}:text`, type: "text", text: message.text }] : []),
                    ...(message.tools ?? []).map((tool) => ({
                        id: tool.id,
                        type: "tool",
                        tool: tool.name,
                        state: {
                            title: piToolTitle(tool),
                            status: tool.status,
                            input: tool.input,
                            ...(tool.output ? { output: tool.output } : {}),
                        },
                    })),
                    ...(message.error ? [{
                        id: `${message.id}:error`,
                        type: "pi-error",
                        reason: message.error.reason,
                        ...(message.error.message ? { message: message.error.message } : {}),
                    }] : []),
                ],
        };
    });
}

export type PiTokenSpeedTurn = {
    messageId: string;
    outputTokens: number;
    tokensPerSecond: number;
    // 由消息开始时间与生成耗时推算的完成时刻；缺少开始时间时省略。
    completedAt?: number;
};

export type PiSessionTokenSpeed = {
    outputTokens: number;
    tokensPerSecond: number;
    turns: PiTokenSpeedTurn[];
};

// piMessageCompletedAt 由助手消息的开始时间与实测速度推算完成时刻。速度是输出
// token 除以生成耗时，因此反推的耗时只用于展示，误差在秒级以内。
function piMessageCompletedAt(message: MessageBundle): number | undefined {
    const info = message?.info;
    if (info?.role !== "assistant") return undefined;
    const startedAt = info.time;
    const tokens = info.outputTokens;
    const tokensPerSecond = info.outputTokensPerSecond;
    if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) return undefined;
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return undefined;
    if (typeof tokensPerSecond !== "number" || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return undefined;
    return Math.round(startedAt + (tokens / tokensPerSecond) * 1000);
}

// sessionPiEndedAt 返回会话最后一条已完成助手消息的完成时刻。只看最后一条
// 助手消息，避免跳过缺少指标的回复后展示更早的时间。
export function sessionPiEndedAt(messages: MessageBundle[]): number | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message?.info?.role !== "assistant") continue;
        return piMessageCompletedAt(message);
    }
    return undefined;
}

// sessionPiTokenSpeed 汇总会话内每条已测量助手消息的生成速度。平均速度按总输出
// token 除以总生成耗时计算，避免短回复的瞬时高速把整体平均值拉高。只有同时带
// 输出 token 与速度的消息参与统计；旧会话或重启后缺少指标的消息直接跳过。
export function sessionPiTokenSpeed(messages: MessageBundle[]): PiSessionTokenSpeed | null {
    const turns: PiTokenSpeedTurn[] = [];
    let outputTokens = 0;
    let elapsedSeconds = 0;
    for (const message of messages) {
        const info = message?.info;
        if (info?.role !== "assistant" || typeof info.id !== "string") continue;
        const tokens = info.outputTokens;
        const tokensPerSecond = info.outputTokensPerSecond;
        if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) continue;
        if (typeof tokensPerSecond !== "number" || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) continue;
        const turnElapsedSeconds = tokens / tokensPerSecond;
        const completedAt = piMessageCompletedAt(message);
        turns.push({ messageId: info.id, outputTokens: tokens, tokensPerSecond, ...(completedAt !== undefined ? { completedAt } : {}) });
        outputTokens += tokens;
        elapsedSeconds += turnElapsedSeconds;
    }
    if (turns.length === 0 || elapsedSeconds <= 0) return null;
    const average = Math.round((outputTokens / elapsedSeconds) * 10) / 10;
    if (!Number.isFinite(average) || average <= 0) return null;
    return { outputTokens, tokensPerSecond: average, turns };
}

function piToolTitle(tool: PiToolCall): string {
    const { input, name } = tool;
    const path = typeof input.path === "string" ? input.path : ".";
    switch (name) {
        case "read": {
            const range = [
                typeof input.offset === "number" ? `line ${input.offset}` : "",
                typeof input.limit === "number" ? `limit ${input.limit}` : "",
            ].filter(Boolean).join(", ");
            return `Read ${path}${range ? ` (${range})` : ""}`;
        }
        case "grep":
        case "find": {
            const pattern = typeof input.pattern === "string" ? input.pattern.replace(/\s+/g, " ") : "";
            const preview = pattern.length > 90 ? `${pattern.slice(0, 90)}...` : pattern;
            return `${name === "grep" ? "Search" : "Find"} ${preview} in ${path}`;
        }
        case "ls": return `List ${path}`;
        case "write": return input.external ? "Write file (path hidden)" : `Write ${path}`;
        case "edit": return input.external ? "Edit file (path hidden)" : `Edit ${path}`;
        case "bash": {
            const command = typeof input.command === "string" ? input.command : "";
            return command ? truncateText(command, 90) : "Run command";
        }
    }
}

function parsePiTools(value: unknown): PiToolCall[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return null;
  const tools: PiToolCall[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return null;
    const tool = raw as Record<string, unknown>;
    if (typeof tool.id !== "string" || !/^[^\s/\\]{1,128}$/.test(tool.id) || !isPiToolName(tool.name) || (tool.status !== "running" && tool.status !== "completed" && tool.status !== "error") || !isRecord(tool.input)) return null;
    let encodedInput = "";
    try { encodedInput = JSON.stringify(tool.input); } catch { return null; }
    if (utf8Bytes(encodedInput) > 16 * 1024 || !validPiToolInput(tool.name, tool.input)) return null;
    if ((tool.name === "write" || tool.name === "edit") && Object.hasOwn(tool, "output")) return null;
    if (tool.output !== undefined && (typeof tool.output !== "string" || utf8Bytes(tool.output) > 32 * 1024 || tool.status === "running")) return null;
    tools.push({ id: tool.id, name: tool.name, input: tool.input, status: tool.status, ...(typeof tool.output === "string" && tool.output ? { output: tool.output } : {}) });
  }
  return tools;
}

function validPiToolInput(name: PiToolCall["name"], input: Record<string, unknown>) {
  if (name === "bash") {
    return Object.keys(input).every((key) => key === "command")
      && (input.command === undefined || (typeof input.command === "string" && input.command.length > 0 && utf8Bytes(input.command) <= MAX_PI_TOOL_COMMAND_BYTES && !input.command.includes("\0")));
  }
  if (name === "write" || name === "edit") {
    if (Object.keys(input).length !== 1) return false;
    if (input.external !== undefined) return input.external === true;
    return typeof input.path === "string" && validPiPublicPath(input.path);
  }
  const allowed = new Set(name === "grep"
    ? ["pattern", "path", "glob", "ignoreCase", "literal", "context", "limit"]
    : name === "find" ? ["pattern", "path", "limit"] : name === "read" ? ["path", "offset", "limit"] : ["path", "limit"]);
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) return false;
    if (["ignoreCase", "literal"].includes(key)) {
      if (typeof value !== "boolean") return false;
    } else if (["offset", "context", "limit"].includes(key)) {
      const max = key === "offset" ? 1_000_000 : key === "context" ? 1000 : 10_000;
      if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > max) return false;
    } else if (typeof value !== "string" || !value || utf8Bytes(value) > 4096 || value.includes("\0")) {
      return false;
    }
    if (key === "path" && !validPiPublicPath(String(value))) return false;
  }
  return name === "read" ? typeof input.path === "string" : name === "grep" || name === "find" ? typeof input.pattern === "string" : true;
}

function isPiToolName(value: unknown): value is PiToolCall["name"] {
  return value === "read" || value === "grep" || value === "find" || value === "ls" || value === "write" || value === "edit" || value === "bash";
}

function validPiPublicPath(value: string): boolean {
  if (!value || utf8Bytes(value) > 4096 || value.includes("\0")) return false;
  const normalized = value.replaceAll("\\", "/");
  return !normalized.startsWith("/") && !/^[A-Za-z]:/.test(normalized) && !normalized.split("/").includes("..");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function utf8Bytes(value: string) {
  return new TextEncoder().encode(value).byteLength;
}
