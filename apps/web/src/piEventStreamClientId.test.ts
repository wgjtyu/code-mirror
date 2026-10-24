import { afterEach, describe, expect, it, vi } from "vitest";
import { piEventsURL } from "./api";

describe("client identity on device event streams", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds the client id to the device event stream url", () => {
    const url = piEventsURL("dev_1", "native_1", undefined, "client_1");
    expect(url).toContain("/api/devices/dev_1/coding-agent/events?");
    expect(url).toContain("clientId=client_1");
    expect(url).toContain("sessionId=native_1");
  });

  it("keeps the device event stream url unchanged without a client id", () => {
    const url = piEventsURL("dev_1", "native_1");
    expect(url).toBe("/api/devices/dev_1/coding-agent/events?sessionId=native_1");
  });

  it("keeps the baseline parameters next to the client id", () => {
    const url = piEventsURL("dev_1", "native_1", { sessionId: "native_1", messageId: "pim_1" }, "client_1");
    expect(url).toContain("baselineSessionId=native_1");
    expect(url).toContain("baselineMessageId=pim_1");
    expect(url).toContain("clientId=client_1");
  });
});
