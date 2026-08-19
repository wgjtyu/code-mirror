import type { MessageBundle, PiChatMessage } from "./api";

export type PiEventCursor = { epoch: string; sequence: number };
export type PiEventMessage = PiChatMessage & { id: string };
export type PiChatReplacement = PiEventCursor & {
  type: "chat.replaced" | "chat.resync";
  sessionId: string;
  status: "busy" | "idle";
  messages: PiEventMessage[];
};

// Pi events are full replacements. Reject malformed or discontinuous frames so
// callers can repair from chat.history rather than applying a guessed delta.
export function parsePiChatReplacement(data: string): PiChatReplacement | null {
  try {
    const outer = JSON.parse(data) as { body?: unknown };
    const value = outer.body && typeof outer.body === "object" ? outer.body as Record<string, unknown> : outer as Record<string, unknown>;
    if ((value.type !== "chat.replaced" && value.type !== "chat.resync") || typeof value.sessionId !== "string" || !value.sessionId.startsWith("pis_") || typeof value.epoch !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value.epoch) || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1 || (value.status !== "busy" && value.status !== "idle") || !Array.isArray(value.messages) || value.messages.length > 1000 || (value.type === "chat.resync" && value.messages.length !== 0)) return null;
    const messages: PiEventMessage[] = [];
    for (const raw of value.messages) {
      if (!raw || typeof raw !== "object") return null;
      const message = raw as Record<string, unknown>;
      if (typeof message.id !== "string" || !message.id || (message.role !== "user" && message.role !== "assistant") || typeof message.text !== "string" || !message.text || message.text.length > 32 * 1024 || typeof message.createdAt !== "string" || Number.isNaN(Date.parse(message.createdAt))) return null;
      messages.push({ id: message.id, role: message.role, text: message.text, createdAt: message.createdAt });
    }
    return { type: value.type, sessionId: value.sessionId, epoch: value.epoch, sequence: Number(value.sequence), status: value.status, messages };
  } catch { return null; }
}

export function reducePiChatReplacement(previous: PiChatReplacement | undefined, next: PiChatReplacement): PiChatReplacement | undefined {
  if (next.type !== "chat.replaced") return undefined;
  if (!previous) return next;
  if (previous.sessionId !== next.sessionId || previous.epoch !== next.epoch || next.sequence !== previous.sequence + 1) return undefined;
  return next;
}

export function piChatMessagesToBundles(messages: PiChatMessage[]): MessageBundle[] {
  return messages.map((message) => ({
    info: {
      id: message.id,
      role: message.role,
      time: Date.parse(message.createdAt) || undefined,
    },
    parts: [{ id: `${message.id}:text`, type: "text", text: message.text }],
  }));
}
