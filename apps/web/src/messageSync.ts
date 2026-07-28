import { MessageBundle } from "./api";
import { canonicalMessageOrder } from "./messageReducers";

export function messageRefreshQuery(anchor: string, tailLimit = 30) {
  const query = new URLSearchParams({ cmTail: String(tailLimit) });
  if (anchor) query.set("cmAfter", anchor);
  return query.toString();
}

export function validatedMessageSyncAnchor(anchor: string, baseline: MessageBundle[]) {
  return anchor && baseline.some((message) => message.info.id === anchor) ? anchor : "";
}

export function isMessageAnchorFound(headers: Record<string, string>) {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "x-code-mirror-anchor-found" && value.toLowerCase() === "true") return true;
  }
  return false;
}

export function nextMessageSyncAnchor(requestAnchor: string, messages: MessageBundle[], anchorFound: boolean) {
  if (anchorFound && messages.length === 0) return requestAnchor;
  const canonicalMessages = canonicalMessageOrder(messages);
  return canonicalMessages[canonicalMessages.length - 1]?.info.id || "";
}
