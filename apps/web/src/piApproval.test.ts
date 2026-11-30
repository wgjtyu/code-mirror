import { describe, expect, it } from "vitest";
import { parsePiApproval, parsePiApprovalEvent, parsePiApprovalList } from "./piApproval";

const approval = {
  id: "pia_request_1",
  sessionId: "native_session_1",
  tool: "write",
  path: "/Users/alice/private/file.ts",
  createdAt: "2026-08-21T09:00:00Z",
  expiresAt: "2026-08-21T09:05:00Z",
} as const;
const cursor = { epoch: "abcdefghijklmnop", sequence: 3 };

describe("Pi approval protocol parsing", () => {
  it("accepts strict file and bash approval shapes", () => {
    expect(parsePiApproval(approval)).toEqual(approval);
    expect(parsePiApproval({ ...approval, tool: "bash", command: "npm test", path: undefined })).toBeNull();
    const { path: _path, ...base } = approval;
    expect(parsePiApproval({ ...base, tool: "bash", command: "npm test" })).toMatchObject({ tool: "bash", command: "npm test" });
  });

    it.each(["pi", "agy", "x", `a${"9-".repeat(15)}z`])("preserves backend %s in snapshots and live events", (backend) => {
        const { path: _path, ...base } = approval;
        for (const item of [{ ...approval, backend }, { ...base, backend, tool: "bash", command: "npm test" }]) {
            const approvals = [item];
            expect(parsePiApprovalList({ approvals, cursor }, approval.sessionId)).toEqual({ approvals, cursor });
            const event = { type: "approval.replaced", sessionId: approval.sessionId, ...cursor, approvals };
            expect(parsePiApprovalEvent(JSON.stringify({ body: event }))).toEqual(event);
        }
    });

    it("treats an empty backend like an omitted backend and rejects malformed IDs", () => {
        expect(parsePiApproval({ ...approval, backend: "" })).toEqual(approval);
        for (const backend of [null, 5, "AGY", " agy", "1agy", "-agy", "a_b", "agy\n", "a".repeat(33)]) {
            expect(parsePiApproval({ ...approval, backend })).toBeNull();
        }
    });

  it("accepts approvals without an expiry", () => {
    const { expiresAt: _expiresAt, ...withoutExpiry } = approval;
    expect(parsePiApproval(withoutExpiry)).toEqual(withoutExpiry);
    expect(parsePiApprovalList({ approvals: [withoutExpiry], cursor }, approval.sessionId)).toEqual({ approvals: [withoutExpiry], cursor });
  });

  it("accepts and preserves bounded reviewer escalation feedback", () => {
    const reviewerFeedback = "r".repeat(1024);
    const escalated = { ...approval, reviewerFeedback };
    expect(parsePiApproval(escalated)).toEqual(escalated);
    expect(parsePiApprovalList({ approvals: [escalated], cursor }, approval.sessionId)).toEqual({ approvals: [escalated], cursor });
    expect(parsePiApprovalEvent(JSON.stringify({ body: { type: "approval.replaced", sessionId: approval.sessionId, ...cursor, approvals: [escalated] } })))
      .toMatchObject({ type: "approval.replaced", approvals: [escalated] });
  });

  it("rejects invalid reviewer escalation feedback", () => {
    expect(parsePiApproval({ ...approval, reviewerFeedback: "r".repeat(1025) })).toBeNull();
    expect(parsePiApproval({ ...approval, reviewerFeedback: "unsafe\0feedback" })).toBeNull();
    expect(parsePiApproval({ ...approval, reviewerFeedback: 42 })).toBeNull();
  });

  it("rejects unknown, mixed-scope, relative, invalid-time, and duplicate payloads", () => {
    expect(parsePiApproval({ ...approval, extra: true })).toBeNull();
    expect(parsePiApproval({ ...approval, command: "rm -rf /" })).toBeNull();
    expect(parsePiApproval({ ...approval, path: "../private" })).toBeNull();
    expect(parsePiApproval({ ...approval, expiresAt: approval.createdAt })).toBeNull();
    expect(parsePiApprovalList({ approvals: [approval, approval], cursor }, approval.sessionId)).toBeNull();
    expect(parsePiApprovalList({ approvals: [{ ...approval, sessionId: "native_other" }], cursor }, approval.sessionId)).toBeNull();
  });

  it("parses replacement/resync bodies and rejects transcript-bearing resyncs", () => {
    expect(parsePiApprovalEvent(JSON.stringify({ body: { type: "approval.replaced", sessionId: approval.sessionId, ...cursor, approvals: [approval] } })))
      .toMatchObject({ type: "approval.replaced", approvals: [approval] });
    expect(parsePiApprovalEvent(JSON.stringify({ body: { type: "approval.resync", sessionId: approval.sessionId, ...cursor, approvals: [] } })))
      .toMatchObject({ type: "approval.resync", approvals: [] });
    expect(parsePiApprovalEvent(JSON.stringify({ body: { type: "approval.resync", sessionId: approval.sessionId, ...cursor, approvals: [approval] } }))).toBeNull();
  });

  it("parses structured question approvals and rejects malformed questions", () => {
      const { path: _path, ...base } = approval;
      const questionApproval = {
          ...base,
          backend: "codex",
          tool: "question",
          questions: [
              {
                  id: "q1",
                  header: "Target",
                  question: "Pick a branch",
                  options: [
                      { label: "dev", description: "Development branch" },
                      { label: "main" },
                  ],
                  isOther: true,
              },
          ],
      };
      expect(parsePiApproval(questionApproval)).toEqual(questionApproval);
      expect(parsePiApproval({ ...questionApproval, questions: [] })).toBeNull();
      expect(parsePiApproval({ ...questionApproval, path: "/tmp/a" })).toBeNull();
  });
});
