import { describe, expect, it } from "vitest";
import { purgeDeviceState, sanitizePersistedState } from "./deviceStatePurge";

describe("purgeDeviceState", () => {
  it("removes device and session-targeted notifications from the unread prefix", () => {
    const state = purgeDeviceState(
      {
        sessionsByProjectKey: {
          "dev_deleted:/project": [{ id: "ses_deleted" }],
          "dev_kept:/project": [{ id: "ses_kept" }],
        },
        notificationHistory: [
          { id: "direct", target: { deviceId: "dev_deleted" } },
          { id: "session", target: { sessionID: "ses_deleted" } },
          { id: "kept-unread", target: { deviceId: "dev_kept" } },
          { id: "kept-read", target: { sessionID: "ses_kept" } },
        ],
        notificationUnreadCount: 3,
        sendShortcut: "ctrl-enter",
      },
      "dev_deleted",
    );

    expect(state.notificationHistory).toEqual([
      { id: "kept-unread", target: { deviceId: "dev_kept" } },
      { id: "kept-read", target: { sessionID: "ses_kept" } },
    ]);
    expect(state.notificationUnreadCount).toBe(1);
    expect(state.sendShortcut).toBe("ctrl-enter");
  });

  it("sanitizes persisted notification history with malformed unread counts", () => {
    const value = JSON.stringify({
      state: {
        sessionProjectIndex: {
          ses_deleted: { deviceId: "dev_deleted", projectPath: "/project" },
        },
        notificationHistory: [
          { id: "session", target: { sessionID: "ses_deleted" } },
          { id: "keep", target: { deviceId: "dev_kept" } },
        ],
        notificationUnreadCount: "invalid",
      },
      version: 1,
    });

    expect(
      JSON.parse(sanitizePersistedState(value, ["dev_deleted"])).state,
    ).toMatchObject({
      notificationHistory: [{ id: "keep", target: { deviceId: "dev_kept" } }],
      notificationUnreadCount: 0,
    });
  });
});
