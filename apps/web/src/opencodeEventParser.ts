import { MessageBundle, Session, Todo, TokenUsage, logFrontend } from "./api";
import { decodeCompressedValues } from "./compressedValue";
import { PendingPermission, PendingQuestion, PendingQuestionInfo, QuestionOption } from "./store";
import { OpencodeEvent, SessionStatusDetail, SessionStatusType } from "./useOpencodeEvents";
import { normalizeSessionTime, sessionActivityTime } from "./sessionActivity";

export function opencodeEventSessionID(data: string): string {
  const wrapper = parseJSON(data);
  if (!isObject(wrapper)) return "";
  const rawBody = parseEventBody(wrapper.body);
  const body = isObject(rawBody) && isObject(rawBody.payload) ? rawBody.payload : rawBody;
  if (!isObject(body)) return stringPartValue(wrapper.sessionID) || stringPartValue(wrapper.sessionId);
  const properties = isObject(body.properties) ? body.properties : body;
  const type = stringPartValue(body.type) || stringPartValue(wrapper.event);
  const direct = eventSessionID(properties);
  if (direct) return direct;
  if (type === "session.updated") {
    const info = isObject(properties.info) ? properties.info : properties;
    return stringPartValue(info.id);
  }
  if (type === "message.updated") {
    return isObject(properties.info) ? stringPartValue(properties.info.sessionID) : "";
  }
  if (type === "message.part.updated") {
    return isObject(properties.part) ? stringPartValue(properties.part.sessionID) : "";
  }
  if (type === "permission.asked" || type === "permission.updated" || type === "question.asked" || type === "question.updated") {
    const source = isObject(properties.permission) ? properties.permission : isObject(properties.question) ? properties.question : properties;
    return stringPartValue(source.sessionID) || stringPartValue(source.sessionId);
  }
  return "";
}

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
  const properties = isObject(payload.properties) ? payload.properties : payload;
  const sessionID = eventSessionID(properties);
  const event: OpencodeEvent = { type, cloudOrigin: wrapper.cloudOrigin === true, sessionID, deviceId: stringPartValue(payload.deviceId) || stringPartValue(context.deviceId), action: stringPartValue(payload.action), resourceType: stringPartValue(payload.resourceType), projectID: wrapperProjectID || stringPartValue(context.projectId) || stringPartValue(context.projectID), projectPath: wrapperProjectPath || stringPartValue(context.projectPath) };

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
  if (type === "question.asked" || type === "question.updated") {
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
  if (type === "session_preferences_changed") {
    return {
      ...event,
      deviceId: stringPartValue(payload.deviceId),
      projectID: stringPartValue(payload.projectId) || event.projectID,
      preferenceRevision: normalizePreferenceRevision(payload.revision),
    };
  }
  if (type === "session_deleted") {
    return {
      ...event,
      deviceId: stringPartValue(payload.deviceId) || stringPartValue(context.deviceId),
      projectID: stringPartValue(payload.projectId) || event.projectID,
      deletedSessionIDs: extractDeletedSessionIDs(payload),
    };
  }
  return event;
}

function extractDeletedSessionIDs(payload: Record<string, unknown>): string[] {
  const candidates: unknown[] = [
    payload.deletedSessionIds,
    payload.deletedSessionIDs,
    payload.sessionIds,
    payload.sessionIDs,
    payload.deleted_session_ids,
  ];
  if (isObject(payload.properties)) {
    candidates.push(
      payload.properties.deletedSessionIds,
      payload.properties.deletedSessionIDs,
      payload.properties.sessionIds,
    );
  }
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const ids = candidate.filter((entry): entry is string => typeof entry === "string" && Boolean(entry));
    if (ids.length > 0) return ids;
  }
  return [];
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

export function normalizePermissionList(value: unknown, deviceId: string, projectPath: string) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => isObject(item) ? normalizePermission(item, { deviceId, projectPath }, "permission.refresh") : null).filter((item): item is PendingPermission => Boolean(item));
}

export function normalizeSession(value: Record<string, unknown>): Session {
  const model = isObject(value.model) ? value.model : undefined;
  const parentKeys = ["parentID", "parentId", "parent_id"];
  const parentKey = parentKeys.find((key) => key in value);
  const parentID = parentKey ? stringPartValue(value[parentKey]) : undefined;
  const accessRole: Session["accessRole"] = value.accessRole === "owner" || value.accessRole === "operator" || value.accessRole === "viewer"
    ? value.accessRole
    : undefined;
  const session = {
    id: stringValue(value.id, ""),
    accessRole,
    ...(parentKey ? { parentID } : {}),
    title: typeof value.title === "string" ? value.title : undefined,
    directory: stringPartValue(value.directory),
    projectID: stringPartValue(value.projectID) || stringPartValue(value.projectId),
    messageCount: optionalNumberValue(value.messageCount),
    sizeBytes: optionalNumberValue(value.sizeBytes),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : undefined,
    seenAt: typeof value.seenAt === "string" ? value.seenAt : undefined,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : undefined,
    time: normalizeSessionTime(value.time),
    cost: optionalNumberValue(value.cost),
    tokens: normalizeTokens(value.tokens),
    model: model ? {
      id: stringPartValue(model.id),
      providerID: stringPartValue(model.providerID),
      variant: stringPartValue(model.variant),
    } : undefined,
  };
  const lastActivityTime = sessionActivityTime(session);
  return { ...session, ...(lastActivityTime !== undefined ? { lastActivityTime } : {}) };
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
  if (!id || !sessionID) {
    void logFrontend("warn", "permission event dropped during parse", {
      eventType,
      dropReason: !id ? "missing_id" : "missing_session_id",
      propertiesKeys: Object.keys(properties),
      sourceKeys: Object.keys(source),
      contextKeys: Object.keys(context),
    });
    return null;
  }

  const rawPattern = source.pattern;
  const pattern = typeof rawPattern === "string"
    ? rawPattern
    : Array.isArray(rawPattern)
      ? rawPattern.map(stringPartValue).filter(Boolean)
      : undefined;

  const metadataInfo = permissionMetadata(source, properties);
  void logFrontend("warn", "permission event parsed", {
    eventType,
    permissionID: id,
    sessionID,
    type: stringPartValue(source.type) || eventType,
    title: stringPartValue(source.title) || "opencode requests permission",
    propertiesKeys: Object.keys(properties),
    sourceKeys: Object.keys(source),
    contextKeys: Object.keys(context),
    metadataKeys: Object.keys(metadataInfo.metadata),
    detailSource: metadataInfo.source,
    detailReason: metadataInfo.reason,
    hasPattern: Boolean(pattern && (Array.isArray(pattern) ? pattern.length > 0 : pattern)),
  });

  return {
    id,
    deviceId: stringPartValue(context.deviceId),
    projectPath: stringPartValue(context.projectPath) || stringPartValue(context.directory),
    sessionID,
    messageID: permissionMessageID(source, properties),
    callID: permissionCallID(source, properties),
    type: stringPartValue(source.type) || eventType,
    title: stringPartValue(source.title) || "opencode requests permission",
    pattern,
    metadata: Object.keys(metadataInfo.metadata).length > 0 ? metadataInfo.metadata : undefined,
    createdAt: numberValue(isObject(source.time) ? source.time.created : undefined) || Date.now(),
  };
}

function permissionMessageID(source: Record<string, unknown>, properties: Record<string, unknown>) {
  const sourceTool = isObject(source.tool) ? source.tool : undefined;
  const propertiesTool = isObject(properties.tool) ? properties.tool : undefined;
  return stringPartValue(source.messageID)
    || stringPartValue(source.messageId)
    || stringPartValue(sourceTool?.messageID)
    || stringPartValue(sourceTool?.messageId)
    || stringPartValue(propertiesTool?.messageID)
    || stringPartValue(propertiesTool?.messageId);
}

function permissionCallID(source: Record<string, unknown>, properties: Record<string, unknown>) {
  const sourceTool = isObject(source.tool) ? source.tool : undefined;
  const propertiesTool = isObject(properties.tool) ? properties.tool : undefined;
  return stringPartValue(source.callID)
    || stringPartValue(source.callId)
    || stringPartValue(sourceTool?.callID)
    || stringPartValue(sourceTool?.callId)
    || stringPartValue(propertiesTool?.callID)
    || stringPartValue(propertiesTool?.callId);
}

function permissionMetadata(source: Record<string, unknown>, properties: Record<string, unknown>) {
  const candidates: Array<[string, unknown]> = [
    ["source.metadata", source.metadata],
    ["properties.metadata", properties.metadata],
    ["source.input", source.input],
    ["properties.input", properties.input],
    ["source.params", source.params],
    ["properties.params", properties.params],
    ["source.arguments", source.arguments],
    ["properties.arguments", properties.arguments],
    ["source.call", source.call],
    ["properties.call", properties.call],
    ["source.tool", source.tool],
    ["properties.tool", properties.tool],
  ];
  const metadata: Record<string, unknown> = {};
  const sources: string[] = [];
  for (const [name, value] of candidates) {
    if (!isObject(value)) continue;
    sources.push(name);
    const parts = name.split(".");
    metadata[parts[parts.length - 1] || name] = value;
    for (const [key, entry] of Object.entries(value)) {
      if (metadata[key] === undefined) metadata[key] = entry;
    }
  }
  for (const key of ["command", "cmd", "description", "summary", "message", "path", "filePath", "filename", "url", "tool", "toolName", "action", "name"]) {
    if (source[key] !== undefined && metadata[key] === undefined) metadata[key] = source[key];
    if (properties[key] !== undefined && metadata[key] === undefined) metadata[key] = properties[key];
  }
  const sourceName = sources.join(",") || "none";
  const reason = Object.keys(metadata).length === 0 ? "metadata_empty" : sourceName === "source.metadata" ? "source_metadata" : "derived_from_detail_fields";
  return { metadata, source: sourceName, reason };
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

function normalizePreferenceRevision(value: unknown): string | undefined {
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return String(value);
  return undefined;
}
