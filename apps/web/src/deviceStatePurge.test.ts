import { describe, expect, it } from "vitest";
import { purgeDeviceState, purgeSessionState, sanitizePersistedState } from "./deviceStatePurge";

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

describe("purgeSessionState", () => {
  it("removes the session from runtime status maps and main-session IDs while preserving other projects", () => {
    const state = purgeSessionState(
      {
        sessionRuntimeStatusByProjectKey: {
          "dev_1:/repo": { ses_target: "busy", ses_kept: "idle" },
          "dev_1:/other": { ses_other: "busy" },
        },
        mainSessionIDsByProjectKey: {
          "dev_1:/repo": ["ses_target", "ses_kept"],
          "dev_1:/other": ["ses_other"],
        },
        sendShortcut: "ctrl-enter",
      },
      "dev_1",
      "ses_target",
    );

    expect(state.sessionRuntimeStatusByProjectKey).toEqual({
      "dev_1:/repo": { ses_kept: "idle" },
      "dev_1:/other": { ses_other: "busy" },
    });
    expect(state.mainSessionIDsByProjectKey).toEqual({
      "dev_1:/repo": ["ses_kept"],
      "dev_1:/other": ["ses_other"],
    });
    expect(state.sendShortcut).toBe("ctrl-enter");
  });

  it("drops the runtime status map entry entirely when its last session is purged", () => {
    const state = purgeSessionState(
      {
        sessionRuntimeStatusByProjectKey: {
          "dev_1:/repo": { ses_target: "busy" },
        },
        mainSessionIDsByProjectKey: {
          "dev_1:/repo": ["ses_target"],
        },
      },
      "dev_1",
      "ses_target",
    );
    expect(state.sessionRuntimeStatusByProjectKey).toEqual({});
    expect(state.mainSessionIDsByProjectKey).toEqual({});
  });

  it("removes session-targeted notifications and decrements unread count by !readAt", () => {
    const state = purgeSessionState(
      {
        notificationHistory: [
          { id: "first", target: { sessionID: "ses_target" }, readAt: undefined },
          { id: "read", target: { sessionID: "ses_target" }, readAt: "2026-01-01T00:00:00Z" },
          { id: "second", target: { sessionID: "ses_kept" }, readAt: undefined },
          { id: "third", target: { sessionID: "ses_target" }, readAt: undefined },
          { id: "kept-other-device", target: { sessionID: "ses_target", deviceId: "dev_other" }, readAt: undefined },
        ],
        notificationUnreadCount: 3,
      },
      "dev_1",
      "ses_target",
    );
    expect(state.notificationHistory).toEqual([
      { id: "second", target: { sessionID: "ses_kept" }, readAt: undefined },
      { id: "kept-other-device", target: { sessionID: "ses_target", deviceId: "dev_other" }, readAt: undefined },
    ]);
    // Only the two unread (no readAt) ses_target items are counted as removed
    // unread; the one with readAt was already read. The notification targeted
    // at dev_other is preserved because its deviceId does not match.
    expect(state.notificationUnreadCount).toBe(1);
  });

  it("preserves session-targeted notifications when their target deviceId does not match the purged device", () => {
    const state = purgeSessionState(
      {
        notificationHistory: [
          { id: "other-device", target: { sessionID: "ses_target", deviceId: "dev_other" }, readAt: undefined },
        ],
        notificationUnreadCount: 1,
      },
      "dev_1",
      "ses_target",
    );
    expect(state.notificationHistory).toHaveLength(1);
    expect(state.notificationUnreadCount).toBe(1);
  });

  it("removes composite session state only for the target device", () => {
    const targetDeferred = ["opencode", "dev_1", "/workspace/app", "ses_target", "permission", "p_1"].map(encodeURIComponent).join(":");
    const keptDeferred = ["opencode", "dev_2", "/workspace/app", "ses_target", "permission", "p_2"].map(encodeURIComponent).join(":");
    const state = purgeSessionState(
      {
        sessionProjectIndex: {
          ses_target: { deviceId: "dev_2", projectPath: "/other" },
          "dev_1:ses_target": { deviceId: "dev_1", projectPath: "/workspace/app" },
          "dev_2:ses_target": { deviceId: "dev_2", projectPath: "/other" },
        },
        piApprovalCursors: { "dev_1:ses_target": { epoch: "a", sequence: 1 }, "dev_2:ses_target": { epoch: "b", sequence: 1 } },
        piApprovalRetiredEpochs: { "dev_1:ses_target": ["old-a"], "dev_2:ses_target": ["old-b"] },
        inboxHistory: [
          { id: "perm", kind: "permission", item: { deviceId: "dev_1", sessionID: "ses_target", id: "p_1" }, response: "once", respondedAt: 1 },
          { id: "kept", kind: "permission", item: { deviceId: "dev_1", sessionID: "ses_kept", id: "p_2" }, response: "once", respondedAt: 2 },
        ],
        deferredInboxKeys: [targetDeferred, keptDeferred],
      },
      "dev_1",
      "ses_target",
    );
    expect(state.inboxHistory).toHaveLength(1);
    expect(state.inboxHistory[0].id).toBe("kept");
    expect(state.sessionProjectIndex).toEqual({
      ses_target: { deviceId: "dev_2", projectPath: "/other" },
      "dev_2:ses_target": { deviceId: "dev_2", projectPath: "/other" },
    });
    expect(state.piApprovalCursors).toEqual({ "dev_2:ses_target": { epoch: "b", sequence: 1 } });
    expect(state.piApprovalRetiredEpochs).toEqual({ "dev_2:ses_target": ["old-b"] });
    expect(state.deferredInboxKeys).toEqual([keptDeferred]);
  });

  it("preserves unrelated state fields and other device data untouched", () => {
    const state = purgeSessionState(
      {
        sessionRuntimeStatusByProjectKey: {
          "dev_2:/repo": { ses_target: "busy" },
        },
        mainSessionIDsByProjectKey: {
          "dev_2:/repo": ["ses_target"],
        },
        sendShortcut: "ctrl-enter",
      },
      "dev_1",
      "ses_target",
    );
    expect(state.sessionRuntimeStatusByProjectKey).toEqual({
      "dev_2:/repo": { ses_target: "busy" },
    });
    expect(state.mainSessionIDsByProjectKey).toEqual({
      "dev_2:/repo": ["ses_target"],
    });
    expect(state.sendShortcut).toBe("ctrl-enter");
  });
});
