import { describe, expect, it } from "vitest";
import { getExactSessionProjectInfo, pendingCountForDeviceSession } from "./pending";
import type { PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";

const permission = (
  overrides: Partial<PendingPermission> = {},
): PendingPermission => ({
  id: "p_1",
  deviceId: "dev_1",
  projectPath: "/app",
  sessionID: "ses_1",
  title: "Bash",
  createdAt: Date.now(),
  ...overrides,
});

const question = (
  overrides: Partial<PendingQuestion> = {},
): PendingQuestion => ({
  id: "q_1",
  deviceId: "dev_1",
  projectPath: "/app",
  sessionID: "ses_1",
  questions: [{ question: "Q", header: "H", options: [] }],
  createdAt: Date.now(),
  ...overrides,
});

describe("pendingCountForDeviceSession", () => {
  it("matches only within the same device, session, and project path", () => {
    const permissions = [
      permission({ id: "p_same", projectPath: "/app" }),
      permission({ id: "p_other_path", projectPath: "/other" }),
      permission({ id: "p_other_device", deviceId: "dev_2" }),
    ];
    const questions = [
      question({ id: "q_same", projectPath: "/app" }),
      question({ id: "q_other_path", projectPath: "/other" }),
    ];
    expect(
      pendingCountForDeviceSession(
        "dev_1",
        "ses_1",
        "/app",
        permissions,
        questions,
      ),
    ).toBe(2);
  });

  it("returns 0 when projectPath is empty", () => {
    expect(
      pendingCountForDeviceSession(
        "dev_1",
        "ses_1",
        "",
        [permission()],
        [question()],
      ),
    ).toBe(0);
  });

  it("returns 0 when session ID matches but project path differs", () => {
    expect(
      pendingCountForDeviceSession(
        "dev_1",
        "ses_1",
        "/app",
        [permission({ projectPath: "/other" })],
        [],
      ),
    ).toBe(0);
  });

  it("does not match same session ID in a different project on the same device", () => {
    const permissions = [
      permission({
        id: "p_diff",
        deviceId: "dev_1",
        sessionID: "ses_shared",
        projectPath: "/workspace/b",
      }),
    ];
    const questions = [
      question({
        id: "q_diff",
        deviceId: "dev_1",
        sessionID: "ses_shared",
        projectPath: "/workspace/b",
      }),
    ];
    expect(
      pendingCountForDeviceSession(
        "dev_1",
        "ses_shared",
        "/workspace/a",
        permissions,
        questions,
      ),
    ).toBe(0);
  });
});

describe("getExactSessionProjectInfo", () => {
  const indexed = (overrides: Partial<SessionProjectInfo> = {}): SessionProjectInfo => ({
    projectPath: "/workspace/app",
    title: "Indexed title",
    deviceId: "dev_1",
    ...overrides,
  });

  it("returns indexed info when the device tag matches and no explicit path is given", () => {
    const info = indexed();
    expect(getExactSessionProjectInfo(info, "dev_1", undefined)).toBe(info);
  });

  it("returns indexed info when the explicit interaction path matches the indexed path", () => {
    const info = indexed();
    expect(getExactSessionProjectInfo(info, "dev_1", "/workspace/app")).toBe(info);
  });

  it("rejects indexed info when the device tag differs", () => {
    expect(getExactSessionProjectInfo(indexed({ deviceId: "dev_2" }), "dev_1", "/workspace/app")).toBeUndefined();
  });

  it("rejects indexed info when the entry has no device tag (legacy untagged)", () => {
    expect(getExactSessionProjectInfo(indexed({ deviceId: undefined }), "dev_1", "/workspace/app")).toBeUndefined();
  });

  it("rejects indexed info when the explicit path is nonblank and does not match the indexed workspace", () => {
    expect(getExactSessionProjectInfo(indexed({ projectPath: "/workspace/other" }), "dev_1", "/workspace/app")).toBeUndefined();
  });

  it("treats blank explicit path as authoritative and returns indexed info", () => {
    const info = indexed();
    expect(getExactSessionProjectInfo(info, "dev_1", "")).toBe(info);
  });

  it("treats whitespace-only explicit path as blank and returns indexed info", () => {
    const info = indexed();
    expect(getExactSessionProjectInfo(info, "dev_1", "   ")).toBe(info);
  });

  it("matches trimmed explicit path against indexed projectPath", () => {
    const info = indexed();
    expect(getExactSessionProjectInfo(info, "dev_1", "  /workspace/app  ")).toBe(info);
  });

  it("rejects trimmed explicit path that does not match indexed workspace", () => {
    expect(getExactSessionProjectInfo(indexed({ projectPath: "/workspace/other" }), "dev_1", "  /workspace/app  ")).toBeUndefined();
  });

  it("matches when the indexed projectPath has surrounding whitespace that normalizes to the explicit path", () => {
    const info = indexed({ projectPath: "  /workspace/app  " });
    expect(getExactSessionProjectInfo(info, "dev_1", "/workspace/app")).toBe(info);
  });
});
