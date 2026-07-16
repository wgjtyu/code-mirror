import { describe, expect, it } from "vitest";
import { isStandaloneRoute } from "./standaloneRoutes";

describe("isStandaloneRoute", () => {
  it("returns true for /inbox", () => {
    expect(isStandaloneRoute("/inbox")).toBe(true);
  });

  it("returns true for /shares", () => {
    expect(isStandaloneRoute("/shares")).toBe(true);
  });

  it("returns true for /notifications", () => {
    expect(isStandaloneRoute("/notifications")).toBe(true);
  });

  it("returns true for session todos route", () => {
    expect(isStandaloneRoute("/sessions/ses_123/todos")).toBe(true);
  });

  it("returns true for session tool detail route", () => {
    expect(isStandaloneRoute("/sessions/ses_123/tools/msg_1/part_2")).toBe(true);
  });

  it("returns true for session sub-agents route", () => {
    expect(isStandaloneRoute("/sessions/ses_parent/subagents/ses_child")).toBe(true);
  });

  it("returns false for console root", () => {
    expect(isStandaloneRoute("/")).toBe(false);
  });

  it("returns false for index path without trailing slash", () => {
    expect(isStandaloneRoute("")).toBe(false);
  });

  it("returns false for admin route", () => {
    expect(isStandaloneRoute("/admin")).toBe(false);
  });

  it("returns false for unknown routes", () => {
    expect(isStandaloneRoute("/unknown")).toBe(false);
  });
});
