import { MessageBundle, Session, Todo, TokenUsage } from "./api";
import { decodeCompressedValues } from "./compressedValue";
import { PendingPermission, PendingQuestion, PendingQuestionInfo, QuestionOption } from "./store";
import { OpencodeEvent, SessionStatusDetail, SessionStatusType } from "./useOpencodeEvents";

export async function parseOpencodeEvent(data: string): Promise<OpencodeEvent | null> {
  const wrapper = parseJSON(data);
  if (!isObject(wrapper)) return null;

  const rawBody = await decodeCompressedValues(parseEventBody(wrapper.body));
  const payload = isObject(rawBody) && isObject(rawBody.payload) ? rawBody.payload : rawBody;
	const wrapperProjectPath = stringPartValue(wrapper.projectPath);
	const wrapperProjectID = stringPartValue(wrapper.projectId) || stringPartValue(wrapper.projectID);
	const context = isObject(rawBody) ? { ...rawBody, projectPath: stringPartValue(rawBody.projectPath) || wrapperProjectPath } : wrapper;
  if (!isObject(payload)) return null;

  const type = stringPartValue(payload.type) || stringPartValue(wrapper.event);
  const properties = isObject(payload.properties) ? payload.properties : {};
  const sessionID = eventSessionID(properties);
	const event: OpencodeEvent = { type, sessionID, projectID: wrapperProjectID || stringPartValue(context.projectId) || stringPartValue(context.projectID), projectPath: wrapperProjectPath || stringPartValue(context.projectPath) };

  if (type === "session.idle") return { ...event, completed: true, status: "idle" };
  if (type === "session.status") {
    const statusDetail = normalizeSessionStatusDetail(properties.status);
    return { ...event, status: statusDetail.type, statusDetail, completed: statusDetail.type === "idle" };
  }
  if (type === "permission.asked" || type === "permission.updated") {
    const permission = normalizePermission(properties, context, type);
    return permission ? { ...event, sessionID: permission.sessionID, permissionID: permission.id, permission } : event;
  }
  if (type === "permission.replied") {
    return {
      ...event,
      permissionID: stringPartValue(properties.permissionID) || stringPartValue(properties.requestID) || stringPartValue(properties.id),
    };
  }
  if (type === "question.asked") {
    const question = normalizeQuestion(properties, context);
    return question ? { ...event, sessionID: question.sessionID, questionID: question.id, question } : event;
  }
  if (type === "question.replied" || type === "question.rejected") {
    return {
      ...event,
      questionID: stringPartValue(properties.requestID) || stringPartValue(properties.questionID) || stringPartValue(properties.id),
    };
  }
  if (type === "session.updated") {
    const info = isObject(properties.info) ? properties.info : properties;
    const session = normalizeSession(info);
    return { ...event, sessionID: session.id || sessionID, session };
  }
  if (type === "message.updated") {
    const info = isObject(properties.info) ? properties.info : {};
    return { ...event, sessionID: stringPartValue(info.sessionID) || sessionID, messageID: stringPartValue(info.id), messageInfo: info };
  }
  if (type === "message.removed") {
    return { ...event, messageID: stringPartValue(properties.messageID) || stringPartValue(properties.messageId) };
  }
  if (type === "message.part.updated") {
    const part = isObject(properties.part) ? properties.part : undefined;
    return {
      ...event,
      sessionID: stringPartValue(part?.sessionID) || sessionID,
      messageID: stringPartValue(part?.messageID),
      partID: stringPartValue(part?.id),
      part,
      delta: stringPartValue(properties.delta),
    };
  }
  if (type === "message.part.removed") {
    return {
      ...event,
      messageID: stringPartValue(properties.messageID) || stringPartValue(properties.messageId),
      partID: stringPartValue(properties.partID) || stringPartValue(properties.partId),
    };
  }
  if (type === "todo.updated") {
    return { ...event, sessionID, todos: normalizeTodos(properties.todos) };
  }
  return event;
}

export function normalizeTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (!isObject(item)) return [];
    return [{
      id: stringValue(item.id, `todo_${index}`),
      content: stringPartValue(item.content),
      status: stringPartValue(item.status) || "pending",
      priority: stringPartValue(item.priority) || "medium",
    }];
  });
}

export function normalizeQuestionList(value: unknown, deviceId: string, projectPath: string) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => isObject(item) ? normalizeQuestion(item, { deviceId, projectPath }) : null).filter((item): item is PendingQuestion => Boolean(item));
}

export function normalizeSession(value: Record<string, unknown>): Session {
  const model = isObject(value.model) ? value.model : undefined;
  return {
    id: stringValue(value.id, ""),
    parentID: stringPartValue(value.parentID) || stringPartValue(value.parentId) || stringPartValue(value.parent_id),
    title: typeof value.title === "string" ? value.title : undefined,
    directory: stringPartValue(value.directory),
    projectID: stringPartValue(value.projectID) || stringPartValue(value.projectId),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : undefined,
    cost: optionalNumberValue(value.cost),
    tokens: normalizeTokens(value.tokens),
    model: model ? {
      id: stringPartValue(model.id),
      providerID: stringPartValue(model.providerID),
      variant: stringPartValue(model.variant),
    } : undefined,
  };
}

function eventSessionID(properties: Record<string, unknown>) {
  return stringPartValue(properties.sessionID) || stringPartValue(properties.sessionId);
}

function normalizeSessionStatus(value: string): SessionStatusType {
  if (value === "idle" || value === "busy" || value === "retry" || value === "attention") return value;
  return "unknown";
}

function normalizeSessionStatusDetail(value: unknown): SessionStatusDetail {
  if (!isObject(value)) return { type: normalizeSessionStatus(stringPartValue(value)) };
  return {
    type: normalizeSessionStatus(stringPartValue(value.type)),
    attempt: optionalNumberValue(value.attempt),
    message: stringPartValue(value.message),
    next: optionalNumberValue(value.next),
  };
}

function normalizePermission(properties: Record<string, unknown>, context: Record<string, unknown>, eventType: string): PendingPermission | null {
  const source = isObject(properties.permission) ? properties.permission : properties;
  const id = stringPartValue(source.id) || stringPartValue(source.permissionID) || stringPartValue(source.requestID);
  const sessionID = stringPartValue(source.sessionID) || stringPartValue(source.sessionId);
  if (!id || !sessionID) return null;

  const rawPattern = source.pattern;
  const pattern = typeof rawPattern === "string"
    ? rawPattern
    : Array.isArray(rawPattern)
      ? rawPattern.map(stringPartValue).filter(Boolean)
      : undefined;

  return {
    id,
    deviceId: stringPartValue(context.deviceId),
    projectPath: stringPartValue(context.projectPath) || stringPartValue(context.directory),
    sessionID,
    messageID: stringPartValue(source.messageID) || stringPartValue(source.messageId),
    callID: stringPartValue(source.callID) || stringPartValue(source.callId),
    type: stringPartValue(source.type) || eventType,
    title: stringPartValue(source.title) || "opencode requests permission",
    pattern,
    metadata: isObject(source.metadata) ? source.metadata : undefined,
    createdAt: numberValue(isObject(source.time) ? source.time.created : undefined) || Date.now(),
  };
}

function normalizeQuestion(properties: Record<string, unknown>, context: Record<string, unknown>): PendingQuestion | null {
  const source = isObject(properties.question) ? properties.question : properties;
  const id = stringPartValue(source.id) || stringPartValue(source.requestID) || stringPartValue(source.questionID);
  const sessionID = stringPartValue(source.sessionID) || stringPartValue(source.sessionId);
  if (!id || !sessionID) return null;

  const questions = Array.isArray(source.questions)
    ? source.questions.map(normalizeQuestionInfo).filter((item): item is PendingQuestionInfo => Boolean(item))
    : [];
  if (questions.length === 0) return null;

  const tool = isObject(source.tool) ? source.tool : undefined;
  return {
    id,
    deviceId: stringPartValue(context.deviceId),
    projectPath: stringPartValue(context.projectPath) || stringPartValue(context.directory),
    sessionID,
    questions,
    tool: tool ? {
      messageID: stringPartValue(tool.messageID) || stringPartValue(tool.messageId),
      callID: stringPartValue(tool.callID) || stringPartValue(tool.callId),
    } : undefined,
    createdAt: numberValue(source.createdAt) || numberValue(isObject(source.time) ? source.time.created : undefined) || Date.now(),
  };
}

function normalizeQuestionInfo(value: unknown): PendingQuestionInfo | null {
  if (!isObject(value)) return null;
  const question = stringPartValue(value.question);
  const header = stringPartValue(value.header);
  if (!question || !header) return null;
  const options = Array.isArray(value.options) ? value.options.map(normalizeQuestionOption).filter((item): item is QuestionOption => Boolean(item)) : [];
  return {
    question,
    header,
    options,
    multiple: value.multiple === true,
    custom: value.custom !== false,
  };
}

function normalizeQuestionOption(value: unknown): QuestionOption | null {
  if (!isObject(value)) return null;
  const label = stringPartValue(value.label);
  if (!label) return null;
  return {
    label,
    description: stringPartValue(value.description),
  };
}

function normalizeTokens(value: unknown): TokenUsage | undefined {
  if (!isObject(value)) return undefined;
  const cache = isObject(value.cache) ? value.cache : undefined;
  const tokens: TokenUsage = {
    total: optionalNumberValue(value.total),
    input: optionalNumberValue(value.input),
    output: optionalNumberValue(value.output),
    reasoning: optionalNumberValue(value.reasoning),
    cache: cache ? {
      read: optionalNumberValue(cache.read),
      write: optionalNumberValue(cache.write),
    } : undefined,
  };
  return tokenTotal(tokens) ? tokens : undefined;
}

function tokenTotal(tokens?: TokenUsage) {
  return tokens?.total || tokens?.input || tokens?.output || tokens?.reasoning || 0;
}

function parseEventBody(value: unknown) {
  if (typeof value !== "string") return value;
  return parseJSON(value) ?? value;
}

function parseJSON(value: string) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringValue(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}

function stringPartValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalNumberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
