import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { commitPiChatSnapshot, getPiChatCursor } from "./piChatCache";
import { useWebStore } from "./store";
import type { PiChatMessage } from "./api";

type StreamHandlers = {
  onOpen: () => void;
  onChat: (data: string) => void;
  onApproval: (data: string) => void;
  onError: () => void;
};

const stream = vi.hoisted(() => ({ handlers: undefined as StreamHandlers | undefined }));
vi.mock("./piEventStream", () => ({
  subscribePiSessionEvents: vi.fn((_device: string, _session: string, handlers: StreamHandlers) => {
    stream.handlers = handlers;
    return () => undefined;
  }),
}));

import { usePiRealtimeEventStream } from "./usePiRealtimeEventStream";

const user = "user-a";
const device = "dev_1";
const session = "native_1";
const epoch = "abcdefghijklmnop";
const at = "2026-01-01T00:00:00Z";
const deviceRecord = { id: device, name: "Pi", backendKind: "pi" as const, revoked: false, online: true, createdAt: "" };

function frame(sequence: number, messages: PiChatMessage[], baseMessageId: string) {
  return JSON.stringify({ body: {
    type: "chat.delta", sessionId: session, epoch, sequence, status: "busy", baseMessageId, messages,
  } });
}

function thinking(text: string): PiChatMessage {
  return { id: "pim_assistant", role: "assistant", thinking: text, createdAt: at };
}

beforeEach(() => {
  stream.handlers = undefined;
  useWebStore.getState().resetWorkspaceState();
  useWebStore.setState({ currentUserId: user, devices: [deviceRecord], selectedDeviceId: device, selectedSessionId: session });
});

describe("live thinking updates", () => {
  it("updates cached thinking text while the run is still busy", async () => {
    const userMessage: PiChatMessage = { id: "pim_user", role: "user", text: "go", createdAt: at };
    commitPiChatSnapshot(user, device, session, { epoch, sequence: 1, status: "busy", messages: [userMessage] }, { select: true });
    const cursor = getPiChatCursor(user, device, session)!;
    const setSessionStatus = vi.fn();
    const view = renderHook(() => usePiRealtimeEventStream({
      auth: "authenticated",
      selectedDeviceId: device,
      selectedSessionId: session,
      selectedDeviceIdRef: { current: device },
      selectedSessionIdRef: { current: session },
      activeProjectPathRef: { current: "/work/proj" },
      setEventState: vi.fn(),
      setSessionStatus,
      refreshSnapshot: async () => cursor,
      scrollMessagesToEndIfNearBottom: vi.fn(),
      notifyTaskCompleted: vi.fn(),
    }));
    await waitFor(() => expect(stream.handlers).toBeDefined());
    act(() => stream.handlers!.onOpen());
    await waitFor(() => expect(useWebStore.getState().messages).toHaveLength(1));

    // 第一个增量同时带来 user 和 thinking-only 助手消息。
    act(() => stream.handlers!.onChat(frame(2, [userMessage, thinking("first thought")], "")));
    await waitFor(() => expect(useWebStore.getState().messages).toHaveLength(2));
    expect(useWebStore.getState().messages.at(-1)?.parts).toMatchObject([{ type: "reasoning", text: "first thought" }]);
    expect(setSessionStatus).toHaveBeenCalledWith("busy");

    // 后续增量只更新同一条助手消息；缓存必须原地更新，而不是等 message_end。
    act(() => stream.handlers!.onChat(frame(3, [thinking("first thought and more")], "pim_assistant")));
    await waitFor(() => expect(useWebStore.getState().messages.at(-1)?.parts[0].text).toBe("first thought and more"));
    view.unmount();
  });
});
