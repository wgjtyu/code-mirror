import { renderHook, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import { useWebStore } from "./store";
import { normalizeSubAgentMessages, useSubAgentMessages } from "./useSubAgentMessages";

afterEach(() => {
  vi.restoreAllMocks();
  resetStore();
});

describe("useSubAgentMessages", () => {
  it("uses cached anchor history and appends a strict delta in response order", async () => {
    useWebStore.setState({ messagesBySessionKey: { "dev_1:sub_1": [
      { info: { id: "opaque-z" }, parts: [] },
      { info: { id: "opaque-a" }, parts: [] },
    ] } });
    const fetchMock = mockFetch([{ path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/sub_1/message", body: { ok: true, status: 200, body: [{ info: { id: "opaque-q" }, parts: [] }, { info: { id: "opaque-b" }, parts: [] }], headers: { "X-Code-Mirror-Anchor-Found": "true" } } }], { matchByPath: true });
    const { result } = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace", sessionId: "sub_1" }));
    await vi.waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.messages.map((message) => message.info.id)).toEqual(["opaque-z", "opaque-a", "opaque-q", "opaque-b"]);
    const call = fetchMock.mock.calls.find(([input]) => String(input).includes("/api/devices/dev_1/opencode"));
    expect(JSON.parse(String(call?.[1]?.body)).query).toContain("cmAfter=opaque-a");
  });
});

describe("normalizeSubAgentMessages", () => {
  it("preserves completedTime extracted from raw info.time.completed", () => {
    const completed = new Date(2026, 0, 2, 18, 23, 41).getTime();
    const next = normalizeSubAgentMessages([
      { info: { id: "m1", role: "assistant", time: { completed } }, parts: [] },
    ]);

    expect(next[0]?.info.completedTime).toBe(completed);
    expect(next[0]?.info.id).toBe("m1");
  });

  it("omits completedTime when raw info.time.completed is absent", () => {
    const next = normalizeSubAgentMessages([
      { info: { id: "m1", role: "assistant", time: { created: 1 } }, parts: [] },
    ]);

    expect(next[0]?.info).not.toHaveProperty("completedTime");
  });

  it("omits completedTime when raw info.time.completed is invalid", () => {
    const next = normalizeSubAgentMessages([
      { info: { id: "m1", role: "assistant", time: { completed: NaN } }, parts: [] },
    ]);

    expect(next[0]?.info).not.toHaveProperty("completedTime");
  });
});
