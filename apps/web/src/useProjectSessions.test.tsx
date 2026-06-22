import { renderHook, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import { useProjectSessions } from "./useProjectSessions";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("useProjectSessions cache handling", () => {
  it("does not overwrite a project session cache from a message load when the active session list is not for that project", async () => {
    mockFetch([
      {
        path: "/api/devices/dev_1/opencode",
        requestBodyPath: "/session/ses_jdp/message",
        body: { ok: true, status: 200, body: [{ info: { id: "msg_1", role: "assistant" }, parts: [] }] },
      },
    ], { matchByPath: true });
    useWebStore.setState({
      activeProjectPath: "/workspace/code-mirror",
      sessions: [],
      sessionsByProjectKey: {
        "dev_1:/workspace/jdp": [{ id: "ses_jdp", title: "JDP session", directory: "/workspace/jdp" }],
      },
      selectedSessionIdByProjectKey: { "dev_1:/workspace/jdp": "ses_jdp" },
      hasOlderSessionsByProjectKey: { "dev_1:/workspace/jdp": true },
    });
    const { result } = renderHook(() => useProjectSessions({
      activeProjectPath: "/workspace/code-mirror",
      projectPath: "/workspace/code-mirror",
      preserveMessagesScrollPosition: vi.fn(),
      scrollMessagesToEnd: vi.fn(),
      selectedDeviceId: "dev_1",
      selectedSessionId: "",
      setBusyAction: vi.fn(),
      setError: vi.fn(),
      setMessagesLoading: vi.fn(),
      setSessionStatus: vi.fn(),
    }));

    await act(async () => {
      await result.current.loadMessages("ses_jdp", { deviceId: "dev_1", requestDirectory: "/workspace/jdp", silent: true });
    });

    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/jdp"]).toEqual([
      { id: "ses_jdp", title: "JDP session", directory: "/workspace/jdp" },
    ]);
    expect(useWebStore.getState().hasOlderSessionsByProjectKey["dev_1:/workspace/jdp"]).toBe(true);
  });
});
