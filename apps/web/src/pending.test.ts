import { describe, expect, it } from "vitest";
import { pendingCountForDeviceSession } from "./pending";
import type { PendingPermission, PendingQuestion } from "./store";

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
