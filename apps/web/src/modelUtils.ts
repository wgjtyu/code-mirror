import { ModelInfo, ModelLimits, Session } from "./api";
import { SelectedModel, SendShortcut } from "./store";
import { booleanPartValue, numberPartValue, stringArrayPartValue, stringPartValue } from "./messageUtils";

export function sessionPromptModel(session?: Session): SelectedModel | undefined {
  if (!session?.model?.providerID || !session.model.id) return undefined;
  return { providerID: session.model.providerID, modelID: session.model.id };
}

export function modelKey(model: SelectedModel) {
  return `${model.providerID}/${model.modelID}`;
}

export function parseModelKey(value: string): SelectedModel | undefined {
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { providerID: value.slice(0, separator), modelID: value.slice(separator + 1) };
}

export function mergeModels(models: ModelInfo[], modelLimits: ModelLimits) {
  const merged = new Map<string, ModelInfo>();
  for (const model of normalizeModels(models)) merged.set(model.key, model);
  for (const [key, limit] of Object.entries(modelLimits)) {
    if (merged.has(key)) continue;
    const parsed = parseModelKey(key);
    if (!parsed) continue;
    merged.set(key, {
      key,
      providerID: parsed.providerID,
      modelID: parsed.modelID,
      name: limit.name,
      context: limit.context,
      output: limit.output,
    });
  }
  return Array.from(merged.values()).sort((left, right) => (left.name || left.key).localeCompare(right.name || right.key));
}

export function normalizeModels(value: unknown): ModelInfo[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((model) => {
    const providerID = stringPartValue(model.providerID);
    const modelID = stringPartValue(model.modelID);
    const key = stringPartValue(model.key) || (providerID && modelID ? `${providerID}/${modelID}` : "");
    return {
      key,
      providerID,
      providerName: stringPartValue(model.providerName) || undefined,
      modelID,
      name: stringPartValue(model.name) || undefined,
      context: numberPartValue(model.context),
      output: numberPartValue(model.output),
      attachment: booleanPartValue(model.attachment),
      reasoning: booleanPartValue(model.reasoning),
      temperature: booleanPartValue(model.temperature),
      toolCall: booleanPartValue(model.toolCall),
      status: stringPartValue(model.status) || undefined,
      inputModalities: stringArrayPartValue(model.inputModalities),
      outputModalities: stringArrayPartValue(model.outputModalities),
    };
  }).filter((model) => model.key && model.providerID && model.modelID);
}

export function isSendShortcutEvent(event: React.KeyboardEvent<HTMLTextAreaElement>, shortcut: SendShortcut) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return false;
  if (shortcut === "shift-enter") return event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  if (shortcut === "ctrl-enter") return event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey;
  if (shortcut === "meta-enter") return event.metaKey && !event.shiftKey && !event.ctrlKey && !event.altKey;
  if (shortcut === "enter") return !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  return false;
}

export function sendShortcutLabel(shortcut: SendShortcut) {
  if (shortcut === "shift-enter") return "Shift+Enter";
  if (shortcut === "ctrl-enter") return "Ctrl+Enter";
  if (shortcut === "meta-enter") return isMacPlatform() ? "Cmd+Enter" : "Meta+Enter";
  return "Enter";
}

function isMacPlatform() {
  return /Mac|iPhone|iPad|iPod/.test(window.navigator.platform);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
