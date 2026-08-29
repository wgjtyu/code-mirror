import { describe, expect, it } from "vitest";
import { normalizeQuestionList, normalizeSession, opencodeEventSessionID, parseOpencodeEvent } from "./opencodeEventParser";

describe("opencodeEventParser", () => {
  it("extracts session ids synchronously from direct and message part events", () => {
    expect(opencodeEventSessionID(JSON.stringify({ body: { type: "session.status", properties: { sessionID: "direct" } } }))).toBe("direct");
    expect(opencodeEventSessionID(JSON.stringify({ body: { type: "message.part.updated", properties: { part: { sessionID: "part" } } } }))).toBe("part");
  });

  it("parses question events with wrapper project path", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      event: "question.asked",
      projectPath: "/repo",
      body: JSON.stringify({
        payload: {
          type: "question.asked",
          properties: {
            question: {
              id: "q1",
              sessionID: "s1",
              questions: [{ header: "Choose", question: "Which option?", options: [{ label: "A" }] }],
            },
          },
        },
      }),
    }));

    expect(event?.type).toBe("question.asked");
    expect(event?.sessionID).toBe("s1");
    expect(event?.questionID).toBe("q1");
    expect(event?.question?.projectPath).toBe("/repo");
    expect(event?.question?.questions[0]?.options[0]?.label).toBe("A");
  });

  it("parses question.updated and preserves the event device on replies", async () => {
    const updated = await parseOpencodeEvent(JSON.stringify({
      projectPath: "/repo",
      body: { payload: { deviceId: "dev_event", type: "question.updated", properties: {
        id: "q1",
        sessionID: "s1",
        questions: [{ header: "Choose", question: "Updated?", options: [] }],
      } } },
    }));
    const replied = await parseOpencodeEvent(JSON.stringify({
      body: { payload: { deviceId: "dev_event", type: "question.replied", properties: { requestID: "q1", sessionID: "s1" } } },
    }));

    expect(updated).toMatchObject({ type: "question.updated", deviceId: "dev_event", questionID: "q1", sessionID: "s1" });
    expect(replied).toMatchObject({ type: "question.replied", deviceId: "dev_event", questionID: "q1", sessionID: "s1" });
  });

  it("normalizes session status events", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      body: {
        payload: {
          type: "session.status",
          properties: { sessionID: "s1", status: { type: "idle" } },
        },
      },
    }));

    expect(event).toMatchObject({ type: "session.status", sessionID: "s1", status: "idle", completed: true });
  });

  it("parses wrapper project id", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      event: "message.updated",
      projectId: "proj_app",
      projectPath: "/repo",
      body: JSON.stringify({
        type: "message.updated",
        properties: { info: { id: "msg1", sessionID: "s1" } },
      }),
    }));

    expect(event).toMatchObject({ type: "message.updated", projectID: "proj_app", projectPath: "/repo", sessionID: "s1", messageID: "msg1" });
  });

  it("parses permission tool message and call ids", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      projectPath: "/repo",
      body: JSON.stringify({
        payload: {
          type: "permission.asked",
          properties: {
            id: "per_1",
            sessionID: "ses_1",
            tool: { messageID: "msg_1", callID: "call_1", name: "bash" },
          },
        },
      }),
    }));

    expect(event?.permission).toMatchObject({ id: "per_1", sessionID: "ses_1", messageID: "msg_1", callID: "call_1" });
  });

  it("normalizes question lists and sessions", () => {
    expect(normalizeQuestionList([{
      requestID: "q2",
      sessionId: "s2",
      questions: [{ header: "Run", question: "Continue?", multiple: true, custom: false }],
    }], "dev1", "/repo")).toMatchObject([{ id: "q2", deviceId: "dev1", projectPath: "/repo", sessionID: "s2" }]);

    expect(normalizeSession({ id: "s3", title: "Work", directory: "/repo", tokens: { input: 2, output: 3 } })).toMatchObject({
      id: "s3",
      title: "Work",
      directory: "/repo",
      tokens: { input: 2, output: 3 },
    });
  });

  it("preserves parent presence semantics", () => {
    expect(normalizeSession({ id: "missing" })).not.toHaveProperty("parentID");
    expect(normalizeSession({ id: "root", parentID: "" })).toHaveProperty("parentID", "");
    expect(normalizeSession({ id: "child", parentID: "parent" })).toHaveProperty("parentID", "parent");
  });

  it("preserves session timestamp sources and exposes canonical activity time", () => {
    expect(normalizeSession({
      id: "s4",
      updatedAt: "2026-02-06T00:00:00Z",
      seenAt: "2026-02-05T00:00:00Z",
      createdAt: "2026-02-04T00:00:00Z",
      time: { updated: 1_770_000_000, created: 1_760_000_000 },
    })).toMatchObject({
      updatedAt: "2026-02-06T00:00:00Z",
      seenAt: "2026-02-05T00:00:00Z",
      createdAt: "2026-02-04T00:00:00Z",
      time: { updated: 1_770_000_000_000, created: 1_760_000_000_000 },
      lastActivityTime: Date.parse("2026-02-06T00:00:00Z"),
    });
  });
});

describe("opencodeEventParser session_deleted", () => {
  it("parses the canonical Cloud session_deleted frame", async () => {
    // The canonical Cloud frame: { deviceId, projectId?, deletedSessionIds }
    // delivered via the opencode relay SSE wrapper.
    const event = await parseOpencodeEvent(JSON.stringify({
      event: "opencode",
      cloudOrigin: true,
      epoch: "abcdefghijklmnop",
      sequence: 17,
      projectPath: "/workspace/repo",
      body: {
        type: "session_deleted",
        deviceId: "dev_1",
        projectId: "proj_1",
        deletedSessionIds: ["ses_a", "ses_b"],
      },
    }));
    expect(event).toMatchObject({
      type: "session_deleted",
      cloudOrigin: true,
      deviceId: "dev_1",
      projectID: "proj_1",
      projectPath: "/workspace/repo",
      deletedSessionIDs: ["ses_a", "ses_b"],
    });
  });

  it("tolerates the legacy sessionIds field name", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      event: "session_deleted",
      cloudOrigin: true,
      body: {
        type: "session_deleted",
        deviceId: "dev_1",
        sessionIds: ["ses_legacy"],
      },
    }));
    expect(event?.deletedSessionIDs).toEqual(["ses_legacy"]);
  });

  it("tolerates the legacy capitalized deletedSessionIDs field name", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      event: "session_deleted",
      cloudOrigin: true,
      body: {
        type: "session_deleted",
        deviceId: "dev_1",
        deletedSessionIDs: ["ses_legacy_caps"],
      },
    }));
    expect(event?.deletedSessionIDs).toEqual(["ses_legacy_caps"]);
  });

  it("returns an empty deletedSessionIDs when no IDs are present", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      event: "session_deleted",
      cloudOrigin: true,
      body: { type: "session_deleted", deviceId: "dev_1" },
    }));
    expect(event?.deletedSessionIDs).toEqual([]);
  });

  it("filters out non-string entries from deletedSessionIds", async () => {
    const event = await parseOpencodeEvent(JSON.stringify({
      event: "session_deleted",
      cloudOrigin: true,
      body: {
        type: "session_deleted",
        deviceId: "dev_1",
        deletedSessionIds: ["ses_a", 0, null, "", "ses_b"],
      },
    }));
    expect(event?.deletedSessionIDs).toEqual(["ses_a", "ses_b"]);
  });
});
