import { useEffect, useRef, type MutableRefObject } from "react";
import { isValidPiSessionId, piEventsURL, supportsPi, type BackendKind } from "./api";
import { parsePiChatReplacement, piChatMessagesToBundles, type PiChatReplacement } from "./piEvent";
import { sessionKey } from "./sessionKeys";
import { useWebStore } from "./store";

type EventCursor = { epoch: string; sequence: number };

type UsePiRealtimeEventStreamOptions = {
  auth: string;
  backendKind?: BackendKind;
  selectedDeviceId: string;
  selectedSessionId: string;
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  setEventState: (state: "offline" | "connecting" | "live" | "reconnecting") => void;
  setSessionStatus: (status: "unknown" | "idle" | "busy" | "retry" | "attention") => void;
  refreshSnapshot: () => Promise<EventCursor>;
  scrollMessagesToEndIfNearBottom: () => void;
};

const REPLAY_MAX_EVENTS = 256;
const REPLAY_MAX_BYTES = 1 << 20;

export function usePiRealtimeEventStream({
  auth,
  backendKind,
  selectedDeviceId,
  selectedSessionId,
  selectedDeviceIdRef,
  selectedSessionIdRef,
  setEventState,
  setSessionStatus,
  refreshSnapshot,
  scrollMessagesToEndIfNearBottom,
}: UsePiRealtimeEventStreamOptions): void {
  const refreshSnapshotRef = useRef(refreshSnapshot);
  const setSessionStatusRef = useRef(setSessionStatus);
  const scrollMessagesRef = useRef(scrollMessagesToEndIfNearBottom);
  refreshSnapshotRef.current = refreshSnapshot;
  setSessionStatusRef.current = setSessionStatus;
  scrollMessagesRef.current = scrollMessagesToEndIfNearBottom;

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !supportsPi(backendKind) || !isValidPiSessionId(selectedSessionId)) return;

    let cancelled = false;
    let cursor: EventCursor | undefined;
    let buffered: Array<{ replacement: PiChatReplacement; bytes: number }> = [];
    let bufferedBytes = 0;
    let snapshotInFlight = false;
    let snapshotQueued = false;
    const trustedDeviceId = selectedDeviceId;
    const trustedSessionId = selectedSessionId;
    const isCurrent = () => !cancelled
      && selectedDeviceIdRef.current === trustedDeviceId
      && selectedSessionIdRef.current === trustedSessionId;
    const applyReplacement = (replacement: PiChatReplacement) => {
      if (!isCurrent() || !cursor || replacement.epoch !== cursor.epoch || replacement.sequence !== cursor.sequence + 1) return false;
      cursor = { epoch: replacement.epoch, sequence: replacement.sequence };
      const messages = piChatMessagesToBundles(replacement.messages);
      const store = useWebStore.getState();
      store.setSessionMessageCache(sessionKey(trustedDeviceId, trustedSessionId), messages);
      store.setMessages(messages);
      setSessionStatusRef.current(replacement.status);
      scrollMessagesRef.current();
      return true;
    };
    const queueReplacement = (replacement: PiChatReplacement, bytes: number) => {
      if (buffered.length >= REPLAY_MAX_EVENTS || bufferedBytes + bytes > REPLAY_MAX_BYTES) {
        buffered = [];
        bufferedBytes = 0;
        cursor = undefined;
        snapshotQueued = true;
        return;
      }
      buffered.push({ replacement, bytes });
      bufferedBytes += bytes;
    };
    const refreshAuthoritativeSnapshot = async () => {
      if (!isCurrent()) return;
      if (snapshotInFlight) {
        snapshotQueued = true;
        return;
      }
      snapshotInFlight = true;
      snapshotQueued = false;
      try {
        const boundary = await refreshSnapshotRef.current();
        if (!isCurrent() || !boundary.epoch || boundary.sequence < 0) return;
        cursor = boundary;
        const replay = buffered;
        buffered = [];
        bufferedBytes = 0;
        for (const { replacement, bytes } of replay) {
          if (replacement.epoch !== cursor.epoch || replacement.sequence <= cursor.sequence) continue;
          if (!applyReplacement(replacement)) {
            queueReplacement(replacement, bytes);
            cursor = undefined;
            snapshotQueued = true;
            break;
          }
        }
        if (cursor) setEventState("live");
      } catch {
        if (isCurrent()) setEventState("reconnecting");
      } finally {
        snapshotInFlight = false;
        if (snapshotQueued && isCurrent()) void refreshAuthoritativeSnapshot();
      }
    };

    setEventState("connecting");
    const source = new EventSource(piEventsURL(trustedDeviceId, trustedSessionId), { withCredentials: true });
    source.addEventListener("connected", () => {
      if (!isCurrent()) return;
      cursor = undefined;
      buffered = [];
      bufferedBytes = 0;
      void refreshAuthoritativeSnapshot();
    });
    source.addEventListener("pi", (event) => {
      if (!isCurrent() || !(event instanceof MessageEvent)) return;
      const data = String(event.data);
      const replacement = parsePiChatReplacement(data);
      if (!replacement || replacement.sessionId !== trustedSessionId) {
        cursor = undefined;
        snapshotQueued = true;
        void refreshAuthoritativeSnapshot();
        return;
      }
      const bytes = new TextEncoder().encode(data).byteLength;
      if (replacement.type === "chat.resync") {
        cursor = undefined;
        buffered = [];
        bufferedBytes = 0;
        void refreshAuthoritativeSnapshot();
        return;
      }
      if (snapshotInFlight || !cursor) {
        queueReplacement(replacement, bytes);
        return;
      }
      if (!applyReplacement(replacement)) {
        queueReplacement(replacement, bytes);
        cursor = undefined;
        void refreshAuthoritativeSnapshot();
      }
    });
    source.onerror = () => {
      if (!isCurrent()) return;
      cursor = undefined;
      buffered = [];
      bufferedBytes = 0;
      setEventState("reconnecting");
    };
    return () => {
      cancelled = true;
      source.close();
    };
  }, [auth, backendKind, selectedDeviceId, selectedSessionId, selectedDeviceIdRef, selectedSessionIdRef, setEventState]);
}
