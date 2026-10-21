import { afterEach, describe, expect, it, vi } from "vitest";
import { piEventsURL } from "./api";

describe("client identity on device event streams", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds the client id to the device event stream url", () => {
    const url = piEventsURL("dev_1", "pis_1", undefined, "client_1");
    expect(url).toContain("/api/devices/dev_1/coding-agent/events?");
    expect(url).toContain("clientId=client_1");
    expect(url).toContain("sessionId=pis_1");
  });

  it("keeps the device event stream url unchanged without a client id", () => {
    const url = piEventsURL("dev_1", "pis_1");
    expect(url).toBe("/api/devices/dev_1/coding-agent/events?sessionId=pis_1");
  });

  it("keeps the baseline parameters next to the client id", () => {
    const url = piEventsURL("dev_1", "pis_1", { sessionId: "pis_1", messageId: "pim_1" }, "client_1");
    expect(url).toContain("baselineSessionId=pis_1");
    expect(url).toContain("baselineMessageId=pim_1");
    expect(url).toContain("clientId=client_1");
  });
});
