import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("App event subscriptions", () => {
  it("subscribes to opencode events once per device", async () => {
    const eventSourceURLs: string[] = [];
    class CapturingEventSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 1;
      constructor(url: string | URL) {
        super();
        eventSourceURLs.push(String(url));
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", CapturingEventSource);
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "/Users/alice/work/code-mirror" });
    mockFetch([
      { path: "/api/me", body: user("alice", "member") },
      { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
    ]);

    renderApp();

    await screen.findByText("alice");
    await waitFor(() => expect(eventSourceURLs).toEqual(["/api/devices/dev_1/opencode/events"]));
  });
});
