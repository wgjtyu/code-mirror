import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  deleteCachedSessionMessages,
  flushPendingMessageCacheWrites,
  getCachedSessionMessages,
  SESSION_MESSAGE_CACHE_LIMIT,
  setCachedSessionMessages,
} from "./messageCacheDb";
import { publishIndexedDbPurgeSignal } from "./indexedDbStorage";
import {
  createAttachmentDraftToken,
  flushPromptAttachmentDraftWrites,
  getPromptAttachmentDraftStats,
  readPromptAttachmentDraft,
  resetPromptAttachmentDraftStateForTests,
  writePromptAttachmentDraft,
} from "./promptAttachmentDraftDb";
import * as promptAttachmentDraftDb from "./promptAttachmentDraftDb";
import { useWebStore } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";
import { defaultPrintMarginsMm } from "./printSettings";

function makeFile(name: string, type: string, size: number): File {
  return new File([new Uint8Array(size)], name, { type });
}

async function deleteDatabaseForTests(): Promise<void> {
  const request = indexedDB.deleteDatabase("code-mirror-web-state");
  await new Promise<void>((resolve, reject) => {
    request.onsuccess = () => resolve();
    request.onerror = () => reject(new Error("Failed to delete test database"));
    request.onblocked = () =>
      reject(new Error("Test database delete blocked: unclosed IDB handles in prior test"));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useWebStore.setState({
    devices: [],
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionsByProjectKey: {},
    selectedSessionIdByProjectKey: {},
    hasOlderSessionsByProjectKey: {},
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    sessionRuntimeStatusByProjectKey: {},
    mainSessionIDsByProjectKey: {},
    selectedSessionId: "",
    currentUserId: "",
    messages: [],
    messagesBySessionKey: {},
    messageSyncAnchorBySessionKey: {},
    messageNextCursorBySessionKey: {},
    todosBySessionKey: {},
    olderMessagesAvailableBySessionId: {},
    modelLimits: {},
    selectedModelBySessionId: {},
    promptDraftBySessionId: {},
    promptAgentBySessionId: {},
    promptAgent: "build",
    sendShortcut: "shift-enter",
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: true,
    soundAlertsEnabled: true,
    soundAlertVolume: 0.6,
    printMarginsMm: defaultPrintMarginsMm(),
    printDebugEnabled: false,
    printFontPreset: "system",
    printCustomFontFamily: "",
    printFontSizePt: 11,
    pendingTaskSessionIds: [],
    pendingTaskSessions: {},
    recentIdleSessions: {},
    notificationHistory: [],
    notificationUnreadCount: 0,
    pendingPermissions: [],
    pendingQuestions: [],
    inboxHistory: [],
    deferredInboxKeys: [],
  });

});

describe("web store", () => {
  it("restores a target keyed cache when binding a different identity", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_a",
      selectedSessionId: "ses_a",
      messages: [{ info: { id: "a" }, parts: [] }],
      messagesBySessionKey: {
        "dev_b:ses_b": [{ info: { id: "b" }, parts: [] }],
      },
    });
    useWebStore.getState().bindSelectedSession("dev_b", "ses_b");
    expect(
      useWebStore.getState().messages.map((message) => message.info.id),
    ).toEqual(["b"]);
  });

  it("clears the projection when binding a different identity with no keyed cache", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_a",
      selectedSessionId: "ses_a",
      messages: [{ info: { id: "a" }, parts: [] }],
      messagesBySessionKey: {},
    });
    useWebStore.getState().bindSelectedSession("dev_b", "ses_b");
    expect(useWebStore.getState().messages).toEqual([]);
  });

  it("clears sessions when binding a different device", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_a",
      sessions: [{ id: "ses_a" }],
    });
    useWebStore.getState().bindSelectedSession("dev_b", "ses_b");
    expect(useWebStore.getState().sessions).toEqual([]);
  });

  it("preserves sessions when binding another session on the same device", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_a",
      sessions: [{ id: "ses_a" }],
    });
    useWebStore.getState().bindSelectedSession("dev_a", "ses_b");
    expect(useWebStore.getState().sessions).toEqual([{ id: "ses_a" }]);
  });

  it("preserves a 1000-message live projection for the same exact identity", () => {
    const messages = Array.from({ length: 1000 }, (_, index) => ({
      info: { id: `m${index}` },
      parts: [],
    }));
    useWebStore.setState({
      selectedDeviceId: "dev_a",
      selectedSessionId: "ses_a",
      messages,
      messagesBySessionKey: { "dev_a:ses_a": messages.slice(-500) },
    });
    useWebStore.getState().bindSelectedSession("dev_a", "ses_a");
    expect(useWebStore.getState().messages).toHaveLength(1000);
  });
  it("purges only one device's workspace caches, notifications, and preserves preferences", async () => {
    useWebStore.setState({
      devices: [
        {
          id: "dev_deleted",
          name: "Deleted",
          revoked: false,
          online: false,
          createdAt: "",
        },
        {
          id: "dev_kept",
          name: "Kept",
          revoked: false,
          online: true,
          createdAt: "",
        },
      ],
      selectedDeviceId: "dev_deleted",
      projectPath: "/deleted",
      activeProjectPath: "/deleted",
      sessions: [{ id: "ses_deleted" }],
      selectedSessionId: "ses_deleted",
      messages: [{ info: { id: "msg_deleted" }, parts: [] }],
      sessionsByProjectKey: {
        "dev_deleted:/deleted": [{ id: "ses_deleted" }],
        "dev_kept:/kept": [{ id: "ses_kept" }],
      },
      projectsByDeviceId: {
        dev_deleted: [{ id: "p_deleted", worktree: "/deleted" }],
        dev_kept: [{ id: "p_kept", worktree: "/kept" }],
      },
      messagesBySessionKey: {
        "dev_deleted:ses_deleted": [{ info: { id: "msg_deleted" }, parts: [] }],
        "dev_kept:ses_kept": [{ info: { id: "msg_kept" }, parts: [] }],
      },
      todosBySessionKey: {
        "dev_deleted:ses_deleted": [
          {
            id: "todo_deleted",
            content: "gone",
            status: "pending",
            priority: "high",
          },
        ],
        "dev_kept:ses_kept": [
          {
            id: "todo_kept",
            content: "kept",
            status: "pending",
            priority: "high",
          },
        ],
      },
      selectedModelBySessionId: {
        ses_deleted: { providerID: "p", modelID: "gone" },
        ses_kept: { providerID: "p", modelID: "kept" },
      },
      pendingTaskSessionIds: ["ses_deleted", "ses_kept"],
      pendingTaskSessions: {
        ses_deleted: {
          sessionID: "ses_deleted",
          deviceId: "dev_deleted",
          createdAt: 1,
        },
        ses_kept: { sessionID: "ses_kept", deviceId: "dev_kept", createdAt: 1 },
      },
      pendingPermissions: [
        {
          id: "perm",
          deviceId: "dev_deleted",
          projectPath: "/deleted",
          sessionID: "ses_deleted",
          title: "gone",
          createdAt: 1,
        },
      ],
      notificationHistory: [
        {
          id: "deleted-device",
          title: "Delete",
          message: "history",
          createdAt: 3,
          target: { deviceId: "dev_deleted" },
        },
        {
          id: "deleted-session",
          title: "Delete",
          message: "history",
          createdAt: 2,
          target: { sessionID: "ses_deleted" },
        },
        { id: "notice", title: "Keep", message: "history", createdAt: 1 },
      ],
      notificationUnreadCount: 2,
      sendShortcut: "ctrl-enter",
    });

    await useWebStore.getState().purgeDeviceData("dev_deleted");

    expect(useWebStore.getState()).toMatchObject({
      devices: [{ id: "dev_kept" }],
      selectedDeviceId: "",
      projectPath: "",
      activeProjectPath: "",
      sessions: [],
      selectedSessionId: "",
      messages: [],
      sessionsByProjectKey: { "dev_kept:/kept": [{ id: "ses_kept" }] },
      projectsByDeviceId: { dev_kept: [{ id: "p_kept", worktree: "/kept" }] },
      messagesBySessionKey: {
        "dev_kept:ses_kept": [{ info: { id: "msg_kept" }, parts: [] }],
      },
      todosBySessionKey: {
        "dev_kept:ses_kept": [
          {
            id: "todo_kept",
            content: "kept",
            status: "pending",
            priority: "high",
          },
        ],
      },
      selectedModelBySessionId: {
        ses_kept: { providerID: "p", modelID: "kept" },
      },
      pendingTaskSessionIds: ["ses_kept"],
      notificationHistory: [
        { id: "notice", title: "Keep", message: "history", createdAt: 1 },
      ],
      notificationUnreadCount: 0,
      sendShortcut: "ctrl-enter",
    });
  });
  it("purges session-scoped settings inferred only from a device-prefixed message cache", async () => {
    useWebStore.setState({
      messagesBySessionKey: {
        "dev_deleted:orphan_session": [{ info: { id: "message" }, parts: [] }],
        "dev_kept:kept_session": [],
      },
      selectedModelBySessionId: {
        orphan_session: { providerID: "provider", modelID: "deleted" },
        kept_session: { providerID: "provider", modelID: "kept" },
      },
      promptDraftBySessionId: {
        orphan_session: "deleted draft",
        kept_session: "kept draft",
      },
      promptAgentBySessionId: { orphan_session: "plan", kept_session: "build" },
      olderMessagesAvailableBySessionId: {
        orphan_session: true,
        kept_session: true,
      },
    });

    await useWebStore.getState().purgeDeviceData("dev_deleted");

    expect(useWebStore.getState()).toMatchObject({
      messagesBySessionKey: { "dev_kept:kept_session": [] },
      selectedModelBySessionId: {
        kept_session: { providerID: "provider", modelID: "kept" },
      },
      promptDraftBySessionId: { kept_session: "kept draft" },
      promptAgentBySessionId: { kept_session: "build" },
      olderMessagesAvailableBySessionId: { kept_session: true },
    });
  });
  it("purges session-scoped records indexed only by a deleted device", async () => {
    useWebStore.setState({
      sessionProjectIndex: {
        orphan: { projectPath: "/deleted", deviceId: "dev_deleted" },
        kept: { projectPath: "/kept", deviceId: "dev_kept" },
      },
      selectedModelBySessionId: {
        orphan: { providerID: "provider", modelID: "deleted" },
        kept: { providerID: "provider", modelID: "kept" },
      },
      promptDraftBySessionId: { orphan: "deleted", kept: "kept" },
      recentIdleSessions: {
        orphan: { sessionID: "orphan", createdAt: 1 },
        kept: { sessionID: "kept", createdAt: 1 },
      },
    });

    await useWebStore.getState().purgeDeviceData("dev_deleted");

    expect(useWebStore.getState().sessionProjectIndex).toEqual({
      kept: { projectPath: "/kept", deviceId: "dev_kept" },
    });
    expect(useWebStore.getState().selectedModelBySessionId).toEqual({
      kept: { providerID: "provider", modelID: "kept" },
    });
    expect(useWebStore.getState().promptDraftBySessionId).toEqual({
      kept: "kept",
    });
    expect(useWebStore.getState().recentIdleSessions).toEqual({
      kept: { sessionID: "kept", createdAt: 1 },
    });
  });
  it("purges a single revoked session's state while preserving other sessions and their IndexedDB caches", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_revoked",
      messages: [{ info: { id: "msg_revoked" }, parts: [] }],
      sessions: [{ id: "ses_revoked" }, { id: "ses_kept" }],
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_revoked" },
          { id: "ses_kept" },
        ],
      },
      selectedSessionIdByProjectKey: {
        "dev_1:/workspace/app": "ses_revoked",
      },
      sessionProjectIndex: {
        ses_revoked: { projectPath: "/workspace/app", deviceId: "dev_1" },
        ses_kept: { projectPath: "/workspace/app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_revoked": [{ info: { id: "msg_revoked" }, parts: [] }],
        "dev_1:ses_kept": [{ info: { id: "msg_kept" }, parts: [] }],
      },
      messageSyncAnchorBySessionKey: {
        "dev_1:ses_revoked": "anchor_revoked",
        "dev_1:ses_kept": "anchor_kept",
      },
      messageNextCursorBySessionKey: {
        "dev_1:ses_revoked": "cursor_revoked",
        "dev_1:ses_kept": "cursor_kept",
      },
      todosBySessionKey: {
        "dev_1:ses_revoked": [
          {
            id: "todo_revoked",
            content: "gone",
            status: "pending",
            priority: "high",
          },
        ],
        "dev_1:ses_kept": [
          {
            id: "todo_kept",
            content: "kept",
            status: "pending",
            priority: "high",
          },
        ],
      },
      olderMessagesAvailableBySessionId: {
        ses_revoked: true,
        ses_kept: true,
      },
      selectedModelBySessionId: {
        ses_revoked: { providerID: "provider", modelID: "gone" },
        ses_kept: { providerID: "provider", modelID: "kept" },
      },
      promptDraftBySessionId: {
        ses_revoked: "gone draft",
        ses_kept: "kept draft",
      },
      promptAgentBySessionId: { ses_revoked: "plan", ses_kept: "build" },
      observedSessionActivityByKey: {
        "dev_1:ses_revoked": 1,
        "dev_1:ses_kept": 2,
      },
      recentIdleSessions: {
        ses_revoked: { sessionID: "ses_revoked", createdAt: 1 },
        ses_kept: { sessionID: "ses_kept", createdAt: 1 },
      },
      pendingTaskSessionIds: ["ses_revoked", "ses_kept"],
      pendingTaskSessions: {
        ses_revoked: { sessionID: "ses_revoked", deviceId: "dev_1", createdAt: 1 },
        ses_kept: { sessionID: "ses_kept", deviceId: "dev_1", createdAt: 1 },
      },
      pendingPermissions: [
        {
          id: "perm",
          deviceId: "dev_1",
          sessionID: "ses_revoked",
          projectPath: "/workspace/app",
          title: "gone",
          createdAt: 1,
        },
      ],
    });
    await setCachedSessionMessages("dev_1:ses_revoked", [
      { info: { id: "disk_revoked", createdTime: 1 }, parts: [] },
    ]);
    await setCachedSessionMessages("dev_1:ses_kept", [
      { info: { id: "disk_kept", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();

    await useWebStore.getState().purgeSessionData("dev_1", "ses_revoked");

    expect(useWebStore.getState()).toMatchObject({
      selectedSessionId: "",
      messages: [],
      sessions: [{ id: "ses_kept" }],
      sessionsByProjectKey: { "dev_1:/workspace/app": [{ id: "ses_kept" }] },
      selectedSessionIdByProjectKey: { "dev_1:/workspace/app": "" },
      sessionProjectIndex: {
        ses_kept: { projectPath: "/workspace/app", deviceId: "dev_1" },
      },
      messagesBySessionKey: {
        "dev_1:ses_kept": [{ info: { id: "msg_kept" }, parts: [] }],
      },
      messageSyncAnchorBySessionKey: { "dev_1:ses_kept": "anchor_kept" },
      messageNextCursorBySessionKey: { "dev_1:ses_kept": "cursor_kept" },
      todosBySessionKey: {
        "dev_1:ses_kept": [
          {
            id: "todo_kept",
            content: "kept",
            status: "pending",
            priority: "high",
          },
        ],
      },
      olderMessagesAvailableBySessionId: { ses_kept: true },
      selectedModelBySessionId: {
        ses_kept: { providerID: "provider", modelID: "kept" },
      },
      promptDraftBySessionId: { ses_kept: "kept draft" },
      promptAgentBySessionId: { ses_kept: "build" },
      observedSessionActivityByKey: { "dev_1:ses_kept": 2 },
      recentIdleSessions: {
        ses_kept: { sessionID: "ses_kept", createdAt: 1 },
      },
      pendingTaskSessionIds: ["ses_kept"],
      pendingPermissions: [],
    });
    expect(await getCachedSessionMessages("dev_1:ses_revoked")).toEqual([]);
    expect(
      (await getCachedSessionMessages("dev_1:ses_kept")).map(
        (message) => message.info.id,
      ),
    ).toEqual(["disk_kept"]);
    await deleteCachedSessionMessages("dev_1:ses_kept");
  });
  it("purges every session of a revoked project while preserving other projects and devices", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const revokedProjectSession = "ses_proj_revoked";
    const keptSession = "ses_proj_kept";
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: revokedProjectSession,
      messages: [{ info: { id: "msg_app" }, parts: [] }],
      sessions: [{ id: revokedProjectSession }, { id: keptSession }],
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [{ id: revokedProjectSession }],
        "dev_1:/workspace/other": [{ id: keptSession }],
      },
      selectedSessionIdByProjectKey: {
        "dev_1:/workspace/app": revokedProjectSession,
        "dev_1:/workspace/other": keptSession,
      },
      sessionProjectIndex: {
        [revokedProjectSession]: {
          projectPath: "/workspace/app",
          projectID: "proj_app",
          deviceId: "dev_1",
        },
        [keptSession]: {
          projectPath: "/workspace/other",
          projectID: "proj_other",
          deviceId: "dev_1",
        },
      },
      messagesBySessionKey: {
        [`dev_1:${revokedProjectSession}`]: [
          { info: { id: "msg_app" }, parts: [] },
        ],
        [`dev_1:${keptSession}`]: [{ info: { id: "msg_kept" }, parts: [] }],
      },
      messageSyncAnchorBySessionKey: {
        [`dev_1:${revokedProjectSession}`]: "anchor_app",
        [`dev_1:${keptSession}`]: "anchor_kept",
      },
      messageNextCursorBySessionKey: {
        [`dev_1:${revokedProjectSession}`]: "cursor_app",
        [`dev_1:${keptSession}`]: "cursor_kept",
      },
      todosBySessionKey: {
        [`dev_1:${revokedProjectSession}`]: [
          { id: "todo_app", content: "gone", status: "pending", priority: "medium" },
        ],
      },
      olderMessagesAvailableBySessionId: {
        [revokedProjectSession]: true,
        [keptSession]: true,
      },
      selectedModelBySessionId: {
        [revokedProjectSession]: { providerID: "p", modelID: "app" },
        [keptSession]: { providerID: "p", modelID: "kept" },
      },
      promptDraftBySessionId: {
        [revokedProjectSession]: "app draft",
        [keptSession]: "kept draft",
      },
      promptAgentBySessionId: {
        [revokedProjectSession]: "plan",
        [keptSession]: "build",
      },
      observedSessionActivityByKey: {
        [`dev_1:${revokedProjectSession}`]: 1,
        [`dev_1:${keptSession}`]: 2,
      },
      recentIdleSessions: {
        [revokedProjectSession]: { sessionID: revokedProjectSession, createdAt: 1 },
        [keptSession]: { sessionID: keptSession, createdAt: 1 },
      },
      pendingTaskSessionIds: [revokedProjectSession, keptSession],
      pendingTaskSessions: {
        [revokedProjectSession]: {
          sessionID: revokedProjectSession,
          deviceId: "dev_1",
          createdAt: 1,
        },
        [keptSession]: {
          sessionID: keptSession,
          deviceId: "dev_1",
          createdAt: 1,
        },
      },
      pendingPermissions: [
        {
          id: "perm",
          deviceId: "dev_1",
          sessionID: revokedProjectSession,
          projectPath: "/workspace/app",
          title: "gone",
          createdAt: 1,
        },
      ],
    });
    await setCachedSessionMessages(`dev_1:${revokedProjectSession}`, [
      { info: { id: "disk_app", createdTime: 1 }, parts: [] },
    ]);
    await setCachedSessionMessages(`dev_1:${keptSession}`, [
      { info: { id: "disk_kept", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();

    await useWebStore.getState().purgeProjectSessions("dev_1", [
      revokedProjectSession,
      "ses_proj_unknown",
    ]);

    expect(useWebStore.getState()).toMatchObject({
      selectedSessionId: "",
      messages: [],
      sessions: [{ id: keptSession }],
      sessionsByProjectKey: { "dev_1:/workspace/other": [{ id: keptSession }] },
      selectedSessionIdByProjectKey: {
        "dev_1:/workspace/other": keptSession,
      },
      sessionProjectIndex: {
        [keptSession]: {
          projectPath: "/workspace/other",
          projectID: "proj_other",
          deviceId: "dev_1",
        },
      },
      messagesBySessionKey: {
        [`dev_1:${keptSession}`]: [{ info: { id: "msg_kept" }, parts: [] }],
      },
      messageSyncAnchorBySessionKey: { [`dev_1:${keptSession}`]: "anchor_kept" },
      messageNextCursorBySessionKey: { [`dev_1:${keptSession}`]: "cursor_kept" },
      todosBySessionKey: {},
      olderMessagesAvailableBySessionId: { [keptSession]: true },
      selectedModelBySessionId: {
        [keptSession]: { providerID: "p", modelID: "kept" },
      },
      promptDraftBySessionId: { [keptSession]: "kept draft" },
      promptAgentBySessionId: { [keptSession]: "build" },
      observedSessionActivityByKey: { [`dev_1:${keptSession}`]: 2 },
      recentIdleSessions: {
        [keptSession]: { sessionID: keptSession, createdAt: 1 },
      },
      pendingTaskSessionIds: [keptSession],
      pendingPermissions: [],
    });
    expect(await getCachedSessionMessages(`dev_1:${revokedProjectSession}`)).toEqual([]);
    expect(
      (await getCachedSessionMessages(`dev_1:${keptSession}`)).map(
        (message) => message.info.id,
      ),
    ).toEqual(["disk_kept"]);
    await deleteCachedSessionMessages(`dev_1:${keptSession}`);
  });

  it("purges attachment-only drafts for a revoked project while preserving authorized project drafts", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
    const file = new File(
      [new Blob([new Uint8Array(1000)], { type: "image/png" })],
      "a.png",
      { type: "image/png" },
    );
    const revokedToken = createAttachmentDraftToken();
    const keptToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft(
      "dev_1", "ses_revoked_orphan", "usr_1", [file],
      "/workspace/app", revokedToken,
    );
    await writePromptAttachmentDraft(
      "dev_1", "ses_kept_orphan", "usr_1", [file],
      "/workspace/other", keptToken,
    );
    await flushPromptAttachmentDraftWrites();

    // Verify both drafts exist before purge
    const beforeRevoked = await readPromptAttachmentDraft("dev_1", "ses_revoked_orphan", "usr_1");
    const beforeKept = await readPromptAttachmentDraft("dev_1", "ses_kept_orphan", "usr_1");
    expect(beforeRevoked).not.toBeNull();
    expect(beforeKept).not.toBeNull();

    await useWebStore.getState().purgeProjectSessions(
      "dev_1", [], "/workspace/app",
    );
    await flushPromptAttachmentDraftWrites();

    const revokedDraft = await readPromptAttachmentDraft("dev_1", "ses_revoked_orphan", "usr_1");
    expect(revokedDraft).toBeNull();

    const keptDraft = await readPromptAttachmentDraft("dev_1", "ses_kept_orphan", "usr_1");
    expect(keptDraft).not.toBeNull();
  });

  it("strips known session state synchronously even when attachment project purge fails", async () => {
    resetPromptAttachmentDraftStateForTests();
    const revokedSession = "ses_app";
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: revokedSession,
      activeProjectPath: "/workspace/app",
      sessions: [{ id: revokedSession }],
      sessionsByProjectKey: { "dev_1:/workspace/app": [{ id: revokedSession }] },
      sessionProjectIndex: {
        [revokedSession]: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messages: [{ info: { id: "m1" }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_app": [{ info: { id: "m1" }, parts: [] }] },
      promptDraftBySessionId: { ses_app: "draft" },
    });

    await useWebStore.getState().purgeProjectSessions("dev_1", [revokedSession], "/workspace/app");

    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().sessions).toEqual([]);
    expect(useWebStore.getState().promptDraftBySessionId).toEqual({});
  });

  it("strips known session state synchronously before the attachment project scan resolves", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
    const revokedSession = "ses_sync";
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: revokedSession,
      activeProjectPath: "/workspace/app",
      sessions: [{ id: revokedSession }],
      sessionsByProjectKey: { "dev_1:/workspace/app": [{ id: revokedSession }] },
      sessionProjectIndex: {
        [revokedSession]: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messages: [{ info: { id: "m1" }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_sync": [{ info: { id: "m1" }, parts: [] }] },
      promptDraftBySessionId: { ses_sync: "draft sync" },
    });

    const writeSpy = vi
      .spyOn(promptAttachmentDraftDb, "deletePromptAttachmentDraftsForProject")
      .mockImplementation(() => new Promise<string[]>(() => {}));

    void useWebStore.getState().purgeProjectSessions(
      "dev_1", [revokedSession], "/workspace/app",
    );

    // Known state is gone BEFORE the deferred scan resolves.
    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().sessions).toEqual([]);
    expect(useWebStore.getState().promptDraftBySessionId).toEqual({});

    writeSpy.mockRestore();
  });

  it("keeps known session state stripped when attachment project scan rejects", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
    const revokedSession = "ses_fail";
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: revokedSession,
      activeProjectPath: "/workspace/app",
      sessions: [{ id: revokedSession }],
      sessionsByProjectKey: { "dev_1:/workspace/app": [{ id: revokedSession }] },
      sessionProjectIndex: {
        [revokedSession]: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messages: [{ info: { id: "m1" }, parts: [] }],
      messagesBySessionKey: { "dev_1:ses_fail": [{ info: { id: "m1" }, parts: [] }] },
      promptDraftBySessionId: { ses_fail: "draft fail" },
    });

    const writeSpy = vi
      .spyOn(promptAttachmentDraftDb, "deletePromptAttachmentDraftsForProject")
      .mockRejectedValueOnce(new Error("IndexedDB unavailable"));

    await useWebStore.getState().purgeProjectSessions(
      "dev_1", [revokedSession], "/workspace/app",
    );

    expect(useWebStore.getState().selectedSessionId).toBe("");
    expect(useWebStore.getState().sessions).toEqual([]);
    expect(useWebStore.getState().promptDraftBySessionId).toEqual({});
    writeSpy.mockRestore();
  });

  it("purges message-cache records for known sessions before the attachment project scan resolves", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
    const revokedSession = "ses_msg_order";
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: revokedSession,
      activeProjectPath: "/workspace/app",
      sessions: [{ id: revokedSession }],
      sessionsByProjectKey: { "dev_1:/workspace/app": [{ id: revokedSession }] },
      sessionProjectIndex: {
        [revokedSession]: { projectPath: "/workspace/app", projectID: "proj_app", deviceId: "dev_1" },
      },
      messages: [{ info: { id: "m1" }, parts: [] }],
      messagesBySessionKey: { [`dev_1:${revokedSession}`]: [{ info: { id: "m1" }, parts: [] }] },
    });
    await setCachedSessionMessages(`dev_1:${revokedSession}`, [
      { info: { id: "cached_msg", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();

    const scanPromise = new Promise<string[]>(() => {});
    const writeSpy = vi
      .spyOn(promptAttachmentDraftDb, "deletePromptAttachmentDraftsForProject")
      .mockImplementation(() => scanPromise);

    // Do NOT await: the scan mock never resolves, so purgeProjectSessions will
    // hang. The message cache deletion must already be effective.
    void useWebStore.getState().purgeProjectSessions(
      "dev_1", [revokedSession], "/workspace/app",
    );

    // Give the message cache deletion + flush a chance to settle.
    await flushPendingMessageCacheWrites();

    // The message cache tombstone must be effective even though the attachment
    // scan never resolves.
    const cached = await getCachedSessionMessages(`dev_1:${revokedSession}`);
    expect(cached).toEqual([]);

    writeSpy.mockRestore();
  });
  it("strips a session from Zustand state when a remote session purge signal arrives, preserving other sessions", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_revoked",
      messages: [{ info: { id: "msg_revoked" }, parts: [] }],
      messagesBySessionKey: {
        "dev_1:ses_revoked": [{ info: { id: "msg_revoked" }, parts: [] }],
        "dev_1:ses_kept": [{ info: { id: "msg_kept" }, parts: [] }],
      },
      messageSyncAnchorBySessionKey: {
        "dev_1:ses_revoked": "anchor_revoked",
        "dev_1:ses_kept": "anchor_kept",
      },
      messageNextCursorBySessionKey: {
        "dev_1:ses_revoked": "cursor_revoked",
        "dev_1:ses_kept": "cursor_kept",
      },
      todosBySessionKey: {
        "dev_1:ses_revoked": [
          { id: "todo_revoked", content: "gone", status: "pending", priority: "medium" },
        ],
      },
      olderMessagesAvailableBySessionId: { ses_revoked: true, ses_kept: true },
      selectedModelBySessionId: {
        ses_revoked: { providerID: "p", modelID: "gone" },
        ses_kept: { providerID: "p", modelID: "kept" },
      },
      promptDraftBySessionId: { ses_revoked: "gone draft", ses_kept: "kept draft" },
      promptAgentBySessionId: { ses_revoked: "plan", ses_kept: "build" },
      sessionProjectIndex: {
        ses_revoked: { projectPath: "/workspace/app", deviceId: "dev_1" },
        ses_kept: { projectPath: "/workspace/app", deviceId: "dev_1" },
      },
      observedSessionActivityByKey: { "dev_1:ses_revoked": 1, "dev_1:ses_kept": 2 },
      recentIdleSessions: {
        ses_revoked: { sessionID: "ses_revoked", createdAt: 1 },
        ses_kept: { sessionID: "ses_kept", createdAt: 1 },
      },
      pendingTaskSessionIds: ["ses_revoked", "ses_kept"],
      pendingTaskSessions: {
        ses_revoked: { sessionID: "ses_revoked", deviceId: "dev_1", createdAt: 1 },
        ses_kept: { sessionID: "ses_kept", deviceId: "dev_1", createdAt: 1 },
      },
      pendingPermissions: [
        {
          id: "perm",
          deviceId: "dev_1",
          sessionID: "ses_revoked",
          projectPath: "/workspace/app",
          title: "gone",
          createdAt: 1,
        },
      ],
      pendingQuestions: [
        {
          id: "question",
          deviceId: "dev_1",
          sessionID: "ses_revoked",
          projectPath: "/workspace/app",
          questions: [],
          createdAt: 1,
        },
      ],
    });

    publishIndexedDbPurgeSignal({
      scope: "session",
      deviceId: "dev_1",
      sessionId: "ses_revoked",
    });

    const state = useWebStore.getState();
    expect(state.selectedSessionId).toBe("");
    expect(state.messages).toEqual([]);
    expect(state.messagesBySessionKey).toEqual({
      "dev_1:ses_kept": [{ info: { id: "msg_kept" }, parts: [] }],
    });
    expect(state.messageSyncAnchorBySessionKey).toEqual({
      "dev_1:ses_kept": "anchor_kept",
    });
    expect(state.messageNextCursorBySessionKey).toEqual({
      "dev_1:ses_kept": "cursor_kept",
    });
    expect(state.todosBySessionKey).toEqual({});
    expect(state.olderMessagesAvailableBySessionId).toEqual({ ses_kept: true });
    expect(state.selectedModelBySessionId).toEqual({
      ses_kept: { providerID: "p", modelID: "kept" },
    });
    expect(state.promptDraftBySessionId).toEqual({ ses_kept: "kept draft" });
    expect(state.promptAgentBySessionId).toEqual({ ses_kept: "build" });
    expect(state.sessionProjectIndex).toEqual({
      ses_kept: { projectPath: "/workspace/app", deviceId: "dev_1" },
    });
    expect(state.observedSessionActivityByKey).toEqual({ "dev_1:ses_kept": 2 });
    expect(state.recentIdleSessions).toEqual({
      ses_kept: { sessionID: "ses_kept", createdAt: 1 },
    });
    expect(state.pendingTaskSessionIds).toEqual(["ses_kept"]);
    expect(state.pendingTaskSessions).toEqual({
      ses_kept: { sessionID: "ses_kept", deviceId: "dev_1", createdAt: 1 },
    });
    expect(state.pendingPermissions).toEqual([]);
    expect(state.pendingQuestions).toEqual([]);
    expect(state.sessions).toEqual([]);
  });
  it("purges reload-only durable message sessions and their orphan session metadata", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const deletedWrite = setCachedSessionMessages("dev_deleted:reload_only", [
      { info: { id: "deleted", createdTime: 1 }, parts: [] },
    ]);
    const keptWrite = setCachedSessionMessages("dev_kept:kept", [
      { info: { id: "kept", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await Promise.all([deletedWrite, keptWrite]);
    useWebStore.setState({
      messagesBySessionKey: {},
      notificationHistory: [
        {
          id: "reload-notice",
          title: "Deleted",
          message: "gone",
          createdAt: 1,
          target: { sessionID: "reload_only" },
        },
        {
          id: "kept-notice",
          title: "Kept",
          message: "kept",
          createdAt: 1,
          target: { sessionID: "kept" },
        },
      ],
      notificationUnreadCount: 1,
      selectedModelBySessionId: {
        reload_only: { providerID: "provider", modelID: "deleted" },
        kept: { providerID: "provider", modelID: "kept" },
      },
      promptDraftBySessionId: {
        reload_only: "deleted draft",
        kept: "kept draft",
      },
      promptAgentBySessionId: { reload_only: "plan", kept: "build" },
      olderMessagesAvailableBySessionId: { reload_only: true, kept: true },
    });

    await useWebStore.getState().purgeDeviceData("dev_deleted");

    expect(await getCachedSessionMessages("dev_deleted:reload_only")).toEqual(
      [],
    );
    expect(
      (await getCachedSessionMessages("dev_kept:kept")).map(
        (message) => message.info.id,
      ),
    ).toEqual(["kept"]);
    expect(useWebStore.getState()).toMatchObject({
      selectedModelBySessionId: {
        kept: { providerID: "provider", modelID: "kept" },
      },
      promptDraftBySessionId: { kept: "kept draft" },
      promptAgentBySessionId: { kept: "build" },
      olderMessagesAvailableBySessionId: { kept: true },
      notificationHistory: [
        {
          id: "kept-notice",
          title: "Kept",
          message: "kept",
          createdAt: 1,
          target: { sessionID: "kept" },
        },
      ],
      notificationUnreadCount: 0,
    });
  });
  it("clears sensitive workspace state on reset and keeps promptAgent", () => {
    useWebStore.setState({
      devices: [
        {
          id: "dev_1",
          name: "Mac",
          revoked: false,
          online: true,
          createdAt: "",
        },
      ],
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      sessions: [{ id: "ses_1", title: "Session" }],
      sessionsByProjectKey: {
        "dev_1:/workspace/project": [{ id: "ses_1", title: "Session" }],
      },
      selectedSessionIdByProjectKey: { "dev_1:/workspace/project": "ses_1" },
      hasOlderSessionsByProjectKey: { "dev_1:/workspace/project": true },
      sessionProjectIndex: {
        ses_1: { projectPath: "/workspace/project", title: "Session" },
      },
      projectsByDeviceId: {
        dev_1: [{ id: "proj_1", worktree: "/workspace/project" }],
      },
      selectedSessionId: "ses_1",
      messages: [
        {
          info: { id: "msg_1", role: "assistant" },
          parts: [{ type: "text", text: "secret" }],
        },
      ],
      messagesBySessionKey: {
        "dev_1:ses_1": [
          {
            info: { id: "msg_1", role: "assistant" },
            parts: [{ type: "text", text: "secret" }],
          },
        ],
      },
      messageSyncAnchorBySessionKey: { "dev_1:ses_1": "msg_1" },
      messageNextCursorBySessionKey: { "dev_1:ses_1": "cur_next" },
      todosBySessionKey: {
        "dev_1:ses_1": [
          {
            id: "todo_1",
            content: "Secret task",
            status: "pending",
            priority: "high",
          },
        ],
      },
      olderMessagesAvailableBySessionId: { ses_1: true },
      modelLimits: { "provider/model": { context: 1000 } },
      selectedModelBySessionId: {
        ses_1: { providerID: "provider", modelID: "model" },
      },
      promptDraftBySessionId: { ses_1: "secret draft" },
      promptAgentBySessionId: { ses_1: "build" },
      promptAgent: "plan",
      sendShortcut: "ctrl-enter",
      toastNotificationsEnabled: false,
      desktopNotificationsEnabled: false,
      soundAlertsEnabled: false,
      soundAlertVolume: 0.35,
      printMarginsMm: { top: 24, right: 20, bottom: 16, left: 12 },
      printDebugEnabled: true,
      printFontPreset: "custom",
      printCustomFontFamily: "Inter, sans-serif",
      printFontSizePt: 14,
      pendingTaskSessionIds: ["ses_1"],
      pendingTaskSessions: {
        ses_1: {
          sessionID: "ses_1",
          title: "Session",
          projectPath: "/workspace/project",
          createdAt: 1,
        },
      },
      recentIdleSessions: {
        ses_1: {
          sessionID: "ses_1",
          title: "Session",
          projectPath: "/workspace/project",
          createdAt: 1,
        },
      },
      notificationHistory: [
        {
          id: "n_1",
          title: "Notify",
          message: "Secret",
          color: "blue",
          createdAt: 1,
        },
      ],
      notificationUnreadCount: 1,
      pendingPermissions: [
        {
          id: "perm_1",
          deviceId: "dev_1",
          projectPath: "/workspace/project",
          sessionID: "ses_1",
          title: "Approve",
          createdAt: 1,
        },
      ],
      pendingQuestions: [
        {
          id: "q_1",
          deviceId: "dev_1",
          projectPath: "/workspace/project",
          sessionID: "ses_1",
          questions: [],
          createdAt: 1,
        },
      ],
      inboxHistory: [
        {
          id: "permission:perm_done",
          kind: "permission",
          item: {
            id: "perm_done",
            deviceId: "dev_1",
            projectPath: "/workspace/project",
            sessionID: "ses_1",
            title: "Done",
            createdAt: 1,
          },
          response: "once",
          respondedAt: 2,
        },
      ],
    });

    useWebStore.getState().resetWorkspaceState();

    expect(useWebStore.getState()).toMatchObject({
      devices: [],
      selectedDeviceId: "",
      projectPath: "",
      activeProjectPath: "",
      sessions: [],
      sessionsByProjectKey: {},
      selectedSessionIdByProjectKey: {},
      hasOlderSessionsByProjectKey: {},
      sessionProjectIndex: {},
      projectsByDeviceId: {},
      selectedSessionId: "",
      messages: [],
      messagesBySessionKey: {},
      messageSyncAnchorBySessionKey: {},
      messageNextCursorBySessionKey: {},
      todosBySessionKey: {},
      olderMessagesAvailableBySessionId: {},
      modelLimits: {},
      selectedModelBySessionId: {},
      promptDraftBySessionId: {},
      promptAgentBySessionId: {},
      promptAgent: "plan",
      sendShortcut: "ctrl-enter",
      toastNotificationsEnabled: false,
      desktopNotificationsEnabled: false,
      soundAlertsEnabled: false,
      soundAlertVolume: 0.35,
      printMarginsMm: { top: 24, right: 20, bottom: 16, left: 12 },
      printDebugEnabled: true,
      printFontPreset: "custom",
      printCustomFontFamily: "Inter, sans-serif",
      printFontSizePt: 14,
      pendingTaskSessionIds: [],
      pendingTaskSessions: {},
      recentIdleSessions: {},
      notificationHistory: [],
      notificationUnreadCount: 0,
      pendingPermissions: [],
      pendingQuestions: [],
      inboxHistory: [],
    });
  });

  it("keeps recent inbox history and prunes from 300 to 200", () => {
    for (let index = 0; index < 301; index += 1) {
      useWebStore.getState().recordInboxPermissionResponse(
        {
          id: `perm_${index}`,
          deviceId: "dev_1",
          projectPath: "/workspace/project",
          sessionID: "ses_1",
          title: `Approve ${index}`,
          createdAt: index,
        },
        "once",
      );
    }

    const history = useWebStore.getState().inboxHistory;
    expect(history).toHaveLength(200);
    expect(history[0]?.id).toBe("opencode:dev_1:%2Fworkspace%2Fproject:ses_1:permission:perm_300");
    expect(history.at(-1)?.id).toBe("opencode:dev_1:%2Fworkspace%2Fproject:ses_1:permission:perm_101");
  });

  it("remembers prompt agents per session", () => {
    useWebStore.getState().setSessionPromptAgent("ses_plan", "plan");
    useWebStore.getState().setSessionPromptAgent("ses_build", "build");

    expect(useWebStore.getState().promptAgentBySessionId).toMatchObject({
      ses_plan: "plan",
      ses_build: "build",
    });
  });

  it("clamps sound alert volume", () => {
    useWebStore.getState().setSoundAlertVolume(2);
    expect(useWebStore.getState().soundAlertVolume).toBe(1);

    useWebStore.getState().setSoundAlertVolume(-1);
    expect(useWebStore.getState().soundAlertVolume).toBe(0);
  });

  it("clamps each print page margin independently", () => {
    useWebStore.getState().setPrintMarginsMm({ top: 80, right: -5, bottom: 40, left: 12.6 });
    expect(useWebStore.getState().printMarginsMm).toEqual({ top: 40, right: 0, bottom: 40, left: 13 });
  });

  it("updates one print margin side without changing the others", () => {
    useWebStore.setState({ printMarginsMm: { top: 10, right: 11, bottom: 12, left: 13 } });

    useWebStore.getState().setPrintMarginsMm({ bottom: 30 });

    expect(useWebStore.getState().printMarginsMm).toEqual({ top: 10, right: 11, bottom: 30, left: 13 });
  });

  it("normalizes print font settings", () => {
    useWebStore.getState().setPrintFontSizePt(40);
    expect(useWebStore.getState().printFontSizePt).toBe(18);

    useWebStore.getState().setPrintFontSizePt(4);
    expect(useWebStore.getState().printFontSizePt).toBe(8);

    useWebStore.getState().setPrintFontPreset("mono");
    expect(useWebStore.getState().printFontPreset).toBe("mono");

    useWebStore
      .getState()
      .setPrintCustomFontFamily('Inter;\nbody{} <script>, "PingFang SC"');
    expect(useWebStore.getState().printCustomFontFamily).toBe(
      'Interbody script, "PingFang SC"',
    );
  });

  it("stores pending task session metadata", () => {
    useWebStore.getState().addPendingTaskSession("ses_1", {
      title: "Implement search",
      projectPath: "/workspace/app",
      deviceId: "device_1",
    });

    expect(useWebStore.getState().pendingTaskSessionIds).toEqual(["ses_1"]);
    expect(useWebStore.getState().pendingTaskSessions.ses_1).toMatchObject({
      sessionID: "ses_1",
      title: "Implement search",
      projectPath: "/workspace/app",
      deviceId: "device_1",
    });

    useWebStore.getState().removePendingTaskSession("ses_1");

    expect(useWebStore.getState().pendingTaskSessionIds).toEqual([]);
    expect(useWebStore.getState().pendingTaskSessions).toEqual({});
  });

  it("keeps the latest 200 notification history items", () => {
    for (let index = 0; index < 205; index += 1) {
      useWebStore.getState().addNotificationHistory({
        title: `Notice ${index}`,
        message: `Message ${index}`,
        color: "green",
      });
    }

    const { notificationHistory } = useWebStore.getState();
    expect(notificationHistory).toHaveLength(200);
    expect(useWebStore.getState().notificationUnreadCount).toBe(200);
    expect(notificationHistory[0]?.title).toBe("Notice 204");
    expect(notificationHistory.at(-1)?.title).toBe("Notice 5");

    useWebStore.getState().markNotificationsRead();

    expect(useWebStore.getState().notificationUnreadCount).toBe(0);

    useWebStore.getState().clearNotificationHistory();

    expect(useWebStore.getState().notificationHistory).toEqual([]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
  });

  it("removes a notification while preserving the remaining history", () => {
    useWebStore.setState({
      notificationHistory: [
        { id: "n_3", title: "Newest", message: "", createdAt: 3 },
        { id: "n_2", title: "Middle", message: "", createdAt: 2 },
        { id: "n_1", title: "Oldest", message: "", createdAt: 1 },
      ],
      notificationUnreadCount: 2,
    });

    useWebStore.getState().removeNotificationHistory("n_2");

    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["n_3", "n_1"]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("removes only the first matching notification ID", () => {
    useWebStore.setState({
      notificationHistory: [
        { id: "duplicate", title: "Newest", message: "", createdAt: 3 },
        { id: "duplicate", title: "Older", message: "", createdAt: 2 },
        { id: "n_1", title: "Oldest", message: "", createdAt: 1 },
      ],
      notificationUnreadCount: 2,
    });

    useWebStore.getState().removeNotificationHistory("duplicate");

    expect(useWebStore.getState().notificationHistory.map((item) => item.title)).toEqual(["Older", "Oldest"]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("does not reduce the unread count when removing a read notification", () => {
    useWebStore.setState({
      notificationHistory: [
        { id: "n_3", title: "Newest", message: "", createdAt: 3 },
        { id: "n_2", title: "Middle", message: "", createdAt: 2 },
        { id: "n_1", title: "Oldest", message: "", createdAt: 1, readAt: 1 },
      ],
      notificationUnreadCount: 2,
    });

    useWebStore.getState().removeNotificationHistory("n_1");

    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["n_3", "n_2"]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(2);
  });

  it("leaves notification history and unread count unchanged for an unknown ID", () => {
    const notificationHistory = [{ id: "n_1", title: "Notice", message: "", createdAt: 1 }];
    useWebStore.setState({ notificationHistory, notificationUnreadCount: 1 });

    useWebStore.getState().removeNotificationHistory("missing");

    expect(useWebStore.getState().notificationHistory).toBe(notificationHistory);
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("normalizes null array writes to empty arrays", () => {
    useWebStore.getState().setSessions(null as never);
    useWebStore.getState().setMessages(null as never);
    useWebStore.getState().setDevices(null as never);
    useWebStore.getState().setDeviceProjects("dev_1", null as never);

    expect(useWebStore.getState().sessions).toEqual([]);
    expect(useWebStore.getState().messages).toEqual([]);
    expect(useWebStore.getState().devices).toEqual([]);
    expect(useWebStore.getState().projectsByDeviceId.dev_1).toEqual([]);
  });

  it("stores older message availability by session", () => {
    useWebStore.getState().setOlderMessagesAvailable("ses_1", true);
    useWebStore.getState().setOlderMessagesAvailable("ses_2", false);

    expect(useWebStore.getState().olderMessagesAvailableBySessionId).toEqual({
      ses_1: true,
      ses_2: false,
    });
  });

  it("stores prompt drafts by session", () => {
    useWebStore.getState().setPromptDraft("ses_1", "Draft one");
    useWebStore.getState().setPromptDraft("ses_2", "Draft two");

    expect(useWebStore.getState().promptDraftBySessionId).toEqual({
      ses_1: "Draft one",
      ses_2: "Draft two",
    });

    useWebStore.getState().clearPromptDraft("ses_1");
    useWebStore.getState().setPromptDraft("ses_2", "");

    expect(useWebStore.getState().promptDraftBySessionId).toEqual({});
  });

  it("keeps up to 1000 messages in memory", () => {
    const messages = Array.from({ length: 1005 }, (_, index) => ({
      info: { id: `msg_${index}` },
      parts: [{ type: "text", text: `Message ${index}` }],
    }));

    useWebStore.getState().setMessages(messages);

    expect(useWebStore.getState().messages).toHaveLength(1000);
    expect(useWebStore.getState().messages[0]?.info.id).toBe("msg_5");
    expect(useWebStore.getState().messages.at(-1)?.info.id).toBe("msg_1004");
  });

  it("canonicalizes active and keyed message writes before truncation", () => {
    const messages = [
      {
        info: { id: "newer", createdTime: 20 },
        parts: [{ id: "p2" }, { id: "p1" }],
      },
      {
        info: { id: "older", createdTime: 10 },
        parts: [
          { text: "provisional-a" },
          { id: "p1" },
          { text: "provisional-b" },
        ],
      },
    ];

    useWebStore.getState().setMessages(messages);
    useWebStore.getState().setSessionMessageCache("dev_1:ses_1", messages);

    expect(
      useWebStore.getState().messages.map((message) => message.info.id),
    ).toEqual(["older", "newer"]);
    expect(
      useWebStore
        .getState()
        .messagesBySessionKey["dev_1:ses_1"].map((message) => message.info.id),
    ).toEqual(["older", "newer"]);
    expect(
      useWebStore
        .getState()
        .messages[0]?.parts.map((part) => part.id || part.text),
    ).toEqual(["p1", "provisional-a", "provisional-b"]);
    expect(
      useWebStore
        .getState()
        .messagesBySessionKey["dev_1:ses_1"][1]?.parts.map((part) => part.id),
    ).toEqual(["p1", "p2"]);
  });

  it("keeps sync anchors runtime-only and prunes them to the session cache limit", () => {
    for (let index = 0; index <= SESSION_MESSAGE_CACHE_LIMIT; index += 1) {
      useWebStore
        .getState()
        .setMessageSyncAnchor(`dev_1:ses_${index}`, `msg_${index}`);
    }

    const anchors = useWebStore.getState().messageSyncAnchorBySessionKey;
    expect(Object.keys(anchors)).toHaveLength(SESSION_MESSAGE_CACHE_LIMIT);
    expect(anchors["dev_1:ses_0"]).toBeUndefined();
    expect(anchors[`dev_1:ses_${SESSION_MESSAGE_CACHE_LIMIT}`]).toBe(`msg_${SESSION_MESSAGE_CACHE_LIMIT}`);

    const partialize = useWebStore.persist.getOptions().partialize!;
    const persisted = partialize(useWebStore.getState()) as Record<
      string,
      unknown
    >;
    expect(persisted).not.toHaveProperty("messageSyncAnchorBySessionKey");
    expect(persisted).not.toHaveProperty("messages");
  });

  it("keeps all raw pending interaction payloads out of persisted state", () => {
    useWebStore.getState().upsertPendingPermission({
      id: "perm_private",
      deviceId: "dev_1",
      projectPath: "/private/project",
      sessionID: "ses_1",
      title: "Private permission",
      metadata: { command: "private opencode command" },
      createdAt: 1,
    });
    useWebStore.getState().upsertPendingQuestion({
      id: "q_private",
      deviceId: "dev_1",
      projectPath: "/private/project",
      sessionID: "ses_1",
      questions: [{ header: "Secret", question: "private question", options: [] }],
      createdAt: 1,
    });
    useWebStore.getState().upsertPendingPiApproval({
      id: "pia_private",
      deviceId: "dev_1",
      projectPath: "pi-project:pip_1",
      sessionId: "pis_1",
      tool: "bash",
      command: "secret command",
      reviewerFeedback: "secret reviewer feedback",
      createdAt: "2026-08-21T09:00:00Z",
      expiresAt: "2026-08-21T09:05:00Z",
    });
    const partialize = useWebStore.persist.getOptions().partialize!;
    const persisted = partialize(useWebStore.getState()) as Record<string, unknown>;

    expect(persisted).not.toHaveProperty("pendingPiApprovals");
    expect(persisted).not.toHaveProperty("pendingPermissions");
    expect(persisted).not.toHaveProperty("pendingQuestions");
    expect(JSON.stringify(persisted)).not.toContain("secret command");
    expect(JSON.stringify(persisted)).not.toContain("secret reviewer feedback");
    expect(useWebStore.getState().inboxHistory).toEqual([]);
    expect(useWebStore.getState().notificationHistory).toEqual([]);
  });

  it("rejects stale Pi approval replacements without persisting their cursor", () => {
    const newer = [{
      id: "pia_new", deviceId: "dev_1", projectPath: "pi-project:pip_1", sessionId: "pis_1",
      tool: "bash" as const, command: "new", createdAt: "2026-08-21T09:00:00Z", expiresAt: "2026-08-21T09:05:00Z",
    }];
    expect(useWebStore.getState().replacePendingPiApprovals("dev_1", "pis_1", newer, { epoch: "abcdefghijklmnop", sequence: 2 })).toBe(true);
    expect(useWebStore.getState().replacePendingPiApprovals("dev_1", "pis_1", [], { epoch: "abcdefghijklmnop", sequence: 1 })).toBe(false);
    expect(useWebStore.getState().pendingPiApprovals).toEqual(newer);
    const partialize = useWebStore.persist.getOptions().partialize!;
    expect(partialize(useWebStore.getState())).not.toHaveProperty("piApprovalCursors");
  });

  it("rejects delayed Pi snapshots and retired epochs across concurrent feeds", () => {
    const approval = (id: string) => [{
      id, deviceId: "dev_1", projectPath: "pi-project:pip_1", sessionId: "pis_1",
      tool: "bash" as const, command: id, createdAt: "2026-08-21T09:00:00Z", expiresAt: "2026-08-21T09:05:00Z",
    }];
    const first = { epoch: "epoch-bbbbbbbbbbbb", sequence: 2 };
    expect(useWebStore.getState().replacePendingPiApprovals("dev_1", "pis_1", approval("pia_b"), first)).toBe(true);
    expect(useWebStore.getState().replacePendingPiApprovals(
      "dev_1", "pis_1", approval("pia_delayed_a"), { epoch: "epoch-aaaaaaaaaaaa", sequence: 1 }, null,
    )).toBe(false);
    const next = { epoch: "epoch-cccccccccccc", sequence: 1 };
    expect(useWebStore.getState().replacePendingPiApprovals("dev_1", "pis_1", approval("pia_c"), next, first)).toBe(true);
    expect(useWebStore.getState().replacePendingPiApprovals(
      "dev_1", "pis_1", approval("pia_retired_b"), { epoch: first.epoch, sequence: 3 },
    )).toBe(false);
    expect(useWebStore.getState().pendingPiApprovals.map((item) => item.id)).toEqual(["pia_c"]);
    const partialize = useWebStore.persist.getOptions().partialize!;
    expect(partialize(useWebStore.getState())).not.toHaveProperty("piApprovalRetiredEpochs");
  });

  it("persists deferred identities without persisting interaction payloads", async () => {
    const permission = {
      id: "perm_deferred", deviceId: "dev_1", projectPath: "/workspace/app",
      sessionID: "ses_1", title: "Approve", createdAt: 1,
    };
    const piApproval = {
      id: "pia_deferred", deviceId: "dev_pi", projectPath: "pi-project:pip_1", sessionId: "pis_1",
      tool: "bash" as const, command: "secret command", createdAt: "2026-08-21T09:00:00Z", expiresAt: "2026-08-21T09:05:00Z",
    };
    const keys = [
      interactionCompositeKeyForItem("permission", permission),
      interactionCompositeKeyForItem("pi-approval", piApproval),
    ];
    for (const key of keys) useWebStore.getState().markInboxInteractionDeferred(key);
    const partialize = useWebStore.persist.getOptions().partialize!;
    const persisted = partialize(useWebStore.getState()) as Record<string, unknown>;
    expect(persisted.deferredInboxKeys).toEqual(keys);
    expect(JSON.stringify(persisted)).not.toContain("secret command");

    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = await migrate({ deferredInboxKeys: [...keys, "invalid"] }, 8) as ReturnType<typeof useWebStore.getState>;
    expect(migrated.deferredInboxKeys).toEqual(keys);
  });

  it("migrates the legacy uniform print margin to all sides", async () => {
    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = (await migrate(
      { printMarginMm: 26 },
      8,
    )) as ReturnType<typeof useWebStore.getState>;

    expect(migrated.printMarginsMm).toEqual({ top: 26, right: 26, bottom: 26, left: 26 });
  });

  it("clears legacy persisted pending interaction payloads during migration", async () => {
    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = (await migrate({
      pendingPermissions: [{ id: "perm_old", deviceId: "dev_1", projectPath: "/private", sessionID: "ses_1", title: "Old", createdAt: 1 }],
      pendingQuestions: [{ id: "q_old", deviceId: "dev_1", projectPath: "/private", sessionID: "ses_1", questions: [], createdAt: 1 }],
    }, 7)) as ReturnType<typeof useWebStore.getState>;

    expect(migrated.pendingPermissions).toEqual([]);
    expect(migrated.pendingQuestions).toEqual([]);
  });

  it("migrates v3 without message projections or cursors while preserving selection and settings", async () => {
    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = (await migrate(
      {
        selectedDeviceId: "dev_1",
        selectedSessionId: "ses_1",
        projectPath: "/workspace/project",
        activeProjectPath: "/workspace/project",
        sendShortcut: "ctrl-enter",
        soundAlertsEnabled: false,
        messages: [{ info: { id: "active" }, parts: [] }],
        messagesBySessionKey: {
          "dev_1:ses_1": [{ info: { id: "cached" }, parts: [] }],
        },
        messageSyncAnchorBySessionKey: { "dev_1:ses_1": "anchor" },
        messageNextCursorBySessionKey: { "dev_1:ses_1": "cursor" },
        olderMessagesAvailableBySessionId: { ses_1: true },
      },
      3,
    )) as ReturnType<typeof useWebStore.getState>;

    expect(migrated).toMatchObject({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      sendShortcut: "ctrl-enter",
      soundAlertsEnabled: false,
      messages: [],
      messagesBySessionKey: {},
      messageSyncAnchorBySessionKey: {},
      messageNextCursorBySessionKey: {},
      olderMessagesAvailableBySessionId: {},
    });
  });

  it("migrates v4 session metadata only when a device can be inferred", async () => {
    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = (await migrate(
      {
        selectedDeviceId: "dev_1",
        selectedSessionId: "selected",
        sessionsByProjectKey: { "dev_1:/workspace": [{ id: "cached" }] },
        sessionProjectIndex: {
          cached: { projectPath: "/workspace" },
          selected: { projectPath: "/selected" },
          orphan: { projectPath: "/unknown" },
        },
        promptDraftBySessionId: {
          cached: "keep",
          selected: "keep",
          orphan: "drop",
        },
        pendingTaskSessionIds: ["cached", "orphan"],
        pendingTaskSessions: {
          cached: { sessionID: "cached", createdAt: 1 },
          orphan: { sessionID: "orphan", createdAt: 1 },
        },
      },
      4,
    )) as ReturnType<typeof useWebStore.getState>;

    expect(migrated.sessionProjectIndex).toEqual({
      cached: { projectPath: "/workspace", deviceId: "dev_1" },
      selected: { projectPath: "/selected", deviceId: "dev_1" },
    });
    expect(migrated.promptDraftBySessionId).toEqual({
      cached: "keep",
      selected: "keep",
    });
    expect(migrated.pendingTaskSessionIds).toEqual(["cached"]);
  });

  it("clears locally persisted notification history at version 6 without skipping device migration", async () => {
    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = (await migrate(
      {
        selectedDeviceId: "dev_1",
        sessionsByProjectKey: { "dev_1:/workspace": [{ id: "cached" }] },
        notificationHistory: [
          { id: "legacy", title: "Legacy", message: "", createdAt: 1 },
        ],
        notificationUnreadCount: 1,
      },
      4,
    )) as ReturnType<typeof useWebStore.getState>;

    expect(migrated.sessionProjectIndex).toEqual({
      cached: { projectPath: "/workspace", deviceId: "dev_1" },
    });
    expect(migrated.notificationHistory).toEqual([]);
    expect(migrated.notificationUnreadCount).toBe(0);
  });

  it("clears legacy workspace paths when upgrading a Pi-capable device to version 7", async () => {
    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = (await migrate(
      {
        devices: [{ id: "dev_pi", backendKind: "hybrid" }],
        selectedDeviceId: "dev_pi",
        projectPath: "/private/workspace",
        activeProjectPath: "/private/workspace",
        projectsByDeviceId: { dev_pi: [{ id: "proj_pi", worktree: "/private/workspace" }] },
        sessions: [{ id: "pis_old", directory: "/private/workspace" }],
        sessionsByProjectKey: { "dev_pi:/private/workspace": [{ id: "pis_old", directory: "/private/workspace" }] },
        sessionProjectIndex: { pis_old: { deviceId: "dev_pi", projectPath: "/private/workspace" } },
        selectedSessionId: "pis_old",
      },
      6,
    )) as ReturnType<typeof useWebStore.getState>;

    expect(migrated.selectedDeviceId).toBe("dev_pi");
    expect(migrated).toMatchObject({
      projectPath: "",
      activeProjectPath: "",
      projectsByDeviceId: {},
      sessions: [],
      sessionsByProjectKey: {},
      sessionProjectIndex: {},
      selectedSessionId: "",
    });
  });

  it("migrates inferable unindexed sessions and pending task metadata", async () => {
    const migrate = useWebStore.persist.getOptions().migrate!;
    const migrated = (await migrate(
      {
        selectedDeviceId: "dev_1",
        sessionsByProjectKey: {
          "dev_1:/workspace": [{ id: "cached", title: "Cached session" }],
        },
        pendingTaskSessions: {
          pending: {
            sessionID: "pending",
            deviceId: "dev_2",
            projectPath: "/tasks",
            title: "Pending task",
            createdAt: 1,
          },
        },
        promptDraftBySessionId: {
          cached: "draft",
          pending: "pending draft",
          orphan: "drop",
        },
        selectedModelBySessionId: {
          cached: { providerID: "p", modelID: "m" },
          pending: { providerID: "p", modelID: "m" },
        },
        recentIdleSessions: {
          cached: { sessionID: "cached", createdAt: 1 },
          pending: { sessionID: "pending", createdAt: 1 },
        },
        pendingTaskSessionIds: ["pending", "orphan"],
      },
      4,
    )) as ReturnType<typeof useWebStore.getState>;

    expect(migrated.sessionProjectIndex).toEqual({
      cached: {
        deviceId: "dev_1",
        projectPath: "/workspace",
        title: "Cached session",
      },
      pending: {
        deviceId: "dev_2",
        projectPath: "/tasks",
        title: "Pending task",
      },
    });
    expect(migrated.promptDraftBySessionId).toEqual({
      cached: "draft",
      pending: "pending draft",
    });
    expect(migrated.pendingTaskSessionIds).toEqual(["pending"]);
    expect(migrated.pendingTaskSessions).toHaveProperty("pending");
  });

  it("does not persist messages to localStorage when IndexedDB is unavailable", () => {
    const messages = Array.from({ length: 505 }, (_, index) => ({
      info: { id: `msg_${index}` },
      parts: [{ type: "text", text: `Message ${index}` }],
    }));

    useWebStore.getState().setMessages(messages);

    expect(localStorage.getItem("code-mirror-web-state-v1")).toBeNull();
  });

  it("caps cached project sessions and session messages", () => {
    const sessions = Array.from({ length: 35 }, (_, index) => ({
      id: `ses_${index}`,
      title: `Session ${index}`,
    }));
    const messages = Array.from({ length: 505 }, (_, index) => ({
      info: { id: `msg_${index}` },
      parts: [{ type: "text", text: `Message ${index}` }],
    }));

    useWebStore
      .getState()
      .setProjectSessionCache(
        "dev_1:/workspace/project",
        sessions,
        "ses_3",
        true,
      );
    useWebStore.getState().setSessionMessageCache("dev_1:ses_3", messages);

    expect(
      useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/project"],
    ).toHaveLength(30);
    expect(
      useWebStore.getState().sessionsByProjectKey[
        "dev_1:/workspace/project"
      ]?.[0]?.id,
    ).toBe("ses_0");
    expect(
      useWebStore
        .getState()
        .sessionsByProjectKey["dev_1:/workspace/project"]?.at(-1)?.id,
    ).toBe("ses_29");
    expect(
      useWebStore.getState().selectedSessionIdByProjectKey[
        "dev_1:/workspace/project"
      ],
    ).toBe("ses_3");
    expect(
      useWebStore.getState().hasOlderSessionsByProjectKey[
        "dev_1:/workspace/project"
      ],
    ).toBe(true);
    expect(
      useWebStore.getState().messagesBySessionKey["dev_1:ses_3"],
    ).toHaveLength(500);
    expect(
      useWebStore.getState().messagesBySessionKey["dev_1:ses_3"]?.[0]?.info.id,
    ).toBe("msg_5");
    expect(
      useWebStore.getState().messagesBySessionKey["dev_1:ses_3"]?.at(-1)?.info
        .id,
    ).toBe("msg_504");
  });

  it("does not store sub-agent sessions with parent_id", () => {
    useWebStore.getState().setSessions([
      { id: "ses_main", title: "Main" },
      { id: "ses_sub", parent_id: "ses_main", title: "Sub" },
    ]);
    useWebStore.getState().setProjectSessionCache(
      "dev_1:/workspace/project",
      [
        { id: "ses_main", title: "Main" },
        { id: "ses_sub", parent_id: "ses_main", title: "Sub" },
      ],
      "ses_sub",
      true,
    );

    expect(
      useWebStore.getState().sessions.map((session) => session.id),
    ).toEqual(["ses_main"]);
    expect(
      useWebStore
        .getState()
        .sessionsByProjectKey["dev_1:/workspace/project"].map(
          (session) => session.id,
        ),
    ).toEqual(["ses_main"]);
    expect(
      useWebStore.getState().selectedSessionIdByProjectKey[
        "dev_1:/workspace/project"
      ],
    ).toBe("ses_main");
  });

  it("tracks session runtime statuses per project key, seeded by setDeviceProjects", () => {
    useWebStore.getState().setDeviceProjects("dev_1", [
      {
        id: "proj_1",
        worktree: "/workspace/a",
        sessionStatuses: { ses_1: "busy", ses_2: "attention" },
        mainSessionIDs: ["ses_1", "ses_2"],
      },
      {
        id: "proj_2",
        worktree: "/workspace/b",
        sessionStatuses: { ses_4: "retry" },
        mainSessionIDs: ["ses_4"],
      },
    ]);
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey[
        "dev_1:/workspace/a"
      ],
    ).toEqual({ ses_1: "busy", ses_2: "attention" });
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey[
        "dev_1:/workspace/b"
      ],
    ).toEqual({ ses_4: "retry" });
    expect(
      useWebStore.getState().mainSessionIDsByProjectKey["dev_1:/workspace/a"],
    ).toEqual(["ses_1", "ses_2"]);
    expect(
      useWebStore.getState().mainSessionIDsByProjectKey["dev_1:/workspace/b"],
    ).toEqual(["ses_4"]);
    expect(
      useWebStore.getState().projectsByDeviceId.dev_1[0],
    ).not.toHaveProperty("sessionStatuses");
    expect(
      useWebStore.getState().projectsByDeviceId.dev_1[1],
    ).not.toHaveProperty("sessionStatuses");
    expect(
      useWebStore.getState().projectsByDeviceId.dev_1[0],
    ).not.toHaveProperty("mainSessionIDs");
    expect(
      useWebStore.getState().projectsByDeviceId.dev_1[1],
    ).not.toHaveProperty("mainSessionIDs");

    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/workspace/a", "ses_5", "busy");
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey[
        "dev_1:/workspace/a"
      ],
    ).toEqual({ ses_1: "busy", ses_2: "attention", ses_5: "busy" });

    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/workspace/a", "ses_1", "idle");
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey[
        "dev_1:/workspace/a"
      ].ses_1,
    ).toBe("idle");

    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/workspace/a", "ses_1", "unknown");
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey[
        "dev_1:/workspace/a"
      ].ses_1,
    ).toBeUndefined();

    useWebStore.getState().setDeviceProjects("dev_1", [
      {
        id: "proj_1",
        worktree: "/workspace/a",
        sessionStatuses: { ses_9: "busy" },
        mainSessionIDs: ["ses_9"],
      },
    ]);
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey[
        "dev_1:/workspace/a"
      ],
    ).toEqual({ ses_9: "busy" });
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey[
        "dev_1:/workspace/b"
      ],
    ).toBeUndefined();
    expect(
      useWebStore.getState().mainSessionIDsByProjectKey["dev_1:/workspace/a"],
    ).toEqual(["ses_9"]);
    expect(
      useWebStore.getState().mainSessionIDsByProjectKey["dev_1:/workspace/b"],
    ).toBeUndefined();
  });

  it("carries explicit idle through setDeviceProjects normalization", () => {
    useWebStore.getState().setDeviceProjects("dev_1", [
      {
        id: "proj_1",
        worktree: "/workspace/a",
        sessionStatuses: { ses_1: "idle", ses_2: "busy" },
        mainSessionIDs: ["ses_1", "ses_2"],
      },
    ]);
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/a"],
    ).toEqual({ ses_1: "idle", ses_2: "busy" });
  });

  it("preserves manual workspace runtime statuses across project snapshot refreshes", () => {
    useWebStore.setState({
      projectsByDeviceId: {
        dev_1: [{ id: "proj_old", worktree: "/workspace/old" }],
      },
      sessionRuntimeStatusByProjectKey: {
        "dev_1:/workspace/old": { ses_old: "busy" },
        "dev_1:/manual/app": { ses_manual: "idle" },
        "dev_2:/workspace/other": { ses_other: "retry" },
      },
    });

    useWebStore.getState().setDeviceProjects("dev_1", [
      {
        id: "proj_new",
        worktree: "/workspace/new",
        sessionStatuses: { ses_new: "busy" },
        mainSessionIDs: ["ses_new"],
      },
    ]);

    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey,
    ).toEqual({
      "dev_1:/manual/app": { ses_manual: "idle" },
      "dev_1:/workspace/new": { ses_new: "busy" },
      "dev_2:/workspace/other": { ses_other: "retry" },
    });
  });

  it("preserves account Pi runtime statuses across project and session snapshots", () => {
    const projectKey = "dev_1:pi-project:proj_pi";
    useWebStore.setState({
      projectsByDeviceId: {
        dev_1: [{ id: "proj_pi", worktree: "pi-project:proj_pi" }],
      },
      sessionRuntimeStatusByProjectKey: {
        [projectKey]: { pis_busy: "busy", pis_unlisted: "idle" },
      },
    });

    useWebStore.getState().setDeviceProjects("dev_1", [
      { id: "proj_pi", worktree: "pi-project:proj_pi" },
    ]);
    useWebStore.getState().setProjectSessionCache(projectKey, [
      { id: "pis_busy", directory: "pi-project:proj_pi" } as import("./api").Session,
    ]);

    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey[projectKey]).toEqual({
      pis_busy: "busy",
      pis_unlisted: "idle",
    });
  });

  it("prunes manual workspace runtime statuses to surviving sessions on setProjectSessionCache", () => {
    useWebStore.setState({
      mainSessionIDsByProjectKey: {},
      sessionRuntimeStatusByProjectKey: {
        "dev_1:/manual/a": { ses_keep: "idle", ses_gone: "busy" },
      },
      sessionsByProjectKey: {},
    });
    useWebStore.getState().setProjectSessionCache("dev_1:/manual/a", [
      { id: "ses_keep", parentState: "root" } as import("./api").Session,
    ]);
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/a"],
    ).toEqual({ ses_keep: "idle" });

    useWebStore.getState().setProjectSessionCache("dev_1:/manual/a", []);
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/a"],
    ).toBeUndefined();
  });

  it("does not prune project-snapshot-backed runtime statuses on setProjectSessionCache", () => {
    useWebStore.setState({
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/a": ["ses_main", "ses_other"],
      },
      sessionRuntimeStatusByProjectKey: {
        "dev_1:/workspace/a": { ses_main: "busy", ses_other: "idle" },
      },
      sessionsByProjectKey: {},
    });
    useWebStore.getState().setProjectSessionCache("dev_1:/workspace/a", [
      { id: "ses_main", parentState: "root" } as import("./api").Session,
    ]);
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/a"],
    ).toEqual({ ses_main: "busy", ses_other: "idle" });
  });

  it("does not prune manual runtime statuses from a partial session cache", () => {
    useWebStore.setState({
      mainSessionIDsByProjectKey: {},
      sessionRuntimeStatusByProjectKey: {
        "dev_1:/manual/a": { ses_visible: "busy", ses_older: "idle" },
      },
    });

    useWebStore.getState().setProjectSessionCache(
      "dev_1:/manual/a",
      [{ id: "ses_visible", parentState: "root" } as import("./api").Session],
      "ses_visible",
      true,
    );

    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/a"],
    ).toEqual({ ses_visible: "busy", ses_older: "idle" });
  });

  it("clearDeviceRuntimeStatus removes only one device's runtime maps and preserves mainSessionIDs and pending", () => {
    useWebStore.setState({
      sessionRuntimeStatusByProjectKey: {
        "dev_1:/workspace/a": { ses_1: "busy" },
        "dev_1:/manual/b": { ses_2: "idle" },
        "dev_2:/workspace/c": { ses_3: "retry" },
      },
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/a": ["ses_1"],
        "dev_2:/workspace/c": ["ses_3"],
      },
      pendingPermissions: [
        { id: "p_1", deviceId: "dev_1", projectPath: "/workspace/a", sessionID: "ses_1", title: "t", createdAt: 0 },
      ],
      pendingQuestions: [
        { id: "q_1", deviceId: "dev_2", projectPath: "/workspace/c", sessionID: "ses_3", questions: [], createdAt: 0 },
      ],
    });

    useWebStore.getState().clearDeviceRuntimeStatus("dev_1");

    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/a"],
    ).toBeUndefined();
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/b"],
    ).toBeUndefined();
    expect(
      useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_2:/workspace/c"],
    ).toEqual({ ses_3: "retry" });
    expect(
      useWebStore.getState().mainSessionIDsByProjectKey["dev_1:/workspace/a"],
    ).toEqual(["ses_1"]);
    expect(
      useWebStore.getState().mainSessionIDsByProjectKey["dev_2:/workspace/c"],
    ).toEqual(["ses_3"]);
    expect(useWebStore.getState().pendingPermissions).toHaveLength(1);
    expect(useWebStore.getState().pendingQuestions).toHaveLength(1);
  });

  it("clearDeviceRuntimeStatus can preserve Pi statuses during OpenCode transport transitions", () => {
    useWebStore.setState({
      sessionRuntimeStatusByProjectKey: {
        "dev_1:/workspace/a": { ses_open: "busy" },
        "dev_1:pi-project:proj_pi": { pis_1: "busy" },
        "dev_2:/workspace/b": { ses_other: "idle" },
      },
    });

    useWebStore.getState().clearDeviceRuntimeStatus("dev_1", true);

    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey).toEqual({
      "dev_1:pi-project:proj_pi": { pis_1: "busy" },
      "dev_2:/workspace/b": { ses_other: "idle" },
    });
  });

  it("reorders existing projects without replacing project data or runtime maps", () => {
    const projects = [
      { id: "proj_a", worktree: "/workspace/a", vcs: "git" },
      { id: "proj_b", worktree: "/workspace/b", vcs: "git" },
      { id: "proj_c", worktree: "/workspace/c", vcs: "git" },
    ];
    const sessionRuntimeStatusByProjectKey = {
      "dev_1:/workspace/a": { ses_1: "busy" as const },
    };
    const mainSessionIDsByProjectKey = { "dev_1:/workspace/a": ["ses_1"] };
    useWebStore.setState({
      projectsByDeviceId: { dev_1: projects },
      sessionRuntimeStatusByProjectKey,
      mainSessionIDsByProjectKey,
    });
    const subscriber = vi.fn();
    const unsubscribe = useWebStore.subscribe(subscriber);

    useWebStore
      .getState()
      .reorderDeviceProjects("dev_1", ["unknown", "proj_b"]);

    const reorderedState = useWebStore.getState();
    expect(reorderedState.projectsByDeviceId.dev_1).toEqual([
      projects[1],
      projects[0],
      projects[2],
    ]);
    expect(reorderedState.projectsByDeviceId.dev_1[0]).toBe(projects[1]);
    expect(reorderedState.projectsByDeviceId.dev_1[1]).toBe(projects[0]);
    expect(reorderedState.projectsByDeviceId.dev_1[2]).toBe(projects[2]);
    expect(reorderedState.sessionRuntimeStatusByProjectKey).toBe(
      sessionRuntimeStatusByProjectKey,
    );
    expect(reorderedState.mainSessionIDsByProjectKey).toBe(
      mainSessionIDsByProjectKey,
    );
    expect(subscriber).toHaveBeenCalledTimes(1);

    subscriber.mockClear();
    const reorderedProjects = reorderedState.projectsByDeviceId.dev_1;
    useWebStore.getState().reorderDeviceProjects("dev_1", ["proj_b", "proj_a"]);

    expect(useWebStore.getState().projectsByDeviceId.dev_1).toBe(
      reorderedProjects,
    );
    expect(subscriber).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("strips sessionStatuses and mainSessionIDs from stored projects and keeps maps transient", () => {
    useWebStore
      .getState()
      .setSessionRuntimeStatus("dev_1", "/workspace/a", "ses_1", "busy");
    useWebStore.getState().setDeviceProjects("dev_1", [
      {
        id: "proj_1",
        worktree: "/workspace/a",
        sessionStatuses: { ses_1: "retry" },
        mainSessionIDs: ["ses_1"],
      },
    ]);

    const state = useWebStore.getState();
    expect(state.projectsByDeviceId.dev_1[0]).not.toHaveProperty(
      "sessionStatuses",
    );
    expect(state.projectsByDeviceId.dev_1[0]).not.toHaveProperty(
      "mainSessionIDs",
    );
    expect(state.projectsByDeviceId.dev_1[0]?.id).toBe("proj_1");
    expect(
      state.sessionRuntimeStatusByProjectKey["dev_1:/workspace/a"],
    ).toEqual({ ses_1: "retry" });
    expect(state.mainSessionIDsByProjectKey["dev_1:/workspace/a"]).toEqual([
      "ses_1",
    ]);
  });

  it("persists and restores deferred inbox keys for active permissions and questions", () => {
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_1");
    useWebStore.getState().markInboxInteractionDeferred("question:dev_1:q_1");
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_1");

    expect(useWebStore.getState().deferredInboxKeys).toEqual([
      "permission:dev_1:perm_1",
      "question:dev_1:q_1",
    ]);
  });

  it("drops deferred keys when the underlying permission is removed", () => {
    useWebStore.getState().upsertPendingPermission({
      id: "perm_1",
      deviceId: "dev_1",
      projectPath: "/workspace/app",
      sessionID: "ses_1",
      title: "Approve",
      createdAt: 1,
    });
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_1");

    expect(useWebStore.getState().deferredInboxKeys).toEqual([
      "permission:dev_1:perm_1",
    ]);

    useWebStore.getState().removePendingPermission("perm_1", "dev_1");

    expect(useWebStore.getState().deferredInboxKeys).toEqual([]);
  });

  it("drops deferred keys when the underlying question is removed", () => {
    useWebStore.getState().upsertPendingQuestion({
      id: "q_1",
      deviceId: "dev_1",
      projectPath: "/workspace/app",
      sessionID: "ses_1",
      questions: [
        {
          question: "Q",
          header: "H",
          options: [{ label: "A", description: "" }],
        },
      ],
      createdAt: 1,
    });
    useWebStore.getState().markInboxInteractionDeferred("question:dev_1:q_1");

    useWebStore.getState().removePendingQuestion("q_1", "dev_1");

    expect(useWebStore.getState().deferredInboxKeys).toEqual([]);
  });

  it("reconciles deferred keys to only active interactions on demand", () => {
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_active");
    useWebStore
      .getState()
      .markInboxInteractionDeferred("question:dev_1:q_stale");

    useWebStore
      .getState()
      .reconcileDeferredInboxKeys(["permission:dev_1:perm_active"]);

    expect(useWebStore.getState().deferredInboxKeys).toEqual([
      "permission:dev_1:perm_active",
    ]);
  });

  it("clears deferred inbox keys on reset", () => {
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_1");
    useWebStore.getState().markInboxInteractionDeferred("question:dev_1:q_1");

    useWebStore.getState().resetWorkspaceState();

    expect(useWebStore.getState().deferredInboxKeys).toEqual([]);
  });

  it("normalizes persisted deferred keys to currently pending interactions", () => {
    useWebStore.setState({
      pendingPermissions: [
        {
          id: "perm_active",
          deviceId: "dev_1",
          projectPath: "/workspace/app",
          sessionID: "ses_1",
          title: "Approve",
          createdAt: 1,
        },
      ],
      pendingQuestions: [
        {
          id: "q_active",
          deviceId: "dev_1",
          projectPath: "/workspace/app",
          sessionID: "ses_1",
          questions: [],
          createdAt: 1,
        },
      ],
    });
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_active");
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_stale");
    useWebStore
      .getState()
      .markInboxInteractionDeferred("question:dev_1:q_active");
    useWebStore
      .getState()
      .markInboxInteractionDeferred("question:dev_1:q_stale");
    useWebStore.getState().markInboxInteractionDeferred("not-a-key");
    useWebStore
      .getState()
      .markInboxInteractionDeferred("permission:dev_1:perm_active");

    useWebStore
      .getState()
      .reconcileDeferredInboxKeys([
        "permission:dev_1:perm_active",
        "question:dev_1:q_active",
      ]);

    const keys = useWebStore.getState().deferredInboxKeys;
    expect(keys).toEqual([
      "permission:dev_1:perm_active",
      "question:dev_1:q_active",
    ]);
  });

  it("tracks observed activity monotonically and resets it", () => {
    const mark = useWebStore.getState().markObservedSessionActivity;
    const observedAt = Date.now();
    mark("dev_1", "session", observedAt + 200);
    mark("dev_1", "session", observedAt + 100);
    expect(useWebStore.getState().observedSessionActivityByKey).toEqual({
      "dev_1:session": observedAt + 200,
    });
    useWebStore.getState().resetWorkspaceState();
    expect(useWebStore.getState().observedSessionActivityByKey).toEqual({});
  });

  it("project purge signal does not clear Zustand session state, but global does", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_a",
      messages: [{ info: { id: "msg_a" }, parts: [] }],
      messagesBySessionKey: {
        "dev_1:ses_a": [{ info: { id: "msg_a" }, parts: [] }],
        "dev_1:ses_b": [{ info: { id: "msg_b" }, parts: [] }],
      },
      promptDraftBySessionId: { ses_a: "draft_a", ses_b: "draft_b" },
      promptAgentBySessionId: { ses_a: "plan", ses_b: "build" },
    });

    publishIndexedDbPurgeSignal({
      scope: "project",
      deviceId: "dev_1",
      projectPath: "/workspace/app",
    });

    const state = useWebStore.getState();
    expect(state.messages).toHaveLength(1);
    expect(state.messagesBySessionKey).toEqual({
      "dev_1:ses_a": [{ info: { id: "msg_a" }, parts: [] }],
      "dev_1:ses_b": [{ info: { id: "msg_b" }, parts: [] }],
    });
    expect(state.promptDraftBySessionId).toEqual({
      ses_a: "draft_a",
      ses_b: "draft_b",
    });
    expect(state.promptAgentBySessionId).toEqual({
      ses_a: "plan",
      ses_b: "build",
    });

    publishIndexedDbPurgeSignal({ scope: "global" });

    const cleared = useWebStore.getState();
    expect(cleared.messages).toEqual([]);
    expect(cleared.promptDraftBySessionId).toEqual({});
    expect(cleared.promptAgentBySessionId).toEqual({});
  });
});

describe("store.purgeSessionData deletes attachment drafts", () => {
  beforeEach(async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.stubGlobal("BroadcastChannel", undefined);
    await flushPromptAttachmentDraftWrites();
    resetPromptAttachmentDraftStateForTests();
    await deleteDatabaseForTests();
  });
  afterEach(async () => {
    await flushPromptAttachmentDraftWrites();
    resetPromptAttachmentDraftStateForTests();
    vi.unstubAllGlobals();
    await deleteDatabaseForTests();
  });

  it("removes attachment drafts for the purged session", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    const writeOk = await writePromptAttachmentDraft(
      "dev_1",
      "ses_target",
      "usr_1",
      [file],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();
    expect(writeOk).toBe(true);
    expect(await readPromptAttachmentDraft("dev_1", "ses_target", "usr_1", "/proj")).not.toBeNull();

    await useWebStore.getState().purgeSessionData("dev_1", "ses_target");
    await flushPromptAttachmentDraftWrites();
    const statsAfter = await getPromptAttachmentDraftStats();
    expect(statsAfter.sessionCount).toBe(0);
    expect(await readPromptAttachmentDraft("dev_1", "ses_target", "usr_1", "/proj")).toBeNull();
  });

  it("preserves attachment drafts for unrelated sessions on the same device", async () => {
    const file = makeFile("kept.png", "image/png", 1000);
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_kept",
      "usr_1",
      [file],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();

    await useWebStore.getState().purgeSessionData("dev_1", "ses_target");
    await flushPromptAttachmentDraftWrites();

    const kept = await readPromptAttachmentDraft("dev_1", "ses_kept", "usr_1");
    expect(kept).not.toBeNull();
  });

  it("writes owner-qualified session barrier after purge, blocking stale writes", async () => {
    useWebStore.setState({ currentUserId: "usr_1" });
    const file = makeFile("a.png", "image/png", 1000);
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_target",
      "usr_1",
      [file],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();

    await useWebStore.getState().purgeSessionData("dev_1", "ses_target");
    await flushPromptAttachmentDraftWrites();

    // A subsequent write captured AFTER the purge (now > barrier.createdAt)
    // succeeds and replaces the purged state.
    const newToken = createAttachmentDraftToken();
    const ok = await writePromptAttachmentDraft(
      "dev_1",
      "ses_target",
      "usr_1",
      [file],
      "/proj",
      newToken,
    );
    await flushPromptAttachmentDraftWrites();
    expect(ok).toBe(true);
    const read = await readPromptAttachmentDraft("dev_1", "ses_target", "usr_1");
    expect(read?.token).toBe(newToken);
  });
});

describe("store.purgeDeviceData deletes attachment drafts", () => {
  beforeEach(async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.stubGlobal("BroadcastChannel", undefined);
    await flushPromptAttachmentDraftWrites();
    resetPromptAttachmentDraftStateForTests();
    await deleteDatabaseForTests();
  });
  afterEach(async () => {
    await flushPromptAttachmentDraftWrites();
    resetPromptAttachmentDraftStateForTests();
    vi.unstubAllGlobals();
    await deleteDatabaseForTests();
  });

  it("removes attachment drafts for the purged device", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_1",
      [file],
      "/proj",
      createAttachmentDraftToken(),
    );
    await writePromptAttachmentDraft(
      "dev_2",
      "ses_b",
      "usr_1",
      [file],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();

    await useWebStore.getState().purgeDeviceData("dev_1");
    await flushPromptAttachmentDraftWrites();

    expect(await readPromptAttachmentDraft("dev_1", "ses_a", "usr_1")).toBeNull();
    const other = await readPromptAttachmentDraft("dev_2", "ses_b", "usr_1");
    expect(other).not.toBeNull();
  });

  it("removes attachment drafts for current owner only when currentUserId is set", async () => {
    useWebStore.setState({ currentUserId: "usr_alice" });
    const file = makeFile("a.png", "image/png", 1000);
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_alice",
      "usr_alice",
      [file],
      "/proj",
      createAttachmentDraftToken(),
    );
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_bob",
      "usr_bob",
      [file],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();

    await useWebStore.getState().purgeDeviceData("dev_1");
    await flushPromptAttachmentDraftWrites();

    expect(await readPromptAttachmentDraft("dev_1", "ses_alice", "usr_alice")).toBeNull();
    expect(await readPromptAttachmentDraft("dev_1", "ses_bob", "usr_bob")).not.toBeNull();
  });
});

describe("owner-scoped purge signal handling", () => {
  it("session signal with foreign ownerUserId does not clear createdSessionIds", async () => {
    useWebStore.setState({
      createdSessionIds: {
        ses_alice: { deviceId: "dev_1", createdAt: Date.now() },
      },
    });

    publishIndexedDbPurgeSignal({
      scope: "session",
      deviceId: "dev_1",
      sessionId: "ses_alice",
      ownerUserId: "usr_other",
    });

    const after = useWebStore.getState();
    expect(after.createdSessionIds.ses_alice).toBeDefined();
  });

  it("device signal with foreign ownerUserId does not clear createdSessionIds", async () => {
    useWebStore.setState({
      createdSessionIds: {
        ses_alice: { deviceId: "dev_1", createdAt: Date.now() },
      },
    });

    publishIndexedDbPurgeSignal({
      scope: "device",
      deviceId: "dev_1",
      ownerUserId: "usr_other",
    });

    const after = useWebStore.getState();
    expect(after.createdSessionIds.ses_alice).toBeDefined();
  });

  it("session signal without ownerUserId still clears createdSessionIds (auth-style purge)", async () => {
    useWebStore.setState({
      createdSessionIds: {
        ses_a: { deviceId: "dev_1", createdAt: Date.now() },
      },
    });

    publishIndexedDbPurgeSignal({
      scope: "session",
      deviceId: "dev_1",
      sessionId: "ses_a",
    });

    const after = useWebStore.getState();
    expect(after.createdSessionIds.ses_a).toBeUndefined();
  });
});
