import { describe, expect, it } from "vitest";
import { isCurrentNotificationTarget } from "./App";

describe("isCurrentNotificationTarget", () => {
  it("matches the current device, project, and session", () => {
    expect(isCurrentNotificationTarget(
      { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" },
      "dev_1",
      "/workspace/app",
      "ses_1",
    )).toBe(true);
  });

  it("does not match a different session", () => {
    expect(isCurrentNotificationTarget(
      { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_2" },
      "dev_1",
      "/workspace/app",
      "ses_1",
    )).toBe(false);
  });
});
