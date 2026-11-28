import { Session, Todo } from "./api";
import { normalizeTokens, optionalNumberValue, stringPartValue } from "./messageUtils";
import { normalizeSessionTime, sessionActivityTime } from "./sessionActivity";
import { isObject } from "./appHelpers";

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function normalizeSession(value: Record<string, unknown>): Session {
  const model = isObject(value.model) ? value.model : undefined;
  const backend = stringPartValue(value.backend);
  const commands = Array.isArray(value.commands)
    ? value.commands.flatMap((command) => {
        if (!isObject(command)) return [];
        const name = stringPartValue(command.name);
        if (!name) return [];
        return [{ name, description: stringPartValue(command.description) || "" }];
      })
    : [];
  const parentKeys = ["parentID", "parentId", "parent_id"];
  const parentKey = parentKeys.find((key) => key in value);
  const parentID = parentKey ? stringPartValue(value[parentKey]) : undefined;
  const accessRole: Session["accessRole"] = value.accessRole === "owner" || value.accessRole === "operator" || value.accessRole === "viewer"
    ? value.accessRole
    : undefined;
  const session = {
    id: stringValue(value.id, ""),
    ...(backend ? { backend } : {}),
    ...(commands.length > 0 ? { commands } : {}),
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
