import { describe, expect, it } from "vitest";
import { parsePiApproval, parsePiApprovalEvent, parsePiApprovalList } from "./piApproval";

const approval = {
  id: "pia_request_1",
  sessionId: "pis_session_1",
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

  it("rejects unknown, mixed-scope, relative, invalid-time, and duplicate payloads", () => {
    expect(parsePiApproval({ ...approval, extra: true })).toBeNull();
    expect(parsePiApproval({ ...approval, command: "rm -rf /" })).toBeNull();
    expect(parsePiApproval({ ...approval, path: "../private" })).toBeNull();
    expect(parsePiApproval({ ...approval, expiresAt: approval.createdAt })).toBeNull();
    expect(parsePiApprovalList({ approvals: [approval, approval], cursor }, approval.sessionId)).toBeNull();
    expect(parsePiApprovalList({ approvals: [{ ...approval, sessionId: "pis_other" }], cursor }, approval.sessionId)).toBeNull();
  });

  it("parses replacement/resync bodies and rejects transcript-bearing resyncs", () => {
    expect(parsePiApprovalEvent(JSON.stringify({ body: { type: "approval.replaced", sessionId: approval.sessionId, ...cursor, approvals: [approval] } })))
      .toMatchObject({ type: "approval.replaced", approvals: [approval] });
    expect(parsePiApprovalEvent(JSON.stringify({ body: { type: "approval.resync", sessionId: approval.sessionId, ...cursor, approvals: [] } })))
      .toMatchObject({ type: "approval.resync", approvals: [] });
    expect(parsePiApprovalEvent(JSON.stringify({ body: { type: "approval.resync", sessionId: approval.sessionId, ...cursor, approvals: [approval] } }))).toBeNull();
  });
});
