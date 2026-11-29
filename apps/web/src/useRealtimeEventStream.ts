import { MutableRefObject } from "react";
import type { PendingPiApproval } from "./store";
import { usePiBackgroundApprovalStreams } from "./usePiBackgroundApprovalStreams";
import { usePiRealtimeEventStream } from "./usePiRealtimeEventStream";
import type { SessionStatusType } from "./sessionStatus";

type EventCursor = { epoch: string; sequence: number; status?: "busy" | "idle" };

type UseRealtimeEventStreamOptions = {
  auth: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  activeDirectoryRef: MutableRefObject<string>;
  setEventState: (state: "offline" | "connecting" | "live" | "reconnecting" | "syncing") => void;
  setSessionStatus: (status: SessionStatusType) => void;
  scrollMessagesToEndIfNearBottom: () => void;
  notifyTaskCompleted: (sessionId: string) => void;
  refreshSelectedSessionSnapshot: () => Promise<EventCursor | undefined | void>;
  onPiApprovalDiscovered?: (approval: PendingPiApproval) => void;
};

export function useRealtimeEventStream({
  auth,
  selectedDeviceId,
  selectedSessionId,
  selectedDeviceIdRef,
  selectedSessionIdRef,
  activeDirectoryRef,
  setEventState,
  setSessionStatus,
  scrollMessagesToEndIfNearBottom,
  notifyTaskCompleted,
  refreshSelectedSessionSnapshot,
  onPiApprovalDiscovered,
}: UseRealtimeEventStreamOptions): void {
  usePiRealtimeEventStream({
    auth,
    selectedDeviceId,
    selectedSessionId,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    activeProjectPathRef: activeDirectoryRef,
    setEventState,
    setSessionStatus,
    refreshSnapshot: refreshSelectedSessionSnapshot,
    scrollMessagesToEndIfNearBottom,
    notifyTaskCompleted,
    onApprovalDiscovered: onPiApprovalDiscovered,
  });
  usePiBackgroundApprovalStreams({
    auth,
    selectedDeviceId,
    selectedSessionId,
    notifyTaskCompleted,
    onApprovalDiscovered: onPiApprovalDiscovered,
  });
}
